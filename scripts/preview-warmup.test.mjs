import test from 'node:test'
import assert from 'node:assert/strict'
import { prioritizePlayingVideo, registerPreviewWarmup } from '../src/previewWarmup.js'

function page({ manual = false, saveData = false, effectiveType = '4g', downlink = 10 } = {}) {
  let clock = 0, next = 0, observer
  const tasks = new Map(), videos = [], handlers = new Map()
  const doc = new EventTarget()
  const prefs = Object.assign(new EventTarget(), { matches: manual })
  const net = Object.assign(new EventTarget(), { saveData, effectiveType, downlink })
  const win = Object.assign(new EventTarget(), {
    innerHeight: 800, location: { origin: 'https://portfolio.example' }, navigator: { connection: net },
    matchMedia: () => prefs, performance: { now: () => clock },
    setTimeout(fn, delay) { const id = ++next; tasks.set(id, { at: clock + delay, fn }); return id },
    clearTimeout: id => tasks.delete(id),
    IntersectionObserver: class {
      constructor(notify) { observer = notify }
      observe() {} unobserve() {} disconnect() { observer = null }
    },
  })
  Object.assign(doc, { defaultView: win, baseURI: win.location.origin + '/', hidden: false,
    querySelectorAll: () => videos.filter(v => v.src),
    addEventListener(type, fn) { handlers.set(type, fn) },
    removeEventListener(type) { handlers.delete(type) },
  })
  return {
    doc, prefs, net,
    scroll(y) { win.scrollY = y; win.dispatchEvent(new Event('scroll')) },
    film(name, y, options = {}, callbacks = {}) {
      const frame = { y, getBoundingClientRect() { return { top: this.y, bottom: this.y + 400 } } }
      const video = { ownerDocument: doc, tagName: 'VIDEO', loop: true, muted: true, src: null, paused: true,
        readyState: 0, duration: 15, currentTime: 0, buffered: { length: 0 }, loads: 0,
        getAttribute: () => video.src, removeAttribute: () => { video.src = null }, load() { this.loads++ }, ...options }
      videos.push(video)
      const src = `/XIAOKAI/media/quick/${name}.mp4`
      let released = 0
      const registration = registerPreviewWarmup(video, frame, src, { onRelease: () => released++, ...callbacks })
      return { video, src, frame, registration, get released() { return released },
        near: (on = true) => observer?.([{ target: frame, isIntersecting: on }]) }
    },
    emit: (type, target) => handlers.get(type)?.({ type, target }),
    tick(ms = 300) {
      const end = clock + ms
      while (tasks.size) {
        const [key, task] = [...tasks].sort((a, b) => a[1].at - b[1].at)[0]
        if (task.at > end) break
        clock = task.at; tasks.delete(key); task.fn()
      }
      clock = end
    },
  }
}

test('only the nearest approaching loop uses idle bandwidth and the player keeps the warmed element', () => {
  const site = page(), first = site.film('escape-pc-demo', 920), second = site.film('vr-extension-demo', 1420)
  first.near(); second.near(); site.tick()
  assert.equal(first.video.src, first.src); assert.equal(first.video.preload, 'metadata'); assert.equal(second.video.src, null)
  first.frame.y = 200; first.near(); site.tick()
  assert.equal(first.registration.take(), first.src); assert.equal(first.video.loads, 0)
  first.video.paused = false; site.emit('play', first.video); site.tick()
  assert.equal(first.video.src, first.src); assert.equal(second.video.src, null)
  first.registration.destroy(); second.registration.destroy(); assert.equal(first.video.loads, 0)
})

test('continuous scrolling defers both speculative loads and loop autoplay until the visitor settles', () => {
  const site = page()
  const cards = [site.film('pcg-demo', 980), site.film('escape-pc-demo', 2200), site.film('vr-extension-demo', 3400)]
  for (const card of cards) card.near()
  for (let y = 65; y <= 2600; y += 65) {
    for (const card of cards) card.frame.y -= 65
    site.scroll(y); site.tick(45)
    assert.ok(cards[0].registration.autoplayWait() > 0)
    assert.equal(cards.some(card => Boolean(card.video.src)), false)
  }
  site.tick(650)
  assert.equal(cards[2].registration.autoplayWait(), 0)
  assert.equal(cards[2].registration.prepared(), true)
  assert.deepEqual(cards.map(card => card.video.src), [null, null, cards[2].src])
  for (const card of cards) card.registration.destroy()
})

