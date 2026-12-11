import { inlineStartData } from './inlineStartData.js'

function waitForUpdate(target, event, signal, start) {
  return new Promise((resolve, reject) => {
    function cleanup() {
      target.removeEventListener(event, done)
      target.removeEventListener('error', stop)
      signal.removeEventListener('abort', stop)
    }
    function done() { cleanup(); resolve() }
    function stop() { cleanup(); reject(new Error('Media segment interrupted')) }
    if (signal.aborted) return stop()
    target.addEventListener(event, done)
    target.addEventListener('error', stop)
    signal.addEventListener('abort', stop)
    try { start?.() } catch (error) { cleanup(); reject(error) }
  })
}

// Coalesce network reads into bounded SourceBuffer appends. Fetch can return
// 200 for a Range request, in which case we discard the prefix as it streams.
async function appendStream(response, skip, expected, batchSize, append, touch) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Streaming response unavailable')
  const batch = new Uint8Array(batchSize)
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
        if (used === batch.length) { await append(batch); used = 0 }
      }
    }
    if (skip || !received || (expected && received !== expected)) throw new Error('Incomplete video segment')
    if (used) await append(batch.subarray(0, used))
    return received
  } finally {
    reader.releaseLock()
  }
}

function remainder(response, offset, size) {
  if (response.status === 200) {
    const declared = Number(response.headers.get('Content-Length'))
    if (declared && declared !== size) throw new Error('Unexpected full video length')
    return { skip: offset, expected: size }
  }
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers.get('Content-Range') || '')
  if (response.status !== 206 || !range || Number(range[1]) !== offset ||
      Number(range[2]) !== size - 1 || Number(range[3]) !== size) throw new Error('Invalid video byte range')
  return { skip: 0, expected: size - offset }
}

function inlineStartInfo(siteSource) {
  const browser = globalThis.window
  const Media = browser?.MediaSource
  if (typeof siteSource !== 'string' || !Media?.isTypeSupported || !browser.fetch ||
      !browser.location?.href || !browser.URL?.createObjectURL) return null
  const address = new URL(siteSource, browser.location.href)
  const name = /\/media\/quick\/([^/]+\.mp4)$/.exec(address.pathname)?.[1]
  if (!name || address.origin !== browser.location.origin || !/^https?:$/.test(address.protocol) || !Object.hasOwn(inlineStartData, name)) return null
  const { bytes, size, duration, mime, revision } = inlineStartData[name]
  if (!(bytes > 0 && size > bytes && duration > 0) || !Media.isTypeSupported(mime)) return null
  // Retire both cached responses together when the source encode changes.
  address.searchParams.set('clip', revision)
  return { address, bytes, size, duration, mime }
}

export function supportsInlineStart(siteSource) {
  return Boolean(inlineStartInfo(siteSource))
}

// A synchronous attachment keeps play() in the visitor's original gesture. The
// owner switches src in onFallback while the old playhead is still available.
export function openInlineStart(video, siteSource, onFallback) {
  const info = inlineStartInfo(siteSource)
  if (!info) return null
  const browser = window
  const { address, bytes, size, duration, mime } = info
  const head = new URL(address)
  head.pathname = head.pathname.replace('/media/quick/', '/media/start/')

  let source, url
  try { source = new browser.MediaSource(); url = browser.URL.createObjectURL(source) } catch { return null }
  const controller = new AbortController()
  const { signal } = controller
  let complete = false
  let timer = 0
  let lastActivity = performance.now()
  let deadline = 5500

  function touch() { lastActivity = performance.now() }
  function destroy() {
    if (signal.aborted) return
    clearTimeout(timer)
    controller.abort()
    browser.URL.revokeObjectURL(url)
  }
  function fallback() {
    if (signal.aborted) return
    try { onFallback() } finally { destroy() }
  }
  function checkActivity() {
    const left = lastActivity + deadline - performance.now()
    if (left <= 0) fallback()
    else timer = setTimeout(checkActivity, left)
  }
  function onSeek() {
    const time = video.currentTime
    if (time <= 0.05) return
    const ranges = video.buffered
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) - 0.08 <= time && time <= ranges.end(i) + 0.08) return
    }
    fallback()
  }
  video.addEventListener('seeking', onSeek, { signal })

  async function stream() {
    const opened = waitForUpdate(source, 'sourceopen', signal, () => { video.src = url })
    const options = { signal, mode: 'same-origin' }
    const headFetch = browser.fetch(head, { ...options, priority: 'high' })
    const tailFetch = browser.fetch(address, { ...options, headers: { Range: `bytes=${bytes}-` }, priority: 'low' })
    tailFetch.catch(() => {}) // Its result is consumed after the prefix has been appended.
    const [, headResponse] = await Promise.all([opened, headFetch])
    if (headResponse.status !== 200) throw new Error('Missing video prefix')
    const buffer = source.addSourceBuffer(mime)
    source.duration = duration
    const append = (part) => waitForUpdate(buffer, 'updateend', signal, () => buffer.appendBuffer(part))
    await appendStream(headResponse, 0, bytes, 24 * 1024, append, touch)
    deadline = 8000
    const tail = await tailFetch
    const { skip, expected } = remainder(tail, bytes, size)
    const received = await appendStream(tail, skip, expected, 64 * 1024, append, touch)
    if (received <= skip) throw new Error('Missing video tail')
    source.endOfStream()
    complete = true
    clearTimeout(timer)
  }
  timer = setTimeout(checkActivity, deadline)
  stream().catch(fallback)
  return { url, get complete() { return complete }, destroy }
}
