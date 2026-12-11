import { useEffect, useRef, useState } from 'react'
import { preferredVideoRoute, probeVideoRoute, quickVideoSource } from './videoSources.js'
import { openInlineStart, reusableOpeningWarmup, supportsInlineStart } from './inlineStart.js'
import { prioritizePlayingVideo, registerPreviewWarmup } from './previewWarmup.js'

export function getPlaybackPolicy() {
  const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection
  const compact = window.matchMedia('(max-width: 800px), (pointer: coarse)').matches
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const limited = Boolean(connection?.saveData || /(^|-)2g$|3g/.test(connection?.effectiveType || ''))
  return { manual: compact || reduced || limited, compact, reduced, limited }
}

// The foreground slot keeps the most recently selected film, even while paused.
// Replace the previous buffer only when another film actually starts. Observer
// callbacks for entering and leaving the viewport can arrive in either order.
let active = null
let warm = null
const parkedLoads = new Set()
let retryAlternateAfter = 0
const routeCooldown = 120000

function forget(player) {
  if (active === player) active = null
  if (warm === player) warm = null
}

// A just-hidden player gets a short grace period for a quick reversal. End
// that grace as soon as another film needs the connection, including when
// the HTML-primed hero has never claimed the foreground slot.
function releaseParkedLoads(except) {
  for (const previous of parkedLoads) {
    if (previous !== except && !previous.canKeep()) previous.detach()
  }
}

function claim(player, manual) {
  if (active !== player && active?.manual && active.wantsPlayback() && active.inView() && !manual) return false
  releaseParkedLoads(player)
  if (active !== player) {
    if (warm === player) warm = null
    if (active) {
      const previous = active
      previous.pause()
      if (previous.canKeep()) {
        warm?.detach()
        warm = previous
      } else {
        previous.detach()
      }
    }
  }
  active = player
  player.manual = manual
  return true
}

const initial = { status: 'idle', paused: true, slow: false, hasFrame: false }

