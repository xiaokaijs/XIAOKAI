import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import test from 'node:test'

const app = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
const boot = new Script(html.match(/<script>([\s\S]*?portfolioProjectPreview[\s\S]*?)<\/script>/)[1])
const site = 'https://example.test/XIAOKAI/'

function start(hash, settings = {}) {
  const window = new EventTarget()
  const document = Object.assign(new EventTarget(), { baseURI: site, hidden: !!settings.hidden,
    head: { dataset: { heroVideo: settings.hero || '/XIAOKAI/media/quick/portfolio-hero-web.mp4?v=artwork-first' } } })
  const preferences = Object.assign(new EventTarget(), { matches: !!settings.manual })
  const connection = Object.assign(new EventTarget(), { effectiveType: '4g', ...settings.connection })
  const made = [], timers = new Set()
  const location = new URL(hash, site)
  document.createElement = tag => {
    assert.equal(tag, 'video')
    const video = Object.assign(new EventTarget(), { src: '', loads: 0,
      removeAttribute(name) { this[name] = '' }, load() { this.loads++ },
      getBoundingClientRect: () => ({ top: 1300, bottom: 1500 }) })
    made.push(video)
    return video
  }
  boot.runInNewContext({ window, document, location, navigator: { connection }, URL, AbortController,
    matchMedia: () => preferences, innerHeight: 900, requestAnimationFrame: fn => fn(),
    setTimeout(fn) { timers.add(fn); return fn }, clearTimeout(fn) { timers.delete(fn) } })
  return { window, document, made, location, preferences, connection, timers }
}

test('parse-time destinations match the actual card anchors and quick media files', () => {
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
    assert.equal(made[0].src, '/XIAOKAI/media/quick/' + source)
    assert.equal(window.portfolioProjectPreview.hash, '#' + slug)
    assert.equal(window.portfolioProjectPreview.take(), made[0])
    assert.equal(window.portfolioProjectPreview.take(), null)
    assert.equal(window.portfolioIntroVideo, undefined)
    assert.equal(readFileSync(new URL('../public/media/quick/' + source, import.meta.url)).byteLength > 0, true)
  }
  const mapping = html.match(/const files = \{([^}]+)\}/)[1]
  assert.deepEqual(new Set([...mapping.matchAll(/'(#[\w-]+)':/g)].map(match => match[1])), expected)
  assert.match(app, /anchor=\{project\.slug\}/)
  assert.match(app, /anchor="profile"/)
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
