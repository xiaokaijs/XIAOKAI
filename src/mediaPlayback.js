import { isLiteMode, lowerVideoQuality, preferPosters, selectVideoQuality } from './videoQuality.js'
import { mapHeroTime, nativeHeroStart } from './heroTimeline.js'
import { prioritizePlayingVideo, registerPreviewWarmup } from './previewWarmup.js'
import { createRebufferGate } from './rebufferGate.js'

export function getPlaybackPolicy() {
  const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection
  const compact = window.matchMedia('(max-width: 800px), (pointer: coarse)').matches
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  const limited = Boolean(connection?.saveData || /(^|-)2g$|3g/.test(connection?.effectiveType || ''))
  return { manual: compact || reduced || limited || isLiteMode(), compact, reduced, limited }
}

// The foreground slot keeps the most recently selected film, even while paused.
// Replace the previous buffer only when another film actually starts. Observer
// callbacks for entering and leaving the viewport can arrive in either order.
let active = null
let warm = null
let reserved = false

// The full-buffer viewer owns the connection until its dialog closes.
export function reservePlayback() {
  reserved = true
  active?.stop()
  releaseParkedLoads(null)
  return () => { reserved = false }
}
const parkedLoads = new Set()
const retiredTier = /(^|\/)media\/(?:quick|stream|mobile|start)\//
// The old AR preview is 540x960 even though all landscape previews are 720p.
// Detect it before metadata arrives so an old primer cannot show its first frame.
const undersizedArPreview = /(?:^|\/)media\/previews\/unity-ar-pet\.mp4$/

