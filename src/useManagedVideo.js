import { useEffect, useRef, useState } from 'react'
import { getPlaybackPolicy, manageVideo } from './mediaPlayback.js'

const idle = { status: 'idle', paused: true, slow: false, hasFrame: false }

export function useManagedVideo({ src, autoplay = false }) {
  const frameRef = useRef(null)
  const videoRef = useRef(null)
  const controller = useRef(null)
  const [policy] = useState(getPlaybackPolicy)
  const [state, setState] = useState(idle)
  const mayAutoplay = autoplay && !policy.manual
  useEffect(() => {
    if (!videoRef.current || !frameRef.current) return
    setState(idle)
    controller.current = manageVideo(videoRef.current, frameRef.current, src, mayAutoplay, setState)
    return () => { controller.current.destroy(); controller.current = null }
  }, [src, mayAutoplay])
  return { ...state, frameRef, videoRef, policy, toggle: () => controller.current?.toggle(),
    pause: () => controller.current?.pause(), resumeNow: () => controller.current?.resumeNow() }
}