test('foreground buffering cancels the speculative load and a later playable range can reopen the slot', () => {
  const site = page(), current = site.film('current', 0, { loop: false }), next = site.film('escape-pc-demo', 950)
  Object.assign(current.video, { src: '/current.mp4', paused: false, readyState: 2 })
  next.near(); site.tick(); assert.equal(next.video.src, null)
  current.video.readyState = 4; current.video.buffered = { length: 1, start: () => 0, end: () => 3 }
  site.emit('playing', current.video); site.tick(); assert.equal(next.video.src, null)
  current.video.buffered.end = () => 12; site.emit('progress', current.video); site.tick(); assert.equal(next.video.src, null)
  current.video.buffered.end = () => 15; site.emit('progress', current.video); site.tick(); assert.equal(next.video.src, next.src)
  current.video.readyState = 2; site.emit('waiting', current.video)
  assert.equal(next.video.src, null); assert.equal(next.video.loads, 1); assert.equal(next.released, 1)
  site.tick(4000); current.video.readyState = 4; site.emit('playing', current.video); site.tick(); assert.equal(next.video.src, next.src)
  next.registration.destroy()
})

test('a visible autoplay destination gets its connection before the next offscreen request', () => {
  const site = page(), target = site.film('escape-pc-demo', 350), next = site.film('vr-extension-demo', 920)
  next.near(); site.tick(); assert.equal(next.video.src, next.src)
  target.near(); site.tick(); assert.equal(next.video.src, null)
  // Manual and automatic play both cancel an unrelated prepared request
  // synchronously, before the browser sends a play or waiting event.
  target.near(false); site.tick(4000); next.near(); site.tick()
  assert.equal(next.video.src, next.src)
  prioritizePlayingVideo(target.video)
  assert.equal(next.video.src, null)
  target.registration.destroy(); next.registration.destroy()
})

test('slow and unmeasured links can warm a bounded opening but never request an offscreen full MP4', () => {
  for (const downlink of [2, null]) {
    const site = page({ downlink }), ordinary = site.film('pcg-demo', 850)
    let openings = 0
    const short = site.film('escape-pc-demo', 1100, {}, { warmOpening: () => { openings++ } })
    ordinary.near(); short.near(); site.tick()
    assert.equal(ordinary.video.src, null); assert.equal(openings, 1); assert.equal(short.video.src, null)
    ordinary.registration.destroy(); short.registration.destroy()
  }
})

test('a linked project heading reserves the warm slot for its own preview', () => {
  const site = page(), previous = site.film('pcg-demo', 850), linked = site.film('escape-pc-demo', 1230)
  site.doc.defaultView.location.hash = '#escape'
  site.doc.getElementById = id => id === 'escape' && {
    matches: () => true, getBoundingClientRect: () => ({ top: 64 }), contains: frame => frame === linked.frame,
  }
  previous.near(); linked.near(); site.tick()
  assert.equal(previous.video.src, null); assert.equal(linked.video.src, linked.src)
  previous.registration.destroy(); linked.registration.destroy()
})

test('fast scroll, manual movies, hero, phone and data-saving sessions do not prepare files', () => {
  for (const config of [{ manual: true }, { saveData: true }, { effectiveType: '3g' }]) {
    const site = page(config), next = site.film('escape-pc-demo', 950)
    assert.equal(next.registration, null)
  }
  const site = page(), hero = site.film('portfolio-hero-web', 1000), manual = site.film('stylized-breakdown-web', 950, { loop: false })
  assert.equal(hero.registration, null); assert.equal(manual.registration, null)
  const next = site.film('escape-pc-demo', 950)
  next.near(true); site.tick(40); next.near(false); site.tick(); assert.equal(next.video.src, null)
  next.near(true); site.tick(); assert.equal(next.video.src, next.src)
  site.doc.hidden = true; site.emit('visibilitychange', site.doc); assert.equal(next.video.src, null)
  next.registration.destroy()
})
