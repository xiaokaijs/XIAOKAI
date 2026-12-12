import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { mp4Boxes } from './build-inline-starts.mjs'
import { openInlineStart, reusableOpeningWarmup } from '../src/inlineStart.js'
import { inlineStartData } from '../src/inlineStartData.js'

const mediaRoot = new URL('../public/media/start/', import.meta.url)
function readClip(name) {
  const asset = `${name}.mp4`
  const metadata = inlineStartData[asset]
  const files = [asset, ...metadata.parts.map((_, i) => `${name}/${i + 1}.m4s`)]
  return { asset, metadata, files, segments: files.map(path => readFileSync(new URL(path, mediaRoot))) }
}
const breakdown = readClip('stylized-breakdown-web')
const escapeClip = readClip('escape-pc-demo')
const { metadata, segments } = breakdown

function player(t, reply, holdAppend, { clip = breakdown, beforePlay } = {}) {
  const { asset, files, segments } = clip
  const result = Promise.withResolvers()
  const requests = [], chunks = [], revoked = []
  let source, fallbacks = 0
  class FakeMediaSource extends EventTarget {
    static isTypeSupported() { return true }
    addSourceBuffer() {
      const buffer = new EventTarget()
      buffer.appendBuffer = bytes => {
        chunks.push(Buffer.from(bytes))
        if (!holdAppend?.()) queueMicrotask(() => buffer.dispatchEvent(new Event('updateend')))
      }
      return buffer
    }
    endOfStream() { result.resolve('ended') }
  }
  const video = Object.assign(new EventTarget(), { currentTime: 0, buffered: { length: 0 } })
  Object.defineProperty(video, 'src', { set() {
    const attached = source
    queueMicrotask(() => attached.dispatchEvent(new Event('sourceopen')))
  } })
  globalThis.window = {
    location: new URL('https://test.invalid/XIAOKAI/'),
    AbortSignal,
    MediaSource: FakeMediaSource,
    URL: { createObjectURL(value) { source = value; return 'blob:film' }, revokeObjectURL(value) { revoked.push(value) } },
    async fetch(url, options) {
      const path = url.pathname.split('/media/start/')[1]
      const index = files.indexOf(path)
      assert.ok(index >= 0, `unexpected media request: ${url}`)
      const attempt = requests.filter(request => request.index === index).length + 1
      requests.push({ index, attempt, ...options })
      return reply?.(index, attempt, options.signal, chunks) ?? new Response(segments[index])
    },
  }
  const src = `/XIAOKAI/media/quick/${asset}`
  beforePlay?.(src, video)
  const handle = openInlineStart(video, src, () => { fallbacks++; result.resolve('fallback') })
  t.after(() => { handle.destroy(); delete globalThis.window })
  return { handle, video, src, result: result.promise, requests, chunks, revoked, get fallbacks() { return fallbacks } }
}

function interrupted(index) {
  const partial = segments[index].subarray(0, 53 * 1024 + 97)
  let sent = false
  const body = new ReadableStream({ pull(controller) {
    if (sent) return controller.error(new TypeError('interrupted transfer'))
    sent = true
    controller.enqueue(partial)
  } }, { highWaterMark: 0 })
  return new Response(body, { headers: { 'Content-Length': segments[index].length } })
}

test('a partial fragment is retried locally and delivered to the MSE parser exactly once', { timeout: 2000 }, async t => {
  let committedAtRetry = 0
  const film = player(t, (index, attempt, signal, chunks) => {
    if (index !== 1) return
    if (attempt === 1) return interrupted(index)
    committedAtRetry = chunks.reduce((total, chunk) => total + chunk.length, 0) - segments[0].length
  })
  assert.equal(await film.result, 'ended')
  assert.ok(committedAtRetry > 4096 && committedAtRetry < segments[1].length)
  assert.equal(film.fallbacks, 0)
  assert.equal(film.handle.complete, true)
  assert.deepEqual(Buffer.concat(film.chunks), Buffer.concat(segments))
  assert.deepEqual(film.requests.map(request => request.index), [0, 1, 1, ...metadata.parts.slice(1).map((_, i) => i + 2)])
  assert.equal(film.requests[2].cache, 'reload')
})

test('a missing continuation falls back once and the incomplete stream is released', { timeout: 2000 }, async t => {
  const film = player(t, index => index === 1 ? new Response(null, { status: 404 }) : undefined)
  assert.equal(await film.result, 'fallback')
  assert.equal(film.fallbacks, 1)
  assert.deepEqual(film.requests.map(request => request.index), [0, 1])
  assert.deepEqual(film.revoked, ['blob:film'])
})

test('the hero releases its buffered first frames before the rest of the opening has arrived', { timeout: 2500 }, async t => {
  const hero = readClip('portfolio-hero-web')
  const opening = hero.segments[0]
  const { firstBuffer } = hero.metadata
  // The second media fragment ends at 2.5 seconds in the opening used here.
  const earlyBytes = [...mp4Boxes(opening)].filter(box => box.type === 'mdat')[1].end
  assert.ok(earlyBytes < firstBuffer && firstBuffer < opening.length)
  let source
  const body = new ReadableStream({ start(controller) { source = controller } })
  const film = player(t, index => index === 0 ? new Response(body) : undefined, undefined, { clip: hero })

  source.enqueue(opening.subarray(0, earlyBytes))
  await new Promise(setImmediate)
  assert.equal(film.chunks.length, 0)

  source.enqueue(opening.subarray(earlyBytes, firstBuffer))
  await new Promise(setImmediate)
  assert.deepEqual(Buffer.concat(film.chunks), opening.subarray(0, firstBuffer))

  source.enqueue(opening.subarray(firstBuffer))
  source.close()
  assert.equal(await film.result, 'ended')
  assert.equal(film.requests.filter(request => request.index === 0).length, 1)
  assert.deepEqual(Buffer.concat(film.chunks), Buffer.concat(hero.segments))
})

