import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import test from 'node:test'
import * as portfolioQuality from '../src/videoQuality.js'

const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
const boot = new Script(html.match(/<script>([\s\S]*?portfolioProjectPreview[\s\S]*?)<\/script>/)[1])
const site = 'https://example.test/XIAOKAI/'

function start(hash, settings = {}) {
  const window = new EventTarget()
  const document = Object.assign(new EventTarget(), { baseURI: site, hidden: !!settings.hidden,
    head: { dataset: { heroVideo: settings.hero || '/XIAOKAI/media/clarity/portfolio-hero-web.mp4' } } })
  const preferences = Object.assign(new EventTarget(), { matches: !!settings.manual })
  const connection = Object.assign(new EventTarget(), { effectiveType: '4g', downlink: 0.22, ...settings.connection })
  const made = [], timers = new Set()
  const location = new URL(hash, site)
  Object.assign(window, { location, document, innerWidth: 1440, navigator: { connection }, matchMedia: () => preferences }, settings.browser)
  document.createElement = tag => {
    assert.equal(tag, 'video')
    const video = Object.assign(new EventTarget(), { src: '', dataset: {}, loads: 0,
      removeAttribute(name) { this[name] = '' }, load() { this.loads++ },
      getBoundingClientRect: () => ({ top: 1300, bottom: 1500 }) })
    made.push(video)
    return video
  }
  boot.runInNewContext({ window, document, location, navigator: { connection }, URL, AbortController, portfolioQuality,
    matchMedia: () => preferences, innerHeight: 900, requestAnimationFrame: fn => fn(),
    setTimeout(fn) { timers.add(fn); return fn }, clearTimeout(fn) { timers.delete(fn) } })
  return { window, document, made, location, preferences, connection, timers }
}

test('parse-time destinations match the actual card anchors and start at 720p even on very weak links', () => {
  const profile = app.match(/const profileFilm = \{([\s\S]*?)\n\}/)[1]
  const cards = [['profile', profile], ...app.split(/\n    slug: '/).slice(1).map(text => [text.split("'", 1)[0], text])]
  const expected = new Set()
  for (const [slug, body] of cards) {
    const source = body.match(/src: assetPath\('\/media\/films\/([^']+\.mp4)'\)/)?.[1]
    const loop = /playback: 'loop'/.test(body.split(/\n  \},/)[0])
    const { window, made } = start('#' + slug)
    if (!loop) { assert.equal(made.length, 0, slug); continue }
    expected.add('#' + slug)
    assert.ok(source, slug)
    assert.equal(made.length, 1, slug)
    assert.equal(made[0].src, '/XIAOKAI/media/clarity/' + source)
    assert.equal(window.portfolioProjectPreview.hash, '#' + slug)
    assert.equal(window.portfolioProjectPreview.take(), made[0])
    assert.equal(window.portfolioProjectPreview.take(), null)
    assert.equal(window.portfolioIntroVideo, undefined)
    assert.equal(readFileSync(new URL('../public/media/clarity/' + source, import.meta.url)).byteLength > 0, true)
  }
  const mapping = html.match(/const files = \{([^}]+)\}/)[1]
  assert.deepEqual(new Set([...mapping.matchAll(/'(#[\w-]+)':/g)].map(match => match[1])), expected)
  assert.match(app, /anchor=\{project\.slug\}/)
  assert.match(app, /anchor="profile"/)
})

test('the light link skips both homepage and project video priming', () => {
  for (const hash of ['', '#top', '#pcg-forest', '#profile']) {
    assert.equal(start('?lite=1' + hash, { connection: { downlink: 24 } }).made.length, 0)
  }
})

test('mobile and save-data Escape links wait for a tap even when MediaSource is supported', () => {
  const browser = { AbortSignal, URL: { createObjectURL() {} }, MediaSource: { isTypeSupported: () => true },
    fetch() { assert.fail('should not prefetch') } }
  for (const settings of [{ manual: true }, { connection: { saveData: true } }, { connection: { effectiveType: '3g' } }]) {
    const view = start('#escape', { ...settings, browser })
    assert.equal(view.made.length, 0)
  }
  const view = start('#escape', { browser })
  assert.equal(view.made[0].src, '/XIAOKAI/media/clarity/escape-pc-demo.mp4')
  assert.equal(view.window.portfolioProjectPreview.take(), view.made[0])
})

test('desktop home keeps its original primer; manual, hidden, unrelated and foreign routes stay idle', () => {
  for (const hash of ['', '#top']) {
    const { window, made } = start(hash)
    assert.equal(made.length, 1)
    assert.equal(window.portfolioIntroVideo, made[0])
    assert.equal(window.portfolioProjectPreview, undefined)
  }
  for (const hash of ['#contact', '#work', '#escape-extra', '#character-rendering', '#taptap-first-light', '#dagger']) {
    assert.equal(start(hash).made.length, 0, hash)
  }
  for (const options of [{ manual: true }, { hidden: true }, { connection: { effectiveType: '3g' } },
    { connection: { saveData: true } }, { hero: 'https://other.test/foreign.mp4' }]) {
    assert.equal(start('#escape', options).made.length, 0)
  }
})

test('a fast desktop primes the selected high-quality file, including a direct Escape link', () => {
  for (const [hash, name] of [['#top', 'portfolio-hero-web'], ['#escape', 'escape-pc-demo']]) {
    const { made, window } = start(hash, { connection: { downlink: 24 } })
    assert.equal(made.length, 1)
    const path = new URL(made[0].src, site).pathname
    assert.equal(path, `/XIAOKAI/media/films/${name}.mp4`)
    assert.equal(new URL(made[0].dataset.portfolioSource, site).pathname, path)
    assert.equal(window.portfolioHeroOpening, undefined)
  }
})

test('navigation, loss of visibility, changed policy, errors and expiration release pending bytes exactly once', () => {
  for (const event of ['hashchange', 'pagehide', 'visibilitychange', 'change', 'wheel', 'error', 'timeout']) {
    const { window, document, made: [video], preferences, location, timers } = start('#escape')
    const preview = window.portfolioProjectPreview
    let target = window
    if (event === 'hashchange') location.hash = '#contact'
    if (event === 'visibilitychange') { document.hidden = true; target = document }
    if (event === 'change') { preferences.matches = true; target = preferences }
    if (event === 'error') target = video
    if (event === 'timeout') [...timers][0]()
    else target.dispatchEvent(new Event(event))
    preview.release()
    assert.equal(video.loads, 1, event)
    assert.equal(video.src, '', event)
    assert.equal(window.portfolioProjectPreview, undefined)
    assert.equal(preview.take(), null)
    assert.equal(timers.size, 0)
  }
  const { window, made: [video], timers } = start('#escape')
  const preview = window.portfolioProjectPreview
  assert.equal(preview.take(), video)
  video.dispatchEvent(new Event('play'))
  window.dispatchEvent(new Event('pagehide'))
  assert.equal(timers.size, 0)
  assert.equal(video.loads, 0)
})
