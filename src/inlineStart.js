import { inlineStartData } from './inlineStartData.js'

function waitForUpdate(target, event, signal, start) {
  return new Promise((resolve, reject) => {
    function cleanup() {
      target.removeEventListener(event, done)
      target.removeEventListener('error', stop)
      target.removeEventListener('abort', stop)
      signal.removeEventListener('abort', stop)
    }
    function done() { cleanup(); resolve() }
    function stop() { cleanup(); reject(new Error('Media segment interrupted')) }
    if (signal.aborted) return stop()
    target.addEventListener(event, done)
    target.addEventListener('error', stop)
    target.addEventListener('abort', stop)
    signal.addEventListener('abort', stop)
    try { start?.() } catch (error) { cleanup(); reject(error) }
  })
}

// Send incoming bytes promptly near the playhead. Coalesce reads when ahead.
async function appendStream(response, skip, expected, append, needsData, touch, firstBuffer = 0) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Streaming response unavailable')
  let opening = Math.max(0, firstBuffer - skip)
  let batch = new Uint8Array(opening || 32 * 1024)
  let used = 0
  let received = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value.byteLength) continue
      touch()
      received += value.byteLength
      if (expected && received > expected) throw new Error('Unexpected video segment length')
      let offset = Math.min(skip, value.byteLength)
      skip -= offset
      while (offset < value.byteLength) {
        const count = Math.min(batch.length - used, value.byteLength - offset)
        batch.set(value.subarray(offset, offset + count), used)
        used += count
        offset += count
        if (used === batch.length) {
          await append(batch)
          used = 0
          if (opening) { opening = 0; batch = new Uint8Array(32 * 1024) }
        }
      }
      if (!opening && used >= 4096 && needsData()) {
        await append(batch.subarray(0, used))
        used = 0
      }
    }
    if (skip || !received || (expected && received !== expected)) throw new Error('Incomplete video segment')
    if (used) await append(batch.subarray(0, used))
  } finally {
    reader.releaseLock()
  }
}

function inlineStartInfo(siteSource) {
  const browser = globalThis.window
  const Media = browser?.MediaSource
  if (typeof siteSource !== 'string' || !Media?.isTypeSupported || !browser.fetch ||
      !browser.location?.href || !browser.URL?.createObjectURL) return null
  const address = new URL(siteSource, browser.location.href)
  const name = /\/media\/quick\/([^/]+\.mp4)$/.exec(address.pathname)?.[1]
  if (!name || address.origin !== browser.location.origin || !/^https?:$/.test(address.protocol) || !Object.hasOwn(inlineStartData, name)) return null
  const { bytes, size, duration, mime, revision, parts, firstBuffer } = inlineStartData[name]
  if (!(bytes > 0 && size > bytes && duration > 0) || !parts?.length || !Media.isTypeSupported(mime)) return null
  address.searchParams.set('clip', revision)
  address.pathname = address.pathname.replace('/media/quick/', '/media/start/')
  return { address, sizes: [bytes, ...parts], duration, mime, firstBuffer, hero: name === 'portfolio-hero-web.mp4',
    reusableOpening: name === 'escape-pc-demo.mp4' && bytes <= 65536 && size <= 600 * 1024 && Boolean(browser.AbortSignal?.timeout) }
}

export function supportsInlineStart(siteSource) {
  return Boolean(inlineStartInfo(siteSource))
}

// The link primer, the adjacent card and the player share one small download.
function openingEntry(info) {
  const key = info.address.href
  let entry = window.portfolioLoopOpening
  if (entry?.url !== key) {
    const response = window.fetch(info.address, { mode: 'same-origin', priority: 'high', signal: window.AbortSignal.timeout(15000) })
    entry = { url: key, response }
    window.portfolioLoopOpening = entry
  }
  entry.bytes ??= entry.response.then(async response => {
    if (response.status !== 200) throw new Error('Preview opening unavailable')
    const bytes = await response.arrayBuffer()
    if (bytes.byteLength !== info.sizes[0]) throw new Error('Incomplete preview opening')
    return bytes
  }).catch(error => {
    if (window.portfolioLoopOpening === entry) window.portfolioLoopOpening = null
    throw error
  })
  return entry
}

export function reusableOpeningWarmup(siteSource) {
  const info = inlineStartInfo(siteSource)
  return info?.reusableOpening ? () => { openingEntry(info).bytes.catch(() => {}) } : null
}

