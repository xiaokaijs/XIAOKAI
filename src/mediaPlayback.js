import { useEffect, useRef, useState } from 'react'
import { initialInlineSource, noteSlowMediaTransfer, quickVideoSource } from './videoSources.js'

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

function forget(player) {
  if (active === player) active = null
  if (warm === player) warm = null
}

function claim(player, manual) {
  if (active !== player) {
    if (active?.manual && active.wantsPlayback() && active.inView() && !manual) return false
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
  let visible = false
  let wanted = false
  let userPaused = false
  let intent = 0
  let resumeAt = 0
  let restoring = false
  let startTimer = 0
  let slowTimer = 0
  let downshiftTimer = 0
  let stallTimer = 0
  let retireTimer = 0
  let disposed = false
  let selectedSource = null

  function set(patch) {
    if (disposed || !Object.keys(patch).some(key => state[key] !== patch[key])) return
    state = { ...state, ...patch }
    update(state)
  }

  function clearWait() {
    window.clearTimeout(slowTimer)
    window.clearTimeout(downshiftTimer)
    window.clearTimeout(stallTimer)
    slowTimer = 0
    downshiftTimer = 0
    stallTimer = 0
    set({ slow: false })
  }

  function wait() {
    if (!wanted || active !== player || video.paused || document.hidden || video.readyState >= 3) return
    set({ status: 'loading' })
    if (!slowTimer) slowTimer = window.setTimeout(() => {
      if (wanted && !video.paused && active === player) set({ slow: true })
    }, 2600)
    const source = video.getAttribute('src')
    if (source && quickVideoSource(source) !== source && !downshiftTimer) {
      downshiftTimer = window.setTimeout(() => {
        if (!wanted || active !== player || video.paused || video.readyState >= 3 || document.hidden) return
        const fromUser = player.manual
        const position = restoring ? resumeAt : video.currentTime
        selectedSource = quickVideoSource(source)
        noteSlowMediaTransfer()
        detach()
        if (position > 0 && Number.isFinite(position)) resumeAt = position
        play(fromUser)
      }, 3000)
    }
    if (!stallTimer) stallTimer = window.setTimeout(expireWait, 20000)
  }

  function expireWait() {
    if (!wanted || video.paused || active !== player || video.readyState >= 3) return
    userPaused = true
    if (state.hasFrame) pause()
    else detach()
    // Let the visitor resume explicitly after a prolonged stall. Network data
    // that becomes playable earlier resumes through the native playing event.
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

  function detach() {
    forget(player)
    window.clearTimeout(retireTimer)
    if (!attached()) return
    if (video.readyState >= 1 && !restoring && Number.isFinite(video.currentTime)) {
      resumeAt = video.ended ? 0 : video.currentTime
    }
    restoring = false
    wanted = false
    intent++
    clearWait()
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
    window.clearTimeout(retireTimer)
    if (!visible || document.hidden) retireTimer = window.setTimeout(() => {
      if (!wanted && !canKeep()) detach()
    }, 850)
  }

  function play(manual) {
    window.clearTimeout(startTimer)
    if (document.hidden || !claim(player, manual)) return
    window.clearTimeout(retireTimer)
    const generation = ++intent
    userPaused = false
    wanted = true
    video.preload = 'auto'
    // Assigning src already schedules resource selection. Keep a healthy
    // resource attached through pauses and let the browser buffer/retry it.
    if (!attached()) {
      selectedSource ??= initialInlineSource(src)
      video.src = selectedSource
    }
    else if (video.error) video.load()
    set({ paused: false })
    const promise = video.play() // Stay inside the originating tap on iOS.
    if (video.readyState < 3) wait()
    promise?.catch(error => {
      if (disposed || generation !== intent || error.name === 'AbortError') return
      wanted = false
      userPaused = true
      clearWait()
      const blocked = error.name === 'NotAllowedError'
      set({ status: blocked ? 'paused' : 'error', paused: true, hasFrame: blocked && state.hasFrame })
    })
  }

  const player = { manual: false, wantsPlayback: () => wanted, inView, canKeep, detach, pause }
  function scheduleAutoplay() {
    window.clearTimeout(startTimer)
    if (!mayAutoplay || !visible || wanted || userPaused || document.hidden) return
    startTimer = window.setTimeout(() => {
      if (visible && !wanted && !userPaused && !document.hidden) play(false)
    }, 180)
  }

  const events = {
    loadedmetadata() {
      if (!attached() || !resumeAt || !Number.isFinite(video.duration)) return
      restoring = true
      video.currentTime = Math.min(resumeAt, Math.max(0, video.duration - 0.1))
    },
    seeked() {
      if (video.readyState >= 1 && !video.seeking) { restoring = false; resumeAt = 0 }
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
      window.clearTimeout(retireTimer)
      set({ paused: false })
      wait()
    },
    playing() {
      if (!attached() || video.paused || !wanted || active !== player) return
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
    waiting: wait,
    error() {
      if (!attached() || !video.error) return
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
    if (visible) scheduleAutoplay()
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
      window.clearTimeout(downshiftTimer)
      window.clearTimeout(stallTimer)
      observer?.disconnect()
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
