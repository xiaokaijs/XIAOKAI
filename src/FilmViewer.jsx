import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowUpRight, ChevronLeft, ChevronRight, CloudDownload, RefreshCw, X } from 'lucide-react'
import { reservePlayback } from './mediaPlayback.js'
import { downloadFilm } from './bufferedFilm.js'
import { filmShots } from './filmShots.js'

const Viewer = createContext(null)
export const useFilmViewer = () => useContext(Viewer)

export function FilmViewer({ children }) {
  const [film, open] = useState(null)
  return <Viewer.Provider value={open}>
    {children}
    {film && <FilmDialog film={film} close={() => open(null)} />}
  </Viewer.Provider>
}

function FilmDialog({ film, close }) {
  const ref = useRef(null)
  const [attempt, retry] = useState(0)
  const [state, set] = useState({})
  const [cache, startCache] = useState(!film.gallery)
  const [index, select] = useState(0)
  const [ready, decoded] = useState(-1)
  const [missing, failed] = useState(-1)
  const clip = film.src.split('/').pop().replace(/\.mp4$/, '')
  const shots = filmShots[clip]
  const step = delta => select(current => (current + delta + shots.length) % shots.length)
  function move(event) {
    if (state.url || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
    event.preventDefault()
    step(event.key === 'ArrowLeft' ? -1 : 1)
  }
  useLayoutEffect(() => {
    const dialog = ref.current
    const release = reservePlayback()
    dialog.showModal()
    return () => { dialog.close(); release() }
  }, [])

  useEffect(() => {
    if (!cache) return
    const controller = new AbortController()
    const { signal } = controller
    let objectUrl
    set({})
    // StrictMode can mount twice before the first committed paint.
    queueMicrotask(async () => {
      if (signal.aborted) return
      try {
        const blob = await downloadFilm(film.src, {
          signal, progress: (percent, length) => { if (!signal.aborted) set({ percent, length }) },
        })
        if (signal.aborted) return
        objectUrl = URL.createObjectURL(blob)
        set({ url: objectUrl })
      } catch { if (!signal.aborted) set({ error: true }) }
    })
    return () => {
      controller.abort()
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [film, attempt, cache])

  return (
    <dialog className="film-viewer" ref={ref} aria-labelledby="film-title" onCancel={close} onKeyDown={move}
      onClick={event => { if (event.target === ref.current) close() }}>
      <div className="film-viewer-bar">
        <strong id="film-title">{film.title}</strong>
        <button type="button" onClick={close} aria-label="关闭播放器" title="关闭播放器"><X size={21} /></button>
      </div>
      <div className={`film-viewer-stage ${film.orientation === 'portrait' ? 'portrait' : ''}`}>
        {state.url ? <video src={state.url} controls playsInline autoPlay muted={film.playback === 'loop'}
          loop={film.playback === 'loop'} aria-label={film.title} onError={() => set({ error: true })} /> :
          <>
            <img src={film.poster} alt="" />
            {film.gallery && <img className="film-shot" key={index} hidden={ready !== index || missing === index}
              src={`${import.meta.env.BASE_URL}media/stills/${clip}-${index + 1}.webp`} alt={shots[index][1]}
              onLoad={() => decoded(index)} onError={() => failed(index)} />}
          </>}
      </div>
      {film.gallery && !state.url && <div className="film-viewer-bar shot-controls">
        <button type="button" aria-label="上一张" onClick={() => step(-1)}><ChevronLeft size={19} /></button>
        <span aria-live="polite">{index + 1} / {shots.length}　{missing === index ? '图片未加载' : ready === index ? shots[index][1] : '正在加载图片…'}</span>
        <button type="button" aria-label="下一张" onClick={() => step(1)}><ChevronRight size={19} /></button>
      </div>}
      <div className="film-viewer-bar film-viewer-info">
        {!cache ? <button type="button" onClick={() => startCache(true)}><CloudDownload size={15} /> 缓存后播放</button> :
          state.error ? <button type="button" onClick={() => retry(n => n + 1)}><RefreshCw size={15} /> 缓存失败，重试</button> :
          state.url ? <span>高清预览已就绪</span> : <div className="film-progress">
            <span>正在缓存 {state.percent ?? 0}%{state.length ? ` · 共 ${(state.length / 1e6).toFixed(1)} MB` : ''}</span>
            <progress aria-label="缓存进度" max="100" value={state.percent ?? 0} />
          </div>}
        {film.bilibili && <a href={film.bilibili} target="_blank" rel="noreferrer" onClick={close}>在 B 站看 <ArrowUpRight size={14} /></a>}
        {cache && !state.url && <button type="button" onClick={close}>取消</button>}
      </div>
    </dialog>
  )
}
