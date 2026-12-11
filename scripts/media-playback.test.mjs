import assert from 'node:assert/strict'
import test from 'node:test'
import { manageVideo } from '../src/mediaPlayback.js'

// A deterministic media element: the tests decide when bytes/frames arrive.
// Real codec support, network timings and seeking are covered by browser QA.
class Film extends EventTarget {
  constructor() {
    super()
    Object.assign(this, { src: '', paused: true, readyState: 0, networkState: 0, duration: 30, currentTime: 0, loads: 0, plays: 0, buffered: { length: 0 } })
  }
  getAttribute() { return this.src || null }
  removeAttribute() { this.src = '' }
  getBoundingClientRect() { return { top: this.visible ? 0 : 1100, bottom: this.visible ? 480 : 1580 } }
  fire(type) { this.dispatchEvent(new Event(type)) }
  play() { this.paused = false; this.plays++; this.fire('play'); return Promise.resolve() }
  pause() { if (!this.paused) { this.paused = true; this.fire('pause') } }
  load() { this.loads++; this.readyState = 0; this.currentTime = 0; this.buffered = { length: 0 } }
  decode(complete = true) {
    this.readyState = 4
    this.networkState = complete ? 1 : 2
    this.buffered = { length: 1, start: () => 0, end: () => complete ? 30 : 4 }
    this.fire('loadeddata'); this.fire('canplay'); this.fire('playing')
  }
}

function harness(t) {
  let now = 0, sequence = 0
  const timers = new Map(), players = []
  globalThis.window = {
    innerHeight: 900,
    setTimeout(callback, delay) { const id = ++sequence; timers.set(id, { time: now + delay, callback }); return id },
    clearTimeout(id) { timers.delete(id) },
  }
  globalThis.document = Object.assign(new EventTarget(), { hidden: false })
  globalThis.IntersectionObserver = class {
    constructor(callback) { this.callback = callback }
    observe(frame) { frame.observer = this }
    disconnect() {}
  }
  t.after(() => {
    for (const player of players) player.destroy()
    delete globalThis.window; delete globalThis.document; delete globalThis.IntersectionObserver
  })
  return {
    watch(automatic, src = '/example.mp4') {
      const film = new Film()
      const controller = manageVideo(film, film, src, automatic, state => { film.state = state })
      players.push(controller)
      film.show = (visible) => {
        film.visible = visible
        film.observer.callback([{ isIntersecting: visible, intersectionRatio: visible ? 1 : 0 }])
      }
      film.tap = () => controller.toggle()
      return film
    },
    advance(delay) {
      const end = now + delay
      for (;;) {
        const next = [...timers].sort((a,b) => a[1].time - b[1].time)[0]
        if (!next || next[1].time > end) break
        timers.delete(next[0]); now = next[1].time; next[1].callback()
      }
      now = end
    },
  }
}

test('scroll-through starts no download; returning to a buffered preview resumes without load()', t => {
  const env = harness(t), film = env.watch(true)
  film.show(true); env.advance(75); film.show(false); env.advance(300)
  assert.equal(film.src, '')
  film.show(true); env.advance(250); film.decode(); film.currentTime = 3.2
  assert.equal(film.state.hasFrame, true)
  film.show(false); film.fire('waiting'); env.advance(30000)
  assert.equal(film.state.status, 'paused'); assert.equal(film.state.hasFrame, true)
  film.show(true); env.advance(250)
  assert.equal(film.plays, 2); assert.equal(film.loads, 0); assert.equal(film.currentTime, 3.2)
})

