import { getPlaybackPolicy, manageVideo } from './mediaPlayback.js'

let current = null

function createSession(host) {
  const video = window.portfolioIntroVideo || document.createElement('video')
  window.portfolioIntroVideo = video
  video.muted = video.defaultMuted = video.playsInline = video.loop = true
  video.classList.add('hero-video')
  video.setAttribute('aria-hidden', 'true')
  if (!video.hasAttribute('src')) video.preload = 'none'
  host.appendChild(video)

  const session = { video, listener: null, state: { status: 'idle', paused: video.paused, slow: false, hasFrame: video.readyState >= 2 } }
  video.classList.toggle('is-ready', session.state.hasFrame)
  // The element covers the hero in both layouts. Observing it keeps the same
  // visibility, playhead and buffer owner when the surrounding layout changes.
  session.controller = manageVideo(video, video, document.head.dataset.heroVideo, !getPlaybackPolicy().manual, state => {
    video.classList.toggle('is-ready', state.hasFrame)
    session.state = state
    session.listener?.(state)
  })
  return session
}

export function bindHeroVideo(host, listener) {
  const session = current ??= createSession(host)
  const video = session.video
  if (video.parentNode !== host) {
    if (host.moveBefore && video.isConnected && host.isConnected) host.moveBefore(video, null)
    else host.appendChild(video)
  }
  session.listener = listener
  listener(session.state)
  return {
    toggle: session.controller.toggle,
    pause: session.controller.pause,
    resumeNow: session.controller.resumeNow,
    release() {
      if (session.listener !== listener) return
      session.listener = null
      // React rebinds during its development effect check in the same turn.
      // A real unmount releases this element's downloads and observers.
      queueMicrotask(() => {
        if (current !== session || session.listener) return
        current = null
        session.controller.destroy()
        video.remove()
        if (window.portfolioIntroVideo === video) delete window.portfolioIntroVideo
      })
    },
  }
}

export function startBootIntro() {
  const intro = document.getElementById('boot-intro')
  const host = document.getElementById('boot-hero-media')
  const button = document.getElementById('boot-playback')
  const listeners = new AbortController()
  const options = { signal: listeners.signal }
  const preferences = window.matchMedia('(max-width: 800px), (pointer: coarse), (prefers-reduced-motion: reduce)')
  const connection = navigator.connection || navigator.mozConnection || navigator.webkitConnection
  let binding

  function onPlayback({ paused }) {
    button.textContent = paused ? '播放背景视频' : '暂停背景视频'
  }
  function release() {
    binding?.release()
    binding = null
  }
  function sync() {
    const home = !location.hash || location.hash === '#top'
    button.hidden = !home
    if (home && !document.hidden && !getPlaybackPolicy().manual) {
      binding ??= bindHeroVideo(host, onPlayback)
    } else {
      release()
      // The head may already have started the native fallback before a hash
      // or data preference changed while this entry module was downloading.
      const primed = window.portfolioIntroVideo
      if (!current && primed?.hasAttribute('src')) {
        primed.removeAttribute('src')
        primed.load()
      }
    }
  }
  button.addEventListener('click', () => {
    binding ??= bindHeroVideo(host, onPlayback)
    binding.toggle()
  }, options)
  window.addEventListener('hashchange', sync, options)
  window.addEventListener('pagehide', release, options)
  window.addEventListener('pageshow', sync, options)
  document.addEventListener('visibilitychange', sync, options)
  preferences.addEventListener?.('change', sync, options)
  connection?.addEventListener?.('change', sync, options)
  sync()
  return () => {
    listeners.abort()
    release()
    intro.remove()
  }
}
