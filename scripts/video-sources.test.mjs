import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { hasFastMediaTransfer, initialInlineSource, preferredVideoRoute, quickVideoSource, videoSource } from '../src/videoSources.js'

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

test('the canonical deployment routes only the four measured quick files to its exact release', () => {
  const location = new URL('https://xiaokaijs.github.io/XIAOKAI/#character-rendering')
  const revision = 'c'.repeat(40)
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

test('local copies, offline sessions, preview paths and forks keep their own files', () => {
  const source = '/XIAOKAI/media/quick/taptap-first-light.mp4'
  const locations = ['http://localhost:5173/XIAOKAI/', 'file:///E:/portfolio/index.html',
    'https://somefork.github.io/XIAOKAI/', 'https://xiaokaijs.github.io/XIAOKAI/pr/42/', 'https://xiaokaijs.github.io/other/']
  for (const address of locations) assert.equal(preferredVideoRoute(source, new URL(address), true), source)
  const location = new URL('https://xiaokaijs.github.io/XIAOKAI/')
  assert.equal(preferredVideoRoute(source, location, false), source)
  assert.equal(preferredVideoRoute(source, location, true, 'main'), source)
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