test('a sustained stall on a previously fast route retries the lighter file once at the same playhead', t => {
  const env = harness(t)
  window.location = { origin: 'https://example.org' }
  window.performance = {
    now: () => 4000,
    getEntriesByType: () => [{ name: 'https://example.org/media/quick/proof.mp4',
      encodedBodySize: 300000, transferSize: 300300, duration: 600, responseEnd: 3500 }],
  }
  const film = env.watch(false, '/folio/media/stream/project.mp4')
  film.tap(); film.decode(false); film.currentTime = 6.25
  assert.equal(film.src, '/folio/media/stream/project.mp4')
  film.readyState = 2; film.fire('waiting'); env.advance(3100)
  assert.equal(film.src, '/folio/media/quick/project.mp4')
  film.readyState = 1; film.fire('loadedmetadata'); assert.equal(film.currentTime, 6.25)
  film.decode(false); film.readyState = 2; film.fire('waiting'); env.advance(3100)
  assert.equal(film.plays, 2)
})

test('manual film stays dormant until tapped, keeps priority, and restores native play/pause', t => {
  const env = harness(t), manual = env.watch(false), preview = env.watch(true)
  manual.show(true); env.advance(30000); assert.equal(manual.src, '')
  manual.tap(); manual.decode(); preview.show(true); env.advance(300)
  assert.equal(manual.paused, false); assert.equal(preview.plays, 0)
  manual.pause(); manual.fire('waiting'); env.advance(25000)
  assert.equal(manual.state.status, 'paused'); assert.equal(manual.state.slow, false)
  manual.play(); manual.fire('playing'); assert.equal(manual.state.status, 'playing')
  preview.tap(); assert.equal(manual.paused, true)
})

test('abandoned network request releases its source and restores the playhead after a fresh click', t => {
  const env = harness(t), a = env.watch(true), b = env.watch(true)
  a.show(true); env.advance(250); a.decode(false); a.currentTime = 2.25
  a.show(false); b.show(true); env.advance(250)
  assert.equal(a.src, ''); assert.equal(a.state.hasFrame, false); assert.equal(b.plays, 1)
  a.show(true); a.tap(); a.readyState = 1; a.fire('loadedmetadata')
  assert.equal(a.currentTime, 2.25)
})

test('prolonged stalls exit to a manual play button without repeated autoplay requests', t => {
  const env = harness(t), film = env.watch(true)
  film.show(true); env.advance(5000); assert.equal(film.state.slow, true)
  env.advance(30000); assert.equal(film.paused, true); assert.equal(film.state.hasFrame, false)
  film.show(false); film.show(true); env.advance(30000); assert.equal(film.plays, 1)
  film.tap(); film.decode(); assert.equal(film.state.status, 'playing')
})

test('autoplay policy rejection offers a manual retry on the same source', async t => {
  const env = harness(t), film = env.watch(true)
  const nativePlay = film.play.bind(film)
  film.play = () => Promise.reject(new DOMException('Blocked', 'NotAllowedError'))
  film.show(true); env.advance(250); await Promise.resolve()
  assert.equal(film.state.status, 'paused'); assert.equal(film.state.hasFrame, false)
  film.play = nativePlay; film.tap(); film.decode()
  assert.equal(film.state.status, 'playing'); assert.equal(film.loads, 0)
})

for (const enterFirst of [true, false]) {
  test(`reverse scroll keeps the previous decoded buffer (enter first: ${enterFirst})`, t => {
    const env = harness(t), a = env.watch(true), b = env.watch(true), c = env.watch(true)
    a.show(true); env.advance(200); a.decode(); a.show(false)
    b.show(true); env.advance(200); b.decode(); b.currentTime = 4.5; b.show(false)
    c.show(true); env.advance(200); c.decode()
    assert.equal(a.src, ''); assert.notEqual(b.src, ''); assert.notEqual(c.src, '')
    const previousLoads = b.loads
    if (enterFirst) { b.show(true); c.show(false) }
    else { c.show(false); b.show(true) }
    assert.equal(b.state.hasFrame, true)
    env.advance(200)
    assert.equal(b.plays, 2); assert.equal(b.paused, false); assert.equal(c.paused, true)
    assert.equal(b.loads, previousLoads); assert.equal(b.currentTime, 4.5)
    assert.equal(b.state.hasFrame, true)
  })
}
