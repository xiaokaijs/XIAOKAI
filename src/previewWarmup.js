// Share one idle-bandwidth slot across desktop loop previews. The foreground
// player keeps the same element and its existing byte ranges when it starts.
const coordinators = new WeakMap()
const mediaEvents = ['play', 'playing', 'waiting', 'seeking', 'progress', 'pause', 'ended']
const manualQuery = '(max-width: 800px), (pointer: coarse), (prefers-reduced-motion: reduce)'
const scrollSettleMs = 160
const warmDwellMs = 260

function foregroundNeedsNetwork(video, horizon = 8) {
  if (video.paused || video.ended || video.error) return false
  if (video.seeking || video.readyState < 3) return true
  const time = video.currentTime
  const target = Number.isFinite(video.duration) ? Math.min(time + horizon, video.duration) : time + horizon
  for (let i = 0; i < video.buffered.length; i++) {
    if (video.buffered.start(i) <= time + 0.05 && video.buffered.end(i) >= target - 0.1) return false
  }
  return true
}

function coordinate(win, doc) {
  const cards = new Map()
  const near = new Set()
  const preferences = win.matchMedia(manualQuery)
  const connection = win.navigator?.connection
  let prepared = null
  let timer = 0
  let scrollPosition = win.scrollY || 0
  let scrollingDown = true
  let lastMovement = -Infinity

  function scrollWait() {
    return Math.max(0, lastMovement + scrollSettleMs - win.performance.now())
  }

  function release() {
    const card = prepared
    prepared = null
    if (!card || !card.video.paused || card.video.getAttribute('src') !== card.src) return
    card.video.preload = 'none'
    card.video.removeAttribute('src')
    card.video.load()
    card.onRelease?.()
    card.retryAt = win.performance.now() + 3500
  }

  function unavailable() {
    return doc.hidden || preferences.matches || connection?.saveData || /(^|-)2g$|3g/.test(connection?.effectiveType || '')
  }

  function readingLinkedWork(height) {
    const fragment = win.location.hash?.slice(1)
    const target = fragment && doc.getElementById(fragment)
    if (!target || !target.matches('article.project-entry, #profile')) return null
    const { top } = target.getBoundingClientRect()
    // Anchor navigation aligns a project's heading below the fixed header.
    // At that position, reserve the connection for the linked film. Once
    // the visitor scrolls on, normal look-ahead resumes.
    return top > -80 && top < height / 3 ? target : null
  }

  function choose() {
    timer = 0
    if (unavailable()) { release(); return }
    if (!near.size && !prepared) return
    const remaining = scrollWait()
    if (remaining) { timer = win.setTimeout(choose, remaining); return }
    const videos = [...doc.querySelectorAll('video[src]')]
    if (videos.some(video => foregroundNeedsNetwork(video))) { release(); return }
    // Some browsers download the whole MP4 even for preload="metadata". Reserve
    // those speculative requests for fast links with a fully buffered foreground.
    const allowFullFile = connection?.downlink >= 4 && !videos.some(video => foregroundNeedsNetwork(video, Infinity))
    const height = win.innerHeight
    const reading = readingLinkedWork(height)
    let closest = null
    let minDistance = Math.min(900, height)
    for (const card of near) {
      if (reading && !reading.contains(card.frame)) continue
      const { top, bottom } = card.frame.getBoundingClientRect()
      const distance = Math.max(top - height, -bottom)
      const visible = Math.max(0, Math.min(bottom, height) - Math.max(top, 0))
      if (bottom > top && visible >= 0.2 * (bottom - top)) {
        // The visible player is about to claim the network after its scroll
        // dwell. Starting the following work here creates an extra request.
        if (card.awaitingAutoplay()) {
          if (card !== prepared) release()
          return
        }
        continue
      }
      if (card !== prepared && (card.retryAt > win.performance.now() || card.video.getAttribute('src'))) continue
      // Browsers may fetch an entire MP4 for metadata. Only the small quick
      // encodes are eligible for speculative downloads, even on a fast link.
      if (!card.warmOpening && (!allowFullFile || !card.src.includes('/media/quick/'))) continue
      if (scrollingDown ? bottom < height / 2 : top > height / 2) continue
      if (bottom > top && distance <= minDistance) { closest = card; minDistance = distance }
    }
    if (closest === prepared) return
    release()
    if (!closest) return
    closest.beforePrepare?.()
    prepared = closest
    if (closest.warmOpening) closest.warmOpening()
    else {
      closest.video.preload = 'metadata'
      closest.video.src = closest.src
    }
  }

  function schedule() {
    if (!timer && (near.size || prepared)) timer = win.setTimeout(choose, warmDwellMs)
  }

  function onScroll() {
    const position = win.scrollY || 0
    if (Math.abs(position - scrollPosition) >= 2) {
      scrollingDown = position > scrollPosition
      scrollPosition = position
      lastMovement = win.performance.now()
    }
    schedule()
  }

  function onMedia(event) {
    const video = event.target
    if (video.tagName !== 'VIDEO') return
    if (event.type === 'play' && prepared?.video === video) prepared = null
    // Restore all bandwidth to foreground playback at the first sign of a stall.
    if (prepared && ['play', 'waiting', 'seeking'].includes(event.type) && foregroundNeedsNetwork(video)) release()
    schedule()
  }

  function onPolicyChange() {
    if (unavailable()) release()
    else schedule()
  }

  const observer = new win.IntersectionObserver(entries => {
    for (const entry of entries) {
      const card = cards.get(entry.target)
      if (!card) continue
      if (entry.isIntersecting) near.add(card)
      else near.delete(card)
    }
    schedule()
  }, { rootMargin: '900px 0px', threshold: [0, 1] })

  win.addEventListener('scroll', onScroll, { passive: true })
  for (const event of mediaEvents) doc.addEventListener(event, onMedia, true)
  doc.addEventListener('visibilitychange', onPolicyChange)
  preferences.addEventListener?.('change', onPolicyChange)
  connection?.addEventListener?.('change', onPolicyChange)

  return {
    prioritize(video) {
      if (prepared?.video !== video) release()
    },
    watch(video, frame, src, callbacks) {
      const card = { video, frame, src, ...callbacks, retryAt: 0 }
      cards.set(frame, card)
      observer.observe(frame)
      return {
        // The playback observer also consults this clock. Otherwise a loop
        // visible for 180ms while scrolling starts, then immediately unloads.
        autoplayWait() { return unavailable() ? Infinity : scrollWait() },
        prepared() { return prepared === card && (Boolean(card.warmOpening) || video.getAttribute('src') === src) },
        take() {
          if (prepared !== card) return null
          prepared = null
          return video.getAttribute('src') === src ? src : null
        },
        destroy() {
          if (prepared === card) release()
          near.delete(card)
          cards.delete(frame)
          observer.unobserve(frame)
          if (cards.size) { schedule(); return }
          win.clearTimeout(timer)
          observer.disconnect()
          win.removeEventListener('scroll', onScroll)
          for (const event of mediaEvents) doc.removeEventListener(event, onMedia, true)
          doc.removeEventListener('visibilitychange', onPolicyChange)
          preferences.removeEventListener?.('change', onPolicyChange)
          connection?.removeEventListener?.('change', onPolicyChange)
          coordinators.delete(doc)
        },
      }
    },
  }
}

export function prioritizePlayingVideo(video) {
  coordinators.get(video.ownerDocument)?.prioritize(video)
}

// Register normal loop cards with their selected same-site URL. The hero is
// primed separately. take() explicitly transfers the slot before native play.
export function registerPreviewWarmup(video, frame, src, callbacks = {}) {
  const doc = video.ownerDocument
  const win = doc?.defaultView
  if (!win?.IntersectionObserver || !win.matchMedia || !video.loop || !video.muted || win.matchMedia(manualQuery).matches ||
      win.navigator?.connection?.saveData || /(^|-)2g$|3g/.test(win.navigator?.connection?.effectiveType || '')) return null
  const url = new URL(src, doc.baseURI)
  if (url.origin !== win.location.origin || !/\/media\/(quick|clarity|previews|films)\/(?!portfolio-hero-web\.mp4$)[\w-]+\.mp4$/.test(url.pathname)) return null
  let coordinator = coordinators.get(doc)
  if (!coordinator) { coordinator = coordinate(win, doc); coordinators.set(doc, coordinator) }
  return coordinator.watch(video, frame, src, { awaitingAutoplay: () => video.paused, ...callbacks })
}