test('Escape approaching, opening, leaving before a frame and returning share one request for the opening', { timeout: 2500 }, async t => {
  const opening = Promise.withResolvers()
  let abandonedFallbacks = 0
  const film = player(t, index => index === 0 ? opening.promise : undefined, undefined, {
    clip: escapeClip,
    beforePlay(src, video) {
      reusableOpeningWarmup(src)()
      const abandoned = openInlineStart(video, src, () => abandonedFallbacks++)
      abandoned.destroy()
    },
  })
  const firstRequests = film.requests.filter(({ index }) => index === 0)
  assert.equal(firstRequests.length, 1)
  assert.equal(firstRequests[0].signal.aborted, false)
  opening.resolve(new Response(escapeClip.segments[0]))
  assert.equal(await film.result, 'ended')
  assert.equal(abandonedFallbacks, 0)
  assert.equal(film.requests.filter(({ index }) => index === 0).length, 1)
  assert.deepEqual(Buffer.concat(film.chunks), Buffer.concat(escapeClip.segments))
})

test('Escape retries a truncated warmed opening and never appends those incomplete bytes', { timeout: 2500 }, async t => {
  const short = escapeClip.segments[0].subarray(0, 59)
  const film = player(t, (index, attempt) => index === 0 && attempt === 1 ? new Response(short) : undefined,
    undefined, { clip: escapeClip, beforePlay: src => reusableOpeningWarmup(src)() })
  assert.equal(await film.result, 'ended')
  assert.equal(film.requests.filter(({ index }) => index === 0).length, 2)
  assert.deepEqual(Buffer.concat(film.chunks), Buffer.concat(escapeClip.segments))
})

test('returning to Escape reuses completed segments and re-requests the interrupted segment', { timeout: 2500 }, async t => {
  const pending = Promise.withResolvers()
  const film = player(t, (index, attempt, signal) => {
    if (index !== 2 || attempt !== 1) return
    pending.resolve(signal)
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('left this card')), { once: true }))
  }, undefined, { clip: escapeClip })
  const abandoned = await pending.promise
  await new Promise(setImmediate)
  assert.deepEqual(Buffer.concat(film.chunks), Buffer.concat(escapeClip.segments.slice(0, 2)))
  const split = film.chunks.length
  film.handle.destroy()
  assert.equal(abandoned.aborted, true)
  const result = Promise.withResolvers()
  const second = openInlineStart(film.video, film.src, () => result.resolve('fallback'), 6.25)
  t.after(() => second.destroy())
  assert.equal(await Promise.race([film.result, result.promise]), 'ended')
  assert.deepEqual(film.requests.map(request => request.index), [0, 1, 2, 2, 3, 4])
  assert.deepEqual(Buffer.concat(film.chunks.slice(split)), Buffer.concat(escapeClip.segments))
})

test('a slow but successful Escape opening can arrive after 5.6 seconds without starting another player', { timeout: 2500 }, async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const opening = Promise.withResolvers()
  const film = player(t, index => index === 0 ? opening.promise : undefined, undefined, { clip: escapeClip })
  await new Promise(setImmediate)
  now = 5600
  t.mock.timers.tick(now)
  opening.resolve(new Response(escapeClip.segments[0]))
  assert.equal(await film.result, 'ended')
  assert.equal(film.fallbacks, 0)
  assert.equal(film.requests.filter(({ index }) => index === 0).length, 1)
  assert.deepEqual(Buffer.concat(film.chunks), Buffer.concat(escapeClip.segments))
})

test('a second truncated response falls back after one retry', { timeout: 2000 }, async t => {
  const film = player(t, index => index === 1 ? interrupted(index) : undefined)
  assert.equal(await film.result, 'fallback')
  assert.equal(film.fallbacks, 1)
  assert.deepEqual(film.requests.map(request => request.index), [0, 1, 1])
})

test('navigation cancels both in-flight transfers without starting a fallback player', async t => {
  const film = player(t, (index, attempt, signal) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true })
  }))
  film.handle.destroy()
  await new Promise(setImmediate)
  assert.ok(film.requests.every(request => request.signal.aborted))
  assert.equal(film.fallbacks, 0)
  assert.deepEqual(film.revoked, ['blob:film'])
})

test('a stalled SourceBuffer update is released by the segment deadline', { timeout: 1500 }, async t => {
  let now = 0
  t.mock.method(performance, 'now', () => now)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const held = Promise.withResolvers()
  const film = player(t, undefined, () => { held.resolve(); return true })
  await held.promise
  now = 5501
  t.mock.timers.tick(now)
  await new Promise(setImmediate)
  assert.equal(film.fallbacks, 1)
  assert.deepEqual(film.revoked, ['blob:film'])
})
