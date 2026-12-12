import { useLayoutEffect, useRef, useState } from 'react'
import { getPlaybackPolicy, manageVideo } from './mediaPlayback.js'
import { quickVideoSource } from './videoSources.js'

export function matchProjectPreview(anchor, media) {
  const preview = window.portfolioProjectPreview
  if (!preview || media.type !== 'video' || media.playback !== 'loop' || preview.hash !== '#' + anchor) return null
  // Compare the work identity across its encodes. A connection hint may have
  // changed since parsing; the detached element keeps the actual chosen file.
  const canonical = url => quickVideoSource(new URL(url, document.baseURI).href)
  return canonical(media.src) === canonical(preview.url) ? preview : null
}

export function usePrimedProjectVideo(preview, src, title) {
  const frameRef = useRef(null)
  const markerRef = useRef(null)
  const player = useRef(null)
  const [state, setState] = useState({ status: 'idle', paused: true, slow: false, hasFrame: false })
  useLayoutEffect(() => {
    let mounted = true
    let video
    // StrictMode rehearses the effect before this microtask. Only the committed
    // mount may claim the detached element and its existing network request.
    queueMicrotask(() => {
      if (!mounted) return
      video = preview.take() || document.createElement('video')
      video.muted = video.defaultMuted = video.playsInline = video.loop = true
      if (!video.hasAttribute('src')) video.preload = 'none'
      video.setAttribute('aria-label', title + ' 视频')
      video.textContent = '当前浏览器不支持视频播放。'
      markerRef.current.before(video)
      player.current = manageVideo(video, frameRef.current, src, !getPlaybackPolicy().manual, setState)
      if (video.readyState >= 2) setState({ status: 'paused', paused: true, slow: false, hasFrame: true })
    })
    return () => {
      mounted = false
      if (!video) return
      preview.release()
      player.current?.destroy()
      player.current = null
      video.remove()
    }
  }, [preview, src, title])
  return { ...state, frameRef, markerRef, toggle: () => player.current?.toggle(),
    pause: () => player.current?.pause(), resumeNow: () => player.current?.resumeNow() }
}
