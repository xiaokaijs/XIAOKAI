import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { hasFastMediaTransfer, initialInlineSource, preferredVideoRoute, probeVideoRoute, quickVideoSource, videoSource } from '../src/videoSources.js'

const desktop = { compact: false, limited: false }
const path = '/XIAOKAI/media/films/portfolio-hero-web.mp4'

test('desktop standard preview is the stream encode', () => {
  assert.equal(videoSource(path, desktop), '/XIAOKAI/media/stream/portfolio-hero-web.mp4')
  assert.equal(videoSource(path, { ...desktop, reduced: true }), videoSource(path, desktop))
})

test('limited connections use the lowest tier and compact screens cap their normal tier', () => {
  assert.equal(videoSource(path, { compact: true }), path.replace('/films/', '/mobile/'))
  for (const policy of [{ limited: true }, { compact: true, limited: true }]) {
    assert.equal(videoSource(path, policy), path.replace('/films/', '/quick/'))
  }
})

test('start small until a recent, uncached video actually transferred quickly from this host', () => {
  const origin = 'https://example.org'
  const now = 200000
  const media = { name: origin + path.replace('/films/', '/quick/'), encodedBodySize: 300000,
    transferSize: 300300, duration: 600, responseEnd: now - 500 }
  assert.equal(hasFastMediaTransfer([media], origin, now), true)
  for (const bad of [{ duration: 6000 }, { transferSize: 0 }, { responseEnd: 1000 },
    { name: 'https://other.example/video.mp4' }, { name: origin + '/assets/app.js' }]) {
    assert.equal(hasFastMediaTransfer([{ ...media, ...bad }], origin, now), false)
  }
  assert.equal(quickVideoSource('/other/example.mp4'), '/other/example.mp4')
  assert.equal(initialInlineSource(path.replace('/films/', '/quick/')), path.replace('/films/', '/quick/'))
})

test('source selection preserves the host, site prefix, suffix and non-film paths', () => {
  assert.equal(videoSource(`https://example.org${path}?demo=1#t=5`, desktop), `https://example.org/XIAOKAI/media/stream/portfolio-hero-web.mp4?demo=1#t=5`)
  assert.equal(videoSource('/XIAOKAI/media/dagger.webp', desktop), '/XIAOKAI/media/dagger.webp')
})

test('visible projects share one non-video probe; clicks go straight to Pages until it qualifies', async () => {
  const location = new URL('https://xiaokaijs.github.io/XIAOKAI/#character-rendering')
  const revision = 'c'.repeat(40)
  const project = '/XIAOKAI/media/quick/stylized-breakdown-web.mp4'
  const calls = []
  let reply
  const fetcher = (url, options) => {
    calls.push([url, options])
    return new Promise(resolve => { reply = resolve })
  }
  const probe = () => probeVideoRoute(project.replace('/quick/', '/stream/'), { location, revision, fetcher })
  assert.equal(preferredVideoRoute(project, location, true, revision), project)
  const pending = probe()
  assert.equal(probe(), pending)
  assert.equal(preferredVideoRoute(project, location, true, revision), project)
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], `https://raw.githubusercontent.com/xiaokaijs/XIAOKAI/${revision}/.gitattributes`)
  assert.equal(calls[0][1].cache, 'no-store')
  reply(new Response('* text=auto'))
  assert.equal(await pending, true)
  assert.equal(probe(), pending)
  for (const file of ['stylized-breakdown-web.mp4', 'taptap-first-light.mp4', 'pcg-demo.mp4', 'mmd03-middle-loop.mp4']) {
    const relative = `/XIAOKAI/media/quick/${file}?v=1#t=3`
    const expected = `https://raw.githubusercontent.com/xiaokaijs/XIAOKAI/${revision}/public/media/quick/${file}?v=1#t=3`
    assert.equal(preferredVideoRoute(relative, location, true, revision), expected)
    assert.equal(preferredVideoRoute(`${location.origin}${relative}`, location, true, revision), expected)
    for (const folder of ['mobile', 'stream', 'films']) {
      const source = relative.replace('/quick/', `/${folder}/`)
      assert.equal(preferredVideoRoute(source, location, true, revision), source)
    }
  }
  for (const source of ['/XIAOKAI/media/quick/portfolio-hero-web.mp4', '/XIAOKAI/media/quick/vr-extension-demo.mp4',
    '/other/media/quick/taptap-first-light.mp4', 'https://example.org/XIAOKAI/media/quick/taptap-first-light.mp4']) {
    assert.equal(preferredVideoRoute(source, location, true, revision), source)
  }
})