function belowPlaybackFloor(video, src) {
  const path = src.split(/[?#]/, 1)[0]
  if (path.startsWith('blob:') || retiredTier.test(path) || undersizedArPreview.test(path)) return true
  const { videoWidth, videoHeight } = video
  return videoWidth > 0 && videoHeight > 0 && (Math.min(videoWidth, videoHeight) < 720 || Math.max(videoWidth, videoHeight) < 1280)
}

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
  if (reserved) return false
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
  let restoreRequested = false
  let firstPlay = true
  let startTimer = 0
  let slowTimer = 0
  let retireTimer = 0
  let disposed = false
  // Keep the parser's actual transfer. A stale data attribute can outlive a
  // cancelled preload. Older site versions could also supply low-res blobs.
  const canonicalSource = src.replace(retiredTier, '$1media/films/')
  let selectedSource = video.getAttribute('src')
  if (selectedSource && belowPlaybackFloor(video, selectedSource)) {
    if (video.currentTime > 0 && Number.isFinite(video.currentTime) && !video.ended) {
      const previous = selectedSource.startsWith('blob:') ? video.dataset?.portfolioSource : selectedSource
      resumeAt = mapHeroTime(video.currentTime, previous, canonicalSource, video.duration)
      restoring = resumeAt > 0
    }
    video.removeAttribute('src')
    video.load()
    selectedSource = null
  }
  let sourcePlayed = false
  let qualityTimer = 0
  let lastReady = 0
  let lastBuffered = 0
  let lastPlayhead = 0
  let waitArmed = false
  let recentWaits = []
  const rebuffer = createRebufferGate(video, {
    eligible: () => wanted && sourcePlayed && active === player && !userPaused && !disposed && !document.hidden &&
      !restoring && inView() && /(?:^|\/)media\/(?:clarity|previews)\//.test(selectedSource) && !lowerVideoQuality(selectedSource),
    onHoldChange(holding) {
      if (holding) {
        window.portfolioSlowMediaUntil = Date.now() + 90000
        clearWait()
        set({ status: 'buffering', paused: false })
      } else if (state.status === 'buffering') set({ status: 'loading' })
    },
    resume: () => play(player.manual),
  })
  let previewWarmup = registerWarmup()

  function registerWarmup() {
    if (!mayAutoplay) return null
    const candidate = selectedSource || selectVideoQuality(canonicalSource)
    return registerPreviewWarmup(video, frame, candidate, {
      onRelease() {
        if (!wanted && !video.getAttribute('src')) set(initial)
      },
      beforePrepare() {
        if (!selectedSource && selectVideoQuality(canonicalSource) !== candidate) return false
        releaseParkedLoads(player)
        return true
      },
      awaitingAutoplay: () => !wanted && !userPaused,
    })
  }

  function set(patch) {
    if (disposed || !Object.keys(patch).some(key => state[key] !== patch[key])) return
    state = { ...state, ...patch }
    update(state)
  }

  function clearWait() {
    window.clearTimeout(slowTimer)
    window.clearTimeout(qualityTimer)
    qualityTimer = 0
    slowTimer = 0
    set({ slow: false })
  }

  function resetWaitHistory() {
    waitArmed = false
    recentWaits = []
  }

  // A trickle can keep the idle timer alive despite constant interruptions.
  // Count distinct, decoded waits and compare progress at the visitor's speed.
  function lowerOnRepeatedWaits() {
    if (!waitArmed || !awaitingData() || restoring || video.error || !lowerVideoQuality(selectedSource)) return false
    waitArmed = false
    const head = video.currentTime
    const speed = video.playbackRate ?? 1
    const now = performance.now()
    if (!Number.isFinite(head) || !Number.isFinite(speed) || speed <= 0) return false
    recentWaits = recentWaits.filter(sample => now - sample.time <= 12000)
    const last = recentWaits.at(-1)
    if (last && (head < last.head - 0.015 || speed !== last.speed)) recentWaits = []
    else if (last && head <= last.head + 0.015) return false
    recentWaits.push({ time: now, head, speed })
    const first = recentWaits[0]
    const elapsed = (now - first.time) / 1000
    if (recentWaits.length < 3 || elapsed < 3 || head - first.head >= elapsed * speed * 0.65) return false
    // A fully buffered tail costs less to finish than to fetch again.
    if (Number.isFinite(video.duration) && bufferedEnd() >= video.duration - 0.1) return false
    return lowerQuality()
  }

  function lowerQuality() {
    if (!wanted || active !== player || userPaused || document.hidden || !inView() || (video.seeking && !restoring)) return false
    const next = lowerVideoQuality(selectedSource)
    if (!next || next === selectedSource || retiredTier.test(next)) return false
    rebuffer.cancel()
    // The three published renditions follow the same edit, so native controls
    // and the opening shot can keep their timestamp when the file changes.
    if (!restoring && Number.isFinite(video.currentTime)) resumeAt = video.currentTime
    restoring = resumeAt > 0
    restoreRequested = false
    previewWarmup?.destroy()
    selectedSource = next
    previewWarmup = registerWarmup()
    clearWait()
    set({ status: 'loading', hasFrame: false })
    play(player.manual, true)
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

  function awaitingData() {
    return wanted && active === player && !document.hidden && !video.paused && !video.ended &&
      inView() && (!video.seeking || restoring) && video.readyState < 3
  }

  function mediaAdvanced(end) {
    return video.readyState > lastReady || end > lastBuffered || video.currentTime > lastPlayhead + 0.02
  }

  function watchQuality(event) {
    if (!awaitingData() || !lowerVideoQuality(selectedSource)) return
    const end = bufferedEnd()
    // While the initial headers or keyframe arrive the browser can report
    // network progress before its first decodable range appears.
    const receivingHeader = event?.type === 'progress' && video.networkState === 2 && video.readyState < 2 && !sourcePlayed
    if (qualityTimer && !receivingHeader && !mediaAdvanced(end)) return
    lastReady = qualityTimer ? Math.max(lastReady, video.readyState) : video.readyState
    lastBuffered = qualityTimer ? Math.max(lastBuffered, end) : end
    lastPlayhead = video.currentTime
    window.clearTimeout(qualityTimer)
    const generation = intent
    qualityTimer = window.setTimeout(() => {
      if (generation !== intent) return
      qualityTimer = 0
      if (!awaitingData()) return
      if (mediaAdvanced(bufferedEnd())) watchQuality()
      else lowerQuality()
    }, sourcePlayed ? 6500 : 4500)
  }

  function wait() {
    if (!awaitingData()) return
    set({ status: 'loading' })
    if (!slowTimer) slowTimer = window.setTimeout(() => {
      if (wanted && !video.paused && active === player) {
        if (!lowerVideoQuality(selectedSource)) window.portfolioSlowMediaUntil = Date.now() + 90000
        set({ slow: true })
      }
    }, 2600)
    // At the minimum clear rendition retain the pending play request. The
    // native player resumes automatically when a sufficient range arrives.
    watchQuality()
  }

  const attached = () => Boolean(video.getAttribute('src'))
  const inView = () => {
    const rect = frame.getBoundingClientRect()
    return rect.bottom > 0 && rect.top < window.innerHeight
  }
  function canKeep() {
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
    resetWaitHistory()
    rebuffer.cancel()
    forget(player)
    clearRetirement()
    if (!attached()) return
    if (video.readyState >= 1 && !restoring && Number.isFinite(video.currentTime)) {
      resumeAt = video.ended ? 0 : video.currentTime
    }
    restoring = false
    restoreRequested = false
    wanted = false
    intent++
    clearWait()
    video.pause()
    video.removeAttribute('src')
    video.load() // Explicit cancellation of this one network request.
    set(initial)
  }

  function pause() {
    resetWaitHistory()
    rebuffer.cancel()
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
    selectedSource ??= preparedSource || selectVideoQuality(canonicalSource)
    // Assigning src already schedules resource selection. Keep a healthy
    // resource attached through pauses and let the browser buffer/retry it.
    if (!attached() || replace) {
      resetWaitHistory()
      rebuffer.cancel()
      video.src = selectedSource
      sourcePlayed = false
    }
    else if (video.error) video.load()
    if (firstPlay) {
      firstPlay = false
      const openingTime = nativeHeroStart(selectedSource)
      if (openingTime && video.paused && !video.currentTime && !resumeAt) {
        resumeAt = openingTime
        restoring = true
      }
    }
    restoreTime()
    set({ paused: false })
    const promise = video.play() // Stay inside the originating tap on iOS.
    if (video.readyState < 3) wait()
    promise?.catch(error => {
      if (disposed || generation !== intent || error.name === 'AbortError') return
      const blocked = error.name === 'NotAllowedError'
      if ((error.name === 'NetworkError' || error.name === 'NotSupportedError') && lowerQuality()) return
      wanted = false
      userPaused = true
      clearWait()
      set({ status: blocked ? 'paused' : 'error', paused: true, hasFrame: blocked && state.hasFrame })
    })
  }

  const player = { manual: false, wantsPlayback: () => wanted, inView, canKeep, detach, pause,
    stop() { userPaused = true; pause(); if (!canKeep()) detach() },
  }
  function scheduleAutoplay() {
    window.clearTimeout(startTimer)
    if (!mayAutoplay || !visible || wanted || userPaused || document.hidden) return
    function whenSettled() {
      if (!visible || wanted || userPaused || document.hidden) return
      if (reserved || (preferPosters() && !attached())) return
      const remaining = previewWarmup?.autoplayWait() ?? 0
      if (!Number.isFinite(remaining)) return
      if (remaining > 0) startTimer = window.setTimeout(whenSettled, remaining)
      else play(false)
    }
    startTimer = window.setTimeout(whenSettled, previewWarmup?.prepared() ? 0 : 180)
  }

  function restoreTime() {
    if (!attached() || !resumeAt || restoreRequested || video.readyState < 1 || !Number.isFinite(video.duration)) return
    restoring = true
    restoreRequested = true
    video.currentTime = Math.min(resumeAt, Math.max(0, video.duration - 0.1))
  }

  const events = {
    loadedmetadata() {
      restoreTime()
      watchQuality()
    },
    seeking() {
      resetWaitHistory()
      const wasBuffering = rebuffer.holding
      rebuffer.cancel()
      if (restoring && restoreRequested && Math.abs(video.currentTime - resumeAt) < 0.15) { watchQuality(); return }
      restoring = false
      restoreRequested = false
      resumeAt = 0
      clearWait()
      if (wasBuffering && wanted && active === player && !userPaused && !document.hidden && inView()) play(player.manual)
    },
    seeked() {
      if (video.readyState >= 1 && !video.seeking && (!restoring || restoreRequested)) {
        restoring = false
        restoreRequested = false
        resumeAt = 0
        wait()
      }
    },
    loadeddata() { if (attached() && video.readyState >= 2) set({ hasFrame: true }) },
    canplay() {
      if (!attached() || video.error || video.readyState < 3 || rebuffer.holding) return
      clearWait()
      set({ hasFrame: true, status: video.paused ? 'paused' : state.status === 'playing' ? 'playing' : 'ready' })
    },
    play() {
      if (!attached() || video.paused) return
      // The browser's play control can also explicitly end a buffering hold.
      if (rebuffer.holding) rebuffer.cancel()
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
      sourcePlayed = true
      waitArmed = !video.seeking && !restoring
      rebuffer.playing()
      clearWait()
      set({ status: 'playing', paused: false, hasFrame: true })
    },
    pause() {
      if (rebuffer.holding || !attached() || !video.paused || !wanted || video.error) return
      userPaused = true
      pause()
    },
    ended() {
      if (attached() && video.ended) { userPaused = true; pause() }
    },
    waiting() { if (!lowerOnRepeatedWaits() && !rebuffer.waiting()) wait() },
    ratechange: resetWaitHistory,
    stalled: wait,
    progress: watchQuality,
    error() {
      if (!attached() || !video.error) return
      resetWaitHistory()
      rebuffer.cancel()
      if (video.error.code === 1) { userPaused = true; pause(); return }
      if ([2, 3, 4].includes(video.error.code) && lowerQuality()) return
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
      if (wanted && (rebuffer.holding || !video.paused)) { userPaused = true; pause() }
      else play(true)
    },
    resumeNow: rebuffer.resumeNow,
    pause() { userPaused = true; pause() },
    destroy() {
      disposed = true
      window.clearTimeout(startTimer)
      window.clearTimeout(retireTimer)
      window.clearTimeout(slowTimer)
      window.clearTimeout(qualityTimer)
      observer?.disconnect()
      previewWarmup?.destroy()
      document.removeEventListener('visibilitychange', onVisibility)
      for (const [event, listener] of Object.entries(events)) video.removeEventListener(event, listener)
      detach()
    },
  }
}
