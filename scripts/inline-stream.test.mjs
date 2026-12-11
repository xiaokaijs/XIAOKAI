import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { openInlineStart } from '../src/inlineStart.js'
import { inlineStartData } from '../src/inlineStartData.js'

const name = 'stylized-breakdown-web'
const asset = `${name}.mp4`
const mediaRoot = new URL('../public/media/start/', import.meta.url)
const metadata = inlineStartData[asset]
const files = [asset, ...metadata.parts.map((_, i) => `${name}/${i + 1}.m4s`)]
const segments = files.map(path => readFileSync(new URL(path, mediaRoot)))

function player(t, reply, holdAppend) {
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
  Object.defineProperty(video, 'src', { set: () => queueMicrotask(() => source.dispatchEvent(new Event('sourceopen'))) })
  globalThis.window = {
    location: new URL('https://test.invalid/XIAOKAI/'),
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
  const handle = openInlineStart(video, `/XIAOKAI/media/quick/${asset}`, () => { fallbacks++; result.resolve('fallback') })
  t.after(() => { handle.destroy(); delete globalThis.window })
  return { handle, result: result.promise, requests, chunks, revoked, get fallbacks() { return fallbacks } }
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