test('a slow, failed, or unexpected probe response keeps clicks local for the session', async () => {
  const location = new URL('https://xiaokaijs.github.io/XIAOKAI/')
  const project = '/XIAOKAI/media/quick/pcg-demo.mp4'
  for (const [digit, duration, response] of [
    ['0', 1240, () => new Response('* text=auto')], ['1', 10, () => new Response('<html>proxy login</html>')],
    ['2', 10, () => new Response('error', {status: 503})], ['3', 10, () => { throw new Error('network') }],
  ]) {
    const revision = digit.repeat(40)
    const times = [100, 100 + duration]
    const fetcher = async () => response()
    const options = { location, revision, fetcher, now: () => times.shift() }
    assert.equal(await probeVideoRoute(project, options), false)
    assert.equal(preferredVideoRoute(project, location, true, revision), project)
    assert.equal(await probeVideoRoute(project, { ...options, fetcher: () => assert.fail('duplicate probe') }), false)
  }
})

test('a hanging probe aborts on deadline without blocking the site route', async () => {
  const location = new URL('https://xiaokaijs.github.io/XIAOKAI/')
  const revision = '4'.repeat(40), project = '/XIAOKAI/media/quick/taptap-first-light.mp4'
  let signal
  const fetcher = (url, options) => new Promise((resolve, reject) => {
    signal = options.signal
    signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
  })
  const pending = probeVideoRoute(project, { location, revision, fetcher })
  assert.equal(preferredVideoRoute(project, location, true, revision), project)
  assert.equal(await pending, false)
  assert.equal(signal.aborted, true)
})

test('local copies, offline sessions, preview paths and non-listed films make no probe requests', async () => {
  const source = '/XIAOKAI/media/quick/taptap-first-light.mp4'
  const locations = ['http://localhost:5173/XIAOKAI/', 'file:///E:/portfolio/index.html',
    'https://somefork.github.io/XIAOKAI/', 'https://xiaokaijs.github.io/XIAOKAI/pr/42/', 'https://xiaokaijs.github.io/other/']
  let requests = 0
  const fetcher = () => { requests++; return Promise.resolve(new Response('* text=auto')) }
  for (const address of locations) {
    assert.equal(preferredVideoRoute(source, new URL(address), true), source)
    assert.equal(await probeVideoRoute(source, { location: new URL(address), fetcher }), false)
  }
  const location = new URL('https://xiaokaijs.github.io/XIAOKAI/')
  assert.equal(preferredVideoRoute(source, location, false), source)
  assert.equal(preferredVideoRoute(source, location, true, 'main'), source)
  assert.equal(await probeVideoRoute(source, { location, online: false, fetcher }), false)
  assert.equal(await probeVideoRoute(source.replace('taptap-first-light','portfolio-hero-web'), { location, fetcher }), false)
  assert.equal(await probeVideoRoute(source.replace('/quick/', '/films/'), { location, fetcher }), false)
  assert.equal(requests, 0)
})

function hasFastStart(file) {
  const buffer = readFileSync(file)
  for (let i = 0; i + 8 <= buffer.length;) {
    const size = buffer.readUInt32BE(i)
    const type = buffer.toString('ascii', i + 4, i + 8)
    if (type === 'moov') return true
    if (type === 'mdat' || size < 8) return false
    i += size
  }
  return false
}

test('each film has an indexed, smaller file at all three inline URLs', () => {
  const root = new URL('../public/media/', import.meta.url)
  for (const name of readdirSync(new URL('films/', root)).filter((file) => file.endsWith('.mp4'))) {
    const master = statSync(new URL(`films/${name}`, root)).size
    for (const policy of [desktop, { compact: true }, { limited: true }]) {
      const relative = videoSource(`/media/films/${name}`, policy).slice('/media/'.length)
      const file = new URL(relative, root)
      assert.ok(statSync(file).size < master, relative)
      assert.ok(hasFastStart(file), relative)
    }
  }
})
