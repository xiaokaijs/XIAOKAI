import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { manageVideo } from '../src/mediaPlayback.js'
import { probeVideoRoute } from '../src/videoSources.js'

// A deterministic media element: the tests decide when bytes/frames arrive.
// Real codec support, network timings and seeking are covered by browser QA.
class Film extends EventTarget {
  constructor() {
    super()
    Object.assign(this, { src: '', paused: true, readyState: 0, networkState: 0, duration: 30, currentTime: 0, loads: 0, plays: 0, buffered: { length: 0 } })
  }
  get src() { return this.url }
  set src(value) {
    this.url = value; this.error = null; this.readyState = 0; this.currentTime = 0; this.buffered = { length: 0 }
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

let pageClock = 0

function harness(t) {
  let now = 0, sequence = 0
  pageClock += 1000000
  const start = pageClock
  t.mock.method(performance, 'now', () => start + now)
  t.mock.method(globalThis, 'fetch', async () => new Response('* text=auto'))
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

test('even after a fast transfer the next preview uses a single lightweight file through a stall', t => {
  const env = harness(t)
  window.location = { origin: 'https://example.org' }
  window.performance = {
    now: () => 4000,
    getEntriesByType: () => [{ name: 'https://example.org/media/quick/proof.mp4',
      encodedBodySize: 300000, transferSize: 300300, duration: 600, responseEnd: 3500 }],
  }
  const film = env.watch(false, '/folio/media/stream/project.mp4')
  film.tap(); film.decode(false); film.currentTime = 6.25
  assert.equal(film.src, '/folio/media/quick/project.mp4')
  film.decode(false); film.readyState = 2; film.fire('waiting'); env.advance(3100)
  assert.equal(film.src, '/folio/media/quick/project.mp4')
  assert.equal(film.currentTime, 6.25)
  assert.equal(film.plays, 1)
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

test('a primed offscreen element yields in-flight bytes on the next play, even before its first autoplay', t => {
  const env = harness(t), primed = env.watch(true), next = env.watch(false)
  primed.src = '/primed.mp4'
  primed.decode(false)
  primed.show(false)
  env.advance(80)
  next.show(true); next.tap()
  assert.equal(primed.src, '')
  assert.equal(primed.loads, 1)
  assert.equal(next.plays, 1)
})

test('returning before another player asks for bandwidth keeps the current range', t => {
  const env = harness(t), film = env.watch(true)
  film.show(true); env.advance(250); film.decode(false); film.currentTime = 2
  film.show(false); env.advance(200); film.show(true); env.advance(1000)
  assert.equal(film.loads, 0)
  assert.equal(film.currentTime, 2)
  assert.equal(film.paused, false)
})

test('prolonged stalls exit to a manual play button without repeated autoplay requests', t => {
  const env = harness(t), film = env.watch(true)
  film.show(true); env.advance(5000); assert.equal(film.state.slow, true)
  env.advance(30000); assert.equal(film.paused, true); assert.equal(film.state.hasFrame, false)
  film.show(false); film.show(true); env.advance(30000); assert.equal(film.plays, 1)
  film.tap(); film.decode(); assert.equal(film.state.status, 'playing')
})

test('a visitor-selected film can resume after a long network stall without a second click', t => {
  const env = harness(t), film = env.watch(false)
  film.show(true); film.tap(); film.decode(false)
  film.currentTime = 14.1; film.readyState = 2; film.fire('waiting')
  for (let i = 0; i < 6; i++) {
    env.advance(5000)
    film.fire('progress')
  }
  assert.equal(film.paused, false)
  assert.equal(film.state.slow, true)
  film.decode(false)
  assert.equal(film.state.status, 'playing')
  assert.equal(film.plays, 1)
  assert.equal(film.currentTime, 14.1)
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

const tapSrc = '/XIAOKAI/media/quick/stylized-breakdown-web.mp4'

function segmentFilm(t) {
  const env = harness(t), requests = [], revoked = []
  window.location = new URL('https://xiaokaijs.github.io/XIAOKAI/')
  window.MediaSource = class extends EventTarget { static isTypeSupported() { return true } }
  window.URL = { createObjectURL: () => 'blob:opening', revokeObjectURL: url => revoked.push(url) }
  window.fetch = (url, options) => {
    requests.push({ url, options })
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
  }
  const film = env.watch(false, tapSrc)
  film.show(true)
  assert.equal(globalThis.fetch.mock.callCount(), 0)
  assert.equal(requests.length, 0)
  film.muted = false
  film.volume = 0.68
  film.tap()
  assert.equal(film.src, 'blob:opening')
  assert.equal(film.plays, 1)
  assert.equal(requests.length, 2)
  assert.match(requests[0].url.pathname, /\/media\/start\//)
  assert.match(requests[1].url.pathname, /\/media\/start\/stylized-breakdown-web\/1\.m4s$/)
  assert.equal(requests[0].url.search, requests[1].url.search)
  assert.equal(requests[1].options.headers?.Range, undefined)
  return { env, film, requests, revoked }
}

test('Escape on a manual device waits for the tap and resumes the same timestamp after a visit to PCG', async t => {
  const env = harness(t)
  const opening = readFileSync(new URL('../public/media/start/escape-pc-demo.mp4', import.meta.url))
  const requests = []
  window.location = new URL('https://xiaokaijs.github.io/XIAOKAI/')
  window.AbortSignal = AbortSignal
  window.MediaSource = class extends EventTarget { static isTypeSupported() { return true } }
  let attachments = 0
  window.URL = { createObjectURL: () => `blob:escape-${++attachments}`, revokeObjectURL() {} }
  window.fetch = (url, { signal }) => {
    requests.push(url.pathname)
    if (url.pathname.endsWith('.mp4')) return Promise.resolve(new Response(opening))
    return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }))
  }
  const escapeSrc = '/XIAOKAI/media/quick/escape-pc-demo.mp4'
  const escape = env.watch(false, escapeSrc)
  const pcg = env.watch(false, '/XIAOKAI/media/quick/pcg-demo.mp4')
  escape.show(true); env.advance(30000)
  assert.equal(escape.src, ''); assert.deepEqual(requests, [])
  escape.tap(); await new Promise(setImmediate)
  assert.equal(escape.src, 'blob:escape-1')
  escape.decode(false); escape.currentTime = 6.25
  escape.show(false); pcg.show(true); pcg.tap()
  assert.equal(escape.src, '')

  pcg.show(false); escape.show(true); escape.tap()
  escape.readyState = 1
  escape.buffered = { length: 1, start: () => 0, end: () => 2 }
  escape.fire('loadedmetadata')
  assert.equal(escape.currentTime, 6.25)
  escape.fire('seeking')
  assert.equal(escape.src, 'blob:escape-2')
  assert.equal(requests.filter(path => path.endsWith('/escape-pc-demo.mp4')).length, 1)

  escape.buffered.end = () => 8; escape.fire('seeked'); escape.fire('playing')
  assert.equal(escape.state.status, 'playing')
  escape.currentTime = 23; escape.fire('seeking')
  assert.equal(escape.src, escapeSrc)
  escape.fire('loadedmetadata')
  assert.equal(escape.currentTime, 23)
})

for (const paused of [false, true]) {
  test(`seeking beyond the opening switches to native playback at the destination (paused: ${paused})`, t => {
    const { film, requests, revoked } = segmentFilm(t)
    film.decode(false)
    if (paused) film.pause()
    film.currentTime = 22
    film.fire('seeking')
    assert.equal(film.src, tapSrc)
    film.readyState = 1; film.fire('loadedmetadata')
    assert.equal(film.currentTime, 22)
    assert.equal(film.paused, paused)
    assert.equal(film.plays, paused ? 1 : 2)
    assert.equal(film.volume, 0.68); assert.equal(film.muted, false)
    assert.ok(requests.every(({ options }) => options.signal.aborted))
    assert.deepEqual(revoked, ['blob:opening'])
  })
}

test('a decoder error that pauses the element recovers natively at the playhead through a long rebuffer', t => {
  const { env, film } = segmentFilm(t)
  film.decode(false); film.currentTime = 23.4
  film.paused = true; film.error = { code: 3 }; film.fire('error')
  assert.equal(film.src, tapSrc)
  film.readyState = 1; film.fire('loadedmetadata'); film.fire('seeked'); film.fire('waiting')
  env.advance(30000)
  assert.equal(film.paused, false)
  assert.equal(film.currentTime, 23.4)
  assert.equal(film.volume, 0.68); assert.equal(film.muted, false)
  film.decode(false)
  assert.equal(film.state.status, 'playing')
  assert.equal(film.plays, 2)
})

test('leaving an in-flight opening releases both requests even when the blob video reports an idle network', async t => {
  const { env, film, requests, revoked } = segmentFilm(t)
  film.decode(true); film.currentTime = 4.25
  film.show(false); env.advance(851)
  await Promise.resolve()
  assert.equal(film.src, ''); assert.equal(film.plays, 1)
  assert.ok(requests.every(({ options }) => options.signal.aborted))
  assert.deepEqual(revoked, ['blob:opening'])
  film.show(true); film.tap()
  assert.equal(film.src, tapSrc)
  film.readyState = 1; film.fire('loadedmetadata'); assert.equal(film.currentTime, 4.25)
})

async function deployedFilm(t) {
  const env = harness(t)
  window.location = new URL('https://xiaokaijs.github.io/XIAOKAI/#character-rendering')
  const film = env.watch(false, tapSrc)
  film.show(true)
  await probeVideoRoute(tapSrc)
  return { env, film }
}

test('a release film waits for the tap; a real media error retries on-site once at the playhead with sound', async t => {
  const { env, film } = await deployedFilm(t)
  env.advance(10000); assert.equal(film.src, '')
  film.muted = false; film.volume = 0.68; film.tap()
  assert.match(film.src, /^https:\/\/raw\.githubusercontent\.com\//)
  assert.equal(film.crossOrigin, 'anonymous')
  film.decode(false); film.currentTime = 13.4
  film.error = { code: 3 }; film.fire('error')
  assert.equal(film.src, tapSrc); assert.equal(film.plays, 2)
  film.readyState = 1; film.fire('loadedmetadata'); assert.equal(film.currentTime, 13.4)
  assert.equal(film.muted, false); assert.equal(film.volume, 0.68)
  film.fire('seeked'); film.decode(false)
  film.error = { code: 2 }; film.fire('error'); env.advance(30000)
  assert.equal(film.state.status, 'error'); assert.equal(film.plays, 2)
  film.tap(); assert.equal(film.src, tapSrc)
})

test('first-frame watchdog waits for ranges that grow, even on a slow transfer, then recovers once on idle', async t => {
  const { env, film } = await deployedFilm(t)
  film.tap()
  const alternate = film.src
  let end = 0
  film.readyState = 1; film.fire('loadedmetadata')
  film.buffered = { length: 1, start: () => 0, end: () => end }
  for (let i = 0; i < 8; i++) {
    env.advance(3000); end += 0.2; film.fire('progress'); assert.equal(film.src, alternate)
  }
  env.advance(1500); film.fire('progress'); env.advance(1999); assert.equal(film.src, alternate)
  env.advance(1); assert.equal(film.src, tapSrc); assert.equal(film.plays, 2)
  film.decode(false); env.advance(30000); assert.equal(film.plays, 2)
})

test('a raw connection with no response switches once after 3.5 seconds', async t => {
  const { env, film } = await deployedFilm(t)
  film.tap(); const alternate = film.src
  env.advance(3499); assert.equal(film.src, alternate)
  env.advance(1); assert.equal(film.src, tapSrc); assert.equal(film.plays, 2)
  film.readyState = 2; film.fire('waiting'); env.advance(7000); assert.equal(film.plays, 2)
})

test('a loop that retries on-site retains automatic priority and yields to the next visible loop', async t => {
  const env = harness(t)
  window.location = new URL('https://xiaokaijs.github.io/XIAOKAI/')
  const src = '/XIAOKAI/media/quick/pcg-demo.mp4'
  const loop = env.watch(true, src), next = env.watch(true)
  loop.muted = true; loop.show(true); await probeVideoRoute(src); env.advance(200)
  assert.match(loop.src, /^https:\/\/raw\.githubusercontent\.com\//)
  env.advance(3500); assert.equal(loop.src, src); assert.equal(loop.muted, true)
  loop.decode(); next.show(true); env.advance(200)
  assert.equal(next.paused, false); assert.equal(loop.paused, true)
})

for (const failure of ['network error', 'no incoming data']) {
  test(`a ${failure} bypasses the host for subsequent films on this page, then expires`, async t => {
    const { env, film } = await deployedFilm(t)
    film.tap()
    if (failure === 'network error') { film.error = { code: 2 }; film.fire('error') }
    else env.advance(3500)
    assert.equal(film.src, tapSrc)
    const secondSrc = '/XIAOKAI/media/quick/taptap-first-light.mp4'
    const second = env.watch(false, secondSrc); second.show(true); second.tap()
    assert.equal(second.src, secondSrc); second.decode()
    env.advance(120001)
    const third = env.watch(false, '/XIAOKAI/media/quick/mmd03-middle-loop.mp4')
    third.show(true); third.tap(); assert.match(third.src, /^https:\/\/raw\.githubusercontent\.com\//)
  })
}

test('a browser gesture refusal and a file-specific decoder failure do not mark the host offline', async t => {
  const { env, film } = await deployedFilm(t)
  film.play = () => Promise.reject(new DOMException('Blocked', 'NotAllowedError'))
  film.tap(); await Promise.resolve()
  const second = env.watch(false, '/XIAOKAI/media/quick/taptap-first-light.mp4')
  second.show(true); second.tap(); assert.match(second.src, /^https:\/\/raw\.githubusercontent\.com\//)
  second.error = { code: 3 }; second.fire('error'); second.decode()
  const third = env.watch(false, '/XIAOKAI/media/quick/pcg-demo.mp4')
  third.show(true); third.tap(); assert.match(third.src, /^https:\/\/raw\.githubusercontent\.com\//)
})

for (const report of ['media error 4', 'NotSupportedError']) {
  for (const worksOnSite of [true, false]) {
    test(`after ${report}, subsequent films bypass raw only if the same encode plays on-site (plays: ${worksOnSite})`, async t => {
      const { env, film } = await deployedFilm(t)
      if (report === 'media error 4') {
        film.tap(); film.error = { code: 4 }; film.fire('error')
      } else {
        const play = film.play.bind(film)
        film.play = () => { film.play = play; return Promise.reject(new DOMException('Source not supported', 'NotSupportedError')) }
        film.tap(); await Promise.resolve()
      }
      assert.equal(film.src, tapSrc)
      if (worksOnSite) film.decode()
      else { film.error = { code: 4 }; film.fire('error') }
      const nextSource = '/XIAOKAI/media/quick/taptap-first-light.mp4'
      const next = env.watch(false, nextSource)
      next.show(true); next.tap()
      if (worksOnSite) assert.equal(next.src, nextSource)
      else assert.match(next.src, /^https:\/\/raw\.githubusercontent\.com\//)
    })
  }
}

test('a native pause already visible on the element cancels a due watchdog before its pause event arrives', async t => {
  const { env, film } = await deployedFilm(t)
  film.tap(); const alternate = film.src
  env.advance(3400); film.paused = true; env.advance(100); film.fire('pause')
  assert.equal(film.src, alternate); assert.equal(film.plays, 1)
})

for (const action of ['pause', 'scroll away', 'hide page']) {
  test(`pending route switch is cancelled on ${action}`, async t => {
    const { env, film } = await deployedFilm(t)
    film.tap(); env.advance(1600)
    if (action === 'pause') film.pause()
    if (action === 'scroll away') film.show(false)
    if (action === 'hide page') { document.hidden = true; document.dispatchEvent(new Event('visibilitychange')) }
    env.advance(10000); assert.notEqual(film.src, tapSrc); assert.equal(film.plays, 1); assert.equal(film.paused, true)
  })
}

test('an asynchronous decode rejection retries, whereas a permission rejection keeps the original route', async t => {
  const { env, film } = await deployedFilm(t)
  const play = film.play.bind(film)
  film.play = () => Promise.reject(new DOMException('Blocked', 'NotAllowedError'))
  film.tap(); await Promise.resolve(); env.advance(10000)
  assert.equal(film.state.status, 'paused'); assert.notEqual(film.src, tapSrc)
  film.play = () => { film.play = play; return Promise.reject(new DOMException('Format', 'NotSupportedError')) }
  film.tap(); await Promise.resolve(); assert.equal(film.src, tapSrc); assert.equal(film.plays, 1)
  film.decode(); assert.equal(film.state.status, 'playing')
})

test('a native seek does not trigger a route switch even across a long wait', async t => {
  const { env, film } = await deployedFilm(t)
  film.tap(); film.decode(); const alternate = film.src
  film.readyState = 2; film.fire('waiting'); env.advance(4500)
  film.seeking = true; film.fire('seeking'); film.fire('waiting'); env.advance(25000)
  assert.equal(film.src, alternate); assert.equal(film.plays, 1)
})

test('a sustained mid-film outage resumes once at the same timestamp, only after six seconds without progress', async t => {
  const { env, film } = await deployedFilm(t)
  film.tap(); film.decode(false)
  const alternate = film.src
  film.currentTime = 8; film.readyState = 2
  let buffered = 8.1
  film.buffered = { length: 1, start: () => 0, end: () => buffered }
  film.fire('waiting'); env.advance(3200)
  buffered = 8.8; film.fire('progress'); env.advance(3200)
  assert.equal(film.src, alternate)
  film.readyState = 4; film.fire('playing'); env.advance(7000)
  assert.equal(film.src, alternate)
  film.currentTime = 9.4; film.readyState = 2; film.fire('waiting')
  env.advance(5000); film.currentTime = 9.7; env.advance(1000)
  assert.equal(film.src, alternate)
  env.advance(5999); assert.equal(film.src, alternate)
  env.advance(1); assert.equal(film.src, tapSrc); assert.equal(film.plays, 2)
  film.readyState = 1; film.fire('loadedmetadata'); assert.equal(film.currentTime, 9.7)
  film.fire('seeked'); film.decode(false); film.readyState = 2; film.fire('waiting'); env.advance(6500)
  assert.equal(film.src, tapSrc); assert.equal(film.plays, 2)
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