// Native events cover both our buttons and the browser's own play/seek controls.
export function manageVideo(video, frame, src, mayAutoplay, update) {
  let state = initial
  let visible = null
  let wanted = false
  let userPaused = false
  let intent = 0
  let resumeAt = 0
  let restoring = false
  let startTimer = 0
  let slowTimer = 0
  let stallTimer = 0
  let retireTimer = 0
  let disposed = false
  let selectedSource = null
  let segmented = null
  let nativeOnly = false
  let preferSite = false
  let usingAlternate = false
  let confirmSiteSource = null
  let sourcePlayed = false
  let rebuffering = false
  let routeTimer = 0
  let lastReady = 0
  let lastBuffered = 0
  let lastPlayhead = 0
  const previewWarmup = mayAutoplay ? registerPreviewWarmup(video, frame, quickVideoSource(src), {
    onRelease() {
      // The warm slot can decode a first frame and later give up that buffer.
      if (!wanted && !video.getAttribute('src')) set(initial)
    },
    beforePrepare: () => releaseParkedLoads(player),
    warmOpening: reusableOpeningWarmup(quickVideoSource(src)),
    awaitingAutoplay: () => !wanted && !userPaused,
  }) : null

  function set(patch) {
    if (disposed || !Object.keys(patch).some(key => state[key] !== patch[key])) return
    state = { ...state, ...patch }
    update(state)
  }

  function clearWait() {
    window.clearTimeout(slowTimer)
    window.clearTimeout(stallTimer)
    window.clearTimeout(routeTimer)
    routeTimer = 0
    rebuffering = false
    slowTimer = 0
    stallTimer = 0
    set({ slow: false })
  }

  function switchSource(next) {
    if (!restoring && Number.isFinite(video.currentTime) && video.currentTime > 0) resumeAt = video.currentTime
    restoring = resumeAt > 0
    selectedSource = next
    clearWait()
    set({ status: 'loading', hasFrame: false })
    play(player.manual, true)
  }

  function releaseSegments() {
    segmented?.destroy()
    segmented = null
  }

  function fallbackFromSegments(playRejected = false) {
    if (disposed || !segmented || video.getAttribute('src') !== segmented.url) return false
    nativeOnly = true
    preferSite = true
    if (active !== player || document.hidden || !inView()) {
      detach()
    } else if (wanted && !userPaused && (!video.paused || video.error || (playRejected && !sourcePlayed))) {
      switchSource(selectedSource)
    } else {
      // Native controls can seek while paused. Restore that timestamp on the
      // ordinary file without turning the visitor's pause into a new play.
      if (!restoring && Number.isFinite(video.currentTime)) resumeAt = video.currentTime
      restoring = resumeAt > 0
      userPaused = true
      pause()
      releaseSegments()
      usingAlternate = false
      sourcePlayed = false
      video.preload = 'metadata'
      video.src = selectedSource
      set({ status: 'paused', hasFrame: false, paused: true })
    }
    return true
  }

  function trySiteRoute(cause) {
    if (!usingAlternate || !wanted || active !== player || document.hidden || !inView()) return false
    const code = video.error?.code
    if (cause === 'stalled' || cause === 'NetworkError' || code === 2) {
      retryAlternateAfter = performance.now() + routeCooldown
    } else if (code !== 3 && (code === 4 || cause === 'NotSupportedError')) {
      // Chromium can report an unreachable resource as an unsupported format.
      // Successful playback of identical bytes on Pages distinguishes the two.
      confirmSiteSource = selectedSource
    }
    preferSite = true
    switchSource(selectedSource)
    return true
  }

  // After a seek the browser may have several disjoint ranges. Only the one
  // around the playhead helps it resume this shot.
  function bufferedEnd() {
    const ranges = video.buffered
    for (let index = 0; index < ranges.length; index++) {
      if (ranges.start(index) <= video.currentTime + 0.1 && ranges.end(index) >= video.currentTime - 0.1) return ranges.end(index)
    }
    return 0
  }

  function shouldWatchRoute() {
    return usingAlternate && (!sourcePlayed || rebuffering) && wanted && active === player &&
      !document.hidden && !video.paused && !video.seeking && !video.ended && (!sourcePlayed || !restoring) && video.readyState < 3
  }

  function mediaAdvanced(end) {
    return video.readyState > lastReady || end > lastBuffered || video.currentTime > lastPlayhead + 0.02
  }

  function watchRoute() {
    if (!shouldWatchRoute()) return
    const end = bufferedEnd()
    if (routeTimer && !mediaAdvanced(end)) return
    lastReady = routeTimer ? Math.max(lastReady, video.readyState) : video.readyState
    lastBuffered = routeTimer ? Math.max(lastBuffered, end) : end
    lastPlayhead = video.currentTime
    if (stallTimer) {
      window.clearTimeout(stallTimer)
      stallTimer = window.setTimeout(expireWait, 20000)
    }
    window.clearTimeout(routeTimer)
    routeTimer = window.setTimeout(() => {
      if (!shouldWatchRoute()) {
        routeTimer = 0
        return
      }
      if (mediaAdvanced(bufferedEnd())) watchRoute()
      else {
        routeTimer = 0
        trySiteRoute('stalled')
      }
    }, sourcePlayed ? 6000 : 3500)
  }

  function wait() {
    if (!wanted || active !== player || video.paused || document.hidden || video.seeking || video.readyState >= 3) return
    set({ status: 'loading' })
    if (!slowTimer) slowTimer = window.setTimeout(() => {
      if (wanted && !video.paused && active === player) set({ slow: true })
    }, 2600)
    watchRoute()
    // A visitor who pressed play can still be receiving usable data during
    // a long gap. Keep the native play request so it resumes with the network.
    if (!player.manual && !stallTimer) stallTimer = window.setTimeout(expireWait, 20000)
  }

  function expireWait() {
    if (!wanted || player.manual || video.paused || active !== player || video.readyState >= 3) return
    userPaused = true
    if (state.hasFrame) pause()
    else detach()
    // A stalled automatic preview can subsequently be started explicitly.
  }

  const attached = () => Boolean(video.getAttribute('src'))
  const inView = () => {
    const rect = frame.getBoundingClientRect()
    return rect.bottom > 0 && rect.top < window.innerHeight
  }
  function canKeep() {
    // A blob-backed video reports an idle networkState even when our fetch
    // still has an entire tail in flight. Only keep completed segment buffers.
    if (segmented && !segmented.complete) return false
    if (video.readyState < 2 || !video.buffered.length) return false
    if (video.networkState !== 2) return true
    // Some browsers leave networkState at LOADING just after the last byte.
    return Number.isFinite(video.duration) && video.buffered.length === 1 &&
      video.buffered.start(0) < 0.2 && video.buffered.end(0) >= video.duration - 0.2
  }

  function clearRetirement() {
    window.clearTimeout(retireTimer)
    parkedLoads.delete(player)
  }

  function detach() {
    forget(player)
    clearRetirement()
    if (!attached()) { releaseSegments(); return }
    if (video.readyState >= 1 && !restoring && Number.isFinite(video.currentTime)) {
      resumeAt = video.ended ? 0 : video.currentTime
    }
    restoring = false
    wanted = false
    intent++
    clearWait()
    releaseSegments()
    video.pause()
    video.removeAttribute('src')
    video.load() // Explicit cancellation of this one network request.
    set(initial)
  }

  function pause() {
    window.clearTimeout(startTimer)
    if (!attached()) return
    wanted = false
    intent++
    clearWait()
    video.pause()
    video.preload = 'none'
    if (state.status !== 'error') set({ status: 'paused', paused: true })
    // Preserve a completed/idle buffer indefinitely for the most recent video.
    // Give a near-complete range time to settle, then cancel abandoned traffic.
    clearRetirement()
    if (!visible || document.hidden) {
      parkedLoads.add(player)
      retireTimer = window.setTimeout(() => {
        parkedLoads.delete(player)
        if (!wanted && !canKeep()) detach()
      }, 850)
    }
  }

  function play(manual, replace = false) {
    window.clearTimeout(startTimer)
    if (document.hidden || !claim(player, manual)) return
    prioritizePlayingVideo(video)
    clearRetirement()
    const generation = ++intent
    userPaused = false
    wanted = true
    video.preload = 'auto'
    const preparedSource = previewWarmup?.take()
    if (preparedSource) {
      selectedSource = preparedSource
      usingAlternate = false
      preferSite = true
      sourcePlayed = false
    }
    // Assigning src already schedules resource selection. Keep a healthy
    // resource attached through pauses and let the browser buffer/retry it.
    if (!attached() || replace) {
      selectedSource ??= quickVideoSource(src)
      releaseSegments()
      if (!nativeOnly) segmented = openInlineStart(video, selectedSource, fallbackFromSegments, resumeAt)
      if (segmented) {
        preferSite = true
        usingAlternate = false
      } else {
        const useSite = preferSite || performance.now() < retryAlternateAfter
        const route = useSite ? selectedSource : preferredVideoRoute(selectedSource)
        usingAlternate = route !== selectedSource
        if (usingAlternate) video.crossOrigin = 'anonymous'
        video.src = route
      }
      sourcePlayed = false
    }
    else if (video.error) video.load()
    set({ paused: false })
    const promise = video.play() // Stay inside the originating tap on iOS.
    if (video.readyState < 3) wait()
    promise?.catch(error => {
      if (disposed || generation !== intent || error.name === 'AbortError') return
      const blocked = error.name === 'NotAllowedError'
      if (!blocked && fallbackFromSegments(true)) return
      if (!blocked && trySiteRoute(error.name)) return
      wanted = false
      userPaused = true
      if (blocked && segmented && !segmented.complete) detach()
      clearWait()
      set({ status: blocked ? 'paused' : 'error', paused: true, hasFrame: blocked && state.hasFrame })
    })
  }

  const player = { manual: false, wantsPlayback: () => wanted, inView, canKeep, detach, pause }
  function scheduleAutoplay() {
    window.clearTimeout(startTimer)
    if (!mayAutoplay || !visible || wanted || userPaused || document.hidden) return
    function whenSettled() {
      if (!visible || wanted || userPaused || document.hidden) return
      const remaining = previewWarmup?.autoplayWait() ?? 0
      if (!Number.isFinite(remaining)) return
      if (remaining > 0) startTimer = window.setTimeout(whenSettled, remaining)
      else play(false)
    }
    startTimer = window.setTimeout(whenSettled, previewWarmup?.prepared() ? 0 : 180)
  }

  const events = {
    loadedmetadata() {
      watchRoute()
      if (!attached() || !resumeAt || !Number.isFinite(video.duration)) return
      restoring = true
      video.currentTime = Math.min(resumeAt, Math.max(0, video.duration - 0.1))
    },
    seeking: clearWait,
    seeked() {
      if (video.readyState >= 1 && !video.seeking) {
        restoring = false
        resumeAt = 0
        watchRoute()
      }
    },
    loadeddata() { if (attached() && video.readyState >= 2) set({ hasFrame: true }) },
    canplay() {
      if (!attached() || video.error || video.readyState < 2) return
      clearWait()
      set({ hasFrame: true, status: video.paused ? 'paused' : state.status === 'playing' ? 'playing' : 'ready' })
    },
    play() {
      if (!attached() || video.paused) return
      // An unrequested play on an attached element came from native controls.
      if (!wanted && (document.hidden || !claim(player, true))) { pause(); return }
      wanted = true
      userPaused = false
      clearRetirement()
      set({ paused: false })
      wait()
    },
    playing() {
      if (!attached() || video.paused || !wanted || active !== player) return
      if (confirmSiteSource === video.getAttribute('src')) {
        retryAlternateAfter = performance.now() + routeCooldown
        confirmSiteSource = null
      }
      sourcePlayed = true
      clearWait()
      set({ status: 'playing', paused: false, hasFrame: true })
    },
    pause() {
      if (!attached() || !video.paused || !wanted) return
      userPaused = true
      pause()
    },
    ended() {
      if (attached() && video.ended) { userPaused = true; pause() }
    },
    waiting() {
      if (usingAlternate && sourcePlayed && !video.seeking && !restoring) rebuffering = true
      wait()
    },
    progress: watchRoute,
    error() {
      if (!attached() || !video.error) return
      if (video.error.code === 1) { userPaused = true; pause(); return }
      if (fallbackFromSegments()) return
      if (trySiteRoute()) return
      wanted = false
      userPaused = true
      intent++
      clearWait()
      set({ status: 'error', paused: true, hasFrame: false })
    },
  }
  for (const [event, listener] of Object.entries(events)) video.addEventListener(event, listener)

  const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(([entry]) => {
    const inPlaybackArea = entry.isIntersecting && entry.intersectionRatio >= 0.2
    if (inPlaybackArea === visible) return
    visible = inPlaybackArea
    if (visible) {
      clearRetirement()
      const preview = quickVideoSource(src)
      if (!supportsInlineStart(preview)) void probeVideoRoute(preview)
      scheduleAutoplay()
    }
    else pause()
  }, { threshold: [0, 0.2] })
  observer?.observe(frame)
  function onVisibility() {
    if (document.hidden) pause()
    else scheduleAutoplay()
  }
  document.addEventListener('visibilitychange', onVisibility)
  return {
    toggle() {
      if (wanted && !video.paused) { userPaused = true; pause() }
      else play(true)
    },
    pause() { userPaused = true; pause() },
    destroy() {
      disposed = true
      window.clearTimeout(startTimer)
      window.clearTimeout(retireTimer)
      window.clearTimeout(slowTimer)
      window.clearTimeout(stallTimer)
      window.clearTimeout(routeTimer)
      observer?.disconnect()
      previewWarmup?.destroy()
      document.removeEventListener('visibilitychange', onVisibility)
      for (const [event, listener] of Object.entries(events)) video.removeEventListener(event, listener)
      detach()
    },
  }
}

export function useManagedVideo({ src, autoplay = false }) {
  const frameRef = useRef(null)
  const videoRef = useRef(null)
  const controller = useRef(null)
  const [policy] = useState(getPlaybackPolicy)
  const [state, setState] = useState(initial)
  const mayAutoplay = autoplay && !policy.manual
  useEffect(() => {
    if (!videoRef.current || !frameRef.current) return
    setState(initial)
    controller.current = manageVideo(videoRef.current, frameRef.current, src, mayAutoplay, setState)
    return () => { controller.current.destroy(); controller.current = null }
  }, [src, mayAutoplay])
  return { ...state, frameRef, videoRef, policy, toggle: () => controller.current?.toggle(), pause: () => controller.current?.pause() }
}
