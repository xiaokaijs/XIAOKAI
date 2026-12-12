import assert from 'node:assert/strict'
import test from 'node:test'
import { bufferedSource, downloadFilm } from '../src/bufferedFilm.js'
import { isLiteMode, preferPosters } from '../src/videoQuality.js'

const base = 'https://portfolio.test/XIAOKAI/?lite=1#profile'
const src = '/XIAOKAI/media/films/pcg-demo.mp4'
const film = '0000ftypisom-test-film'
function part(body, headers = {}, status = 200) {
  return new Response(body, { status, headers: { 'content-length': film.length, 'content-type': 'video/mp4', etag: '"rev"', ...headers } })
}
function load(fetcher, progress = () => {}, signal = new AbortController().signal) {
  return downloadFilm(src, { base, signal, progress, fetcher })
}

test('buffering selects only local HD previews in the current project', () => {
  assert.equal(bufferedSource(src, base), 'https://portfolio.test/XIAOKAI/media/clarity/pcg-demo.mp4')
  for (const url of ['https://other.test' + src, '/media/films/pcg-demo.mp4', src + '.exe', 'media/quick/ar.mp4']) {
    assert.throws(() => bufferedSource(url, base))
  }
})

test('truncated body resumes from the first missing byte with a strong validator', async () => {
  const samples = []
  let calls = 0
  const blob = await load(async (_, { headers }) => {
    if (++calls === 1) return part(film.slice(0, 9))
    assert.deepEqual(headers, { Range: 'bytes=9-', 'If-Range': '"rev"' })
    return part(film.slice(9), { 'content-range': `bytes 9-${film.length - 1}/${film.length}`, 'content-length': film.length - 9 }, 206)
  }, percent => samples.push(percent))
  assert.equal(await blob.text(), film)
  assert.deepEqual(samples, [Math.floor(900 / film.length), 100])
})

test('a complete replacement response discards old partial bytes', async () => {
  let calls = 0
  const blob = await load(async () => ++calls === 1 ? part('old') : part(film, { etag: '"new"' }))
  assert.equal(await blob.text(), film)
})

test('bad responses and cancellation never deliver a partial film', async () => {
  for (const response of [part('invalid data', { 'content-length': 12 }), part(film, { 'content-type': 'text/html' }),
    part(film, { 'content-length': 22e6 }), part('bad', {}, 206), part('short', { etag: 'W/"test"' })]) {
    await assert.rejects(load(async () => response))
  }
  const ctl = new AbortController()
  await assert.rejects(load(async () => part(film), () => ctl.abort(), ctl.signal), { name: 'AbortError' })
})

test('explicit visitor settings override temporary media slowdown', () => {
  const win = { location: new URL(base) }
  assert.equal(preferPosters(win), true)
  win.location.search = ''
  assert.equal(preferPosters(win), false)
  win.portfolioSlowMediaUntil = Date.now() + 90000
  assert.equal(preferPosters(win), true)
  win.location.search = '?lite=0'
  assert.equal(preferPosters(win), false)
})

test('slow Pages cold starts defer the first movie and maintain the same choice during mount', () => {
  const host = new URL('https://xiaokaijs.github.io/XIAOKAI/')
  const make = (ms, downlink) => ({ location: new URL(host), navigator: { connection: { downlink } },
    performance: { getEntriesByType: () => [{ responseStart: ms }] } })
  const slow = make(650, 1.6)
  assert.equal(isLiteMode(slow), true)
  slow.navigator.connection.downlink = 10
  assert.equal(isLiteMode(slow), true)
  slow.location.search = '?lite=0'
  assert.equal(isLiteMode(slow), false)
  assert.equal(isLiteMode(make(610, 12)), false)
  assert.equal(isLiteMode(make(1510)), true)
  assert.equal(isLiteMode(make(120, 2)), false)
})