// A synchronous attachment keeps play() in the visitor's original gesture. The
// owner switches src in onFallback while the old playhead is still available.
export function openInlineStart(video, siteSource, onFallback, resumeAt = 0) {
  const info = inlineStartInfo(siteSource)
  if (!info || (resumeAt > 0 && !info.reusableOpening)) return null
  const browser = window
  const { address, sizes, duration, mime, hero } = info

  let source, url
  try { source = new browser.MediaSource(); url = browser.URL.createObjectURL(source) } catch { return null }
  const controller = new AbortController()
  const { signal } = controller
  // Only the short Escape loop keeps completed compressed parts across visits.
  // Mid-download parts are still released as soon as another work needs bandwidth.
  const replayParts = info.reusableOpening ? (openingEntry(info).parts ??= new Map()) : null
  let restoringTime = resumeAt
  let complete = false
  const requests = new Set()
  let openingTimer = 0
  function destroy() {
    if (signal.aborted) return
    clearTimeout(openingTimer)
    controller.abort()
    for (const request of requests) request.controller.abort()
    requests.clear()
    browser.URL.revokeObjectURL(url)
  }
  function fallback() {
    if (signal.aborted) return
    try { onFallback() } finally { destroy() }
  }
  function needsData() {
    const time = video.currentTime
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= time + 0.08 && video.buffered.end(i) >= time + 8) return false
    }
    return true
  }
  function onSeek() {
    const time = video.currentTime
    if (time <= 0.05) return
    const returning = restoringTime > 0 && Math.abs(time - restoringTime) < 0.12
    restoringTime = 0
    if (returning) return
    const ranges = video.buffered
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) - 0.08 <= time && time <= ranges.end(i) + 0.08) return
    }
    fallback()
  }
  video.addEventListener('seeking', onSeek, { signal })

  function fetchPart(index, retry = false) {
    const part = new URL(address)
    if (index) part.pathname = part.pathname.replace(/\.mp4$/, `/${index}.m4s`)
    // The HTML starts this one small request before React arrives. Transfer
    // ownership of the same promise and controller to the active player.
    if (!index && !retry && hero && browser.portfolioHeroOpening?.url === part.href) {
      const request = browser.portfolioHeroOpening
      request.claim()
      requests.add(request)
      return request
    }
    const controller = new AbortController()
    let response
    if (!index && info.reusableOpening) response = openingEntry(info).bytes.then(bytes => new Response(bytes))
    else if (replayParts?.has(index)) response = Promise.resolve(new Response(replayParts.get(index)))
    else response = browser.fetch(part, {
      signal: controller.signal, mode: 'same-origin', priority: index ? 'auto' : 'high',
      cache: retry ? 'reload' : 'default',
    })
    response.catch(() => {}) // A lookahead may reject before the current part finishes.
    const request = { controller, response }
    requests.add(request)
    return request
  }

  async function consumePart(index, request, buffer, onProgress) {
    let committed = 0
    const capture = index && replayParts && !replayParts.has(index) ? new Uint8Array(sizes[index]) : null
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) request = fetchPart(index, true)
      let idleTimer, lastActivity = performance.now(), permanent = false
      const deadline = index ? 7500 : 5500
      function checkActivity() {
        const left = lastActivity + deadline - performance.now()
        if (left <= 0) request.controller.abort()
        else idleTimer = setTimeout(checkActivity, left)
      }
      // The shared opening has its own network deadline. The decoder's deadline
      // starts once those bytes are available, including after a slow first visit.
      const sharedOpening = index === 0 && info.reusableOpening
      if (!sharedOpening) idleTimer = setTimeout(checkActivity, deadline)
      try {
        const response = await request.response
        if (signal.aborted) throw new Error('Playback ended')
        if (sharedOpening) {
          lastActivity = performance.now()
          idleTimer = setTimeout(checkActivity, deadline)
        }
        if (response.status !== 200) {
          permanent = response.status >= 400 && response.status < 500 && ![408, 425, 429].includes(response.status)
          throw new Error(`Unavailable video part (${response.status})`)
        }
        const declared = Number(response.headers.get('Content-Length'))
        if (declared && declared !== sizes[index]) throw new Error('Unexpected video part length')
        const append = async part => {
          // A missing decoder update must also end on the per-request deadline.
          // Its parser position is unknown, so the native player takes over.
          try { await waitForUpdate(buffer, 'updateend', request.controller.signal, () => buffer.appendBuffer(part)) }
          catch (error) { permanent = true; throw error }
          capture?.set(part, committed)
          committed += part.byteLength
          onProgress(committed)
        }
        // A few complete seconds protect the opening reel from an immediate stall.
        // The rest of the same response can keep loading after the first frame.
        const firstBuffer = index === 0 ? (info.firstBuffer || (sharedOpening ? sizes[0] : 0)) : 0
        await appendStream(response, committed, sizes[index], append, needsData, () => { lastActivity = performance.now() }, firstBuffer)
        if (capture) replayParts.set(index, capture)
        return
      } catch (error) {
        request.controller.abort()
        if (signal.aborted || permanent || attempt === 1) throw error
        // Only this short file is retried. The parser keeps any previously
        // appended bytes, including a partially received MP4 fragment.
      } finally {
        clearTimeout(idleTimer)
        requests.delete(request)
      }
    }
  }

  async function stream() {
    openingTimer = setTimeout(fallback, 5500)
    const opened = waitForUpdate(source, 'sourceopen', signal, () => { video.src = url })
    let current = fetchPart(0)
    let ahead = fetchPart(1)
    await opened
    clearTimeout(openingTimer)
    const buffer = source.addSourceBuffer(mime)
    source.duration = duration
    for (let i = 0; i < sizes.length; i++) {
      // Give the first fragments most of the connection before the next
      // download starts. Two equal-priority bodies can starve the playhead.
      await consumePart(i, current, buffer, committed => {
        if (!ahead && i + 1 < sizes.length && committed >= sizes[i] * 0.75) ahead = fetchPart(i + 1)
      })
      if (signal.aborted) return
      current = ahead
      ahead = null
    }
    source.endOfStream()
    complete = true
  }
  stream().catch(fallback)
  return { url, get complete() { return complete }, destroy }
}
