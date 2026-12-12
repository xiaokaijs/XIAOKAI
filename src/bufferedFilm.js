// Only the explicit full-buffer action uses this. Normal playback stays native.
// The largest current HD preview is 15.7 MB; never buffer arbitrary originals.
const limit = 20 * 1024 * 1024

export function bufferedSource(src, base) {
  const url = new URL(src, base)
  const folder = new URL('media/', base)
  const file = url.pathname.slice(folder.pathname.length)
  if (url.origin !== folder.origin || !url.pathname.startsWith(folder.pathname) ||
      !/^(films|previews|clarity)\/[\w-]+\.mp4$/.test(file)) throw Error('Unsupported film')
  return new URL('clarity/' + file.split('/')[1], folder).href
}

export async function downloadFilm(src, { signal, progress, fetcher = fetch, base = document.baseURI }) {
  const url = bufferedSource(src, base)
  const chunks = []
  let received = 0, length = 0, tag = null
  for (let attempt = 0; attempt < 3; attempt++) {
    const headers = received ? { Range: `bytes=${received}-`, 'If-Range': tag } : {}
    const response = await fetcher(url, { signal, headers, mode: 'same-origin' })
    const size = Number(response.headers.get('content-length'))
    const type = response.headers.get('content-type') || ''
    const etag = response.headers.get('etag')
    if (response.status === 200) {
      chunks.length = 0
      received = 0
      length = size
      tag = etag?.startsWith('"') ? etag : null
    } else if (response.status !== 206 || !received || etag !== tag || size !== length - received ||
        response.headers.get('content-range') !== `bytes ${received}-${length - 1}/${length}`) {
      await response.body?.cancel()
      throw Error('Unexpected film response')
    }
    if (!/^video\/mp4\b/i.test(type) || !Number.isSafeInteger(length) || length < 12 || length > limit) {
      await response.body?.cancel()
      throw Error('Invalid film size or type')
    }
    const reader = response.body.getReader()
    let percent = -1
    for (;;) {
      let chunk
      try { chunk = await reader.read() } catch (error) {
        if (signal.aborted || !tag || !received || attempt === 2) throw error
        break
      }
      if (chunk.done) break
      received += chunk.value.byteLength
      if (received > length) { await reader.cancel(); throw Error('Oversized film') }
      chunks.push(chunk.value)
      const next = Math.floor(received * 100 / length)
      if (percent !== next) progress(percent = next, length)
    }
    if (signal.aborted) throw signal.reason
    if (received === length) {
      const blob = new Blob(chunks, { type: 'video/mp4' })
      if (await blob.slice(4, 8).text() !== 'ftyp') throw Error('Invalid MP4')
      return blob
    }
    if (!received || !tag) break
  }
  throw Error('Incomplete film')
}
