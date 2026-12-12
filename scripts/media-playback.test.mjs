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
  get src() { return this.url }
  set src(value) {
    this.url = value; this.error = null; this.readyState = 0; this.currentTime = 0; this.buffered = { length: 0 }
    this.assignments ??= []
    this.assignments.push(value)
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
    innerHeight: 900, innerWidth: 1600,
    location: new URL('https://example.org/XIAOKAI/'),
    navigator: { connection: { effectiveType: '2g', downlink: 0.2 } },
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
    watch(automatic, src = '/example.mp4', prime) {
      const film = new Film()
      prime?.(film)
      const controller = manageVideo(film, film, src, automatic, state => { film.state = state })
      players.push(controller)
      film.show = (visible) => {
        film.visible = visible
        film.observer.callback([{ isIntersecting: visible, intersectionRatio: visible ? 1 : 0 }])
      }
      film.tap = () => controller.toggle()
      film.resumeNow = controller.resumeNow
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

for (const action of ['buffer fills', 'play immediately', 'pause', 'scroll away', 'seek']) {
  test(`repeated stalls on the same visible 720p file: ${action}`, t => {
    const env = harness(t)
    const film = env.watch(false, '/XIAOKAI/media/films/pcg-demo.mp4')
    film.show(true); film.tap(); film.decode(false)
    let end = 0.65
    film.buffered = { length: 1, start: () => 0, end: () => end }
    film.readyState = 2; film.currentTime = 0.6; film.fire('waiting')
    assert.equal(film.paused, false, 'one interruption is left to the browser')
    env.advance(800); film.readyState = 3; film.fire('playing')
    env.advance(1000); film.currentTime = 0.85; end = 0.91; film.readyState = 2; film.fire('waiting')
    assert.equal(film.state.status, 'buffering'); assert.equal(film.preload, 'auto')
    assert.equal(film.paused, true); assert.equal(film.state.hasFrame, true)
    film.readyState = 3; film.fire('canplay')
    assert.equal(film.state.status, 'buffering', 'an early native canplay keeps the hold visible')

    switch (action) {
      case 'buffer fills': end = 5; env.advance(500); break
      case 'play immediately': film.resumeNow(); break
      case 'pause': film.tap(); break
      case 'scroll away': film.show(false); break
      case 'seek':
        film.currentTime = 12; film.seeking = true; film.fire('seeking')
        film.seeking = false; film.fire('seeked'); break
    }
    const shouldContinue = action !== 'pause' && action !== 'scroll away'
    if (shouldContinue) { film.fire('playing'); assert.equal(film.state.status, 'playing') }
    env.advance(40000)
    assert.equal(film.plays, shouldContinue ? 2 : 1)
    assert.equal(film.paused, !shouldContinue)
    assert.deepEqual(film.assignments.filter(Boolean), ['/XIAOKAI/media/clarity/pcg-demo.mp4'])
    if (shouldContinue) assert.equal(film.currentTime, action === 'seek' ? 12 : 0.85)
  })
}

test('a fast connection measured before play gets the clear encode without a second download', t => {
  const env = harness(t)
  const path = '/XIAOKAI/media/films/pcg-demo.mp4'
  const film = env.watch(false, path); film.show(true)
  Object.assign(window.navigator.connection, { effectiveType: '4g', downlink: 20 })
  film.tap(); film.decode(false); film.currentTime = 6.25
  assert.equal(film.src, path)
  film.decode(false); film.readyState = 2; film.fire('waiting'); env.advance(3100)
  assert.equal(film.src, path)
  assert.equal(film.currentTime, 6.25)
  assert.equal(film.plays, 1)
  assert.deepEqual(film.assignments.filter(Boolean), [path])
})

test('a persistent network stall lowers one tier at the playhead and keeps the audio settings', t => {
  const env = harness(t)
  Object.assign(window.navigator.connection, { effectiveType: '4g', downlink: 20 })
  const path = '/XIAOKAI/media/films/stylized-breakdown-web.mp4'
  const film = env.watch(false, path); film.show(true); film.tap(); film.decode(false)
  film.muted = false; film.volume = 0.6
  film.currentTime = 7.5; film.readyState = 2; film.fire('waiting')
  env.advance(5000); film.currentTime = 7.8; film.fire('progress'); env.advance(5000)
  assert.equal(film.src, path)
  env.advance(1500)
  const lower = path.replace('/films/', '/previews/')
  assert.equal(film.src, lower)
  film.readyState = 1; film.fire('loadedmetadata'); assert.equal(film.currentTime, 7.8)
  film.fire('seeked'); film.decode(false); env.advance(12000)
  assert.deepEqual(film.assignments.filter(Boolean), [path, lower])
  assert.equal(film.muted, false); assert.equal(film.volume, 0.6)
  assert.equal(film.paused, false)
})

test('a clear tier already primed by HTML is adopted and can drop on failure without restarting at high quality', t => {
  const env = harness(t)
  const master = '/XIAOKAI/media/films/pcg-demo.mp4'
  const primed = master.replace('/films/', '/previews/')
  const film = env.watch(false, master, v => { v.src = primed; v.dataset = { portfolioSource: primed } })
  film.show(true); film.tap(); assert.deepEqual(film.assignments.filter(Boolean), [primed])
  film.error = { code: 2 }; film.fire('error')
  assert.equal(film.src, master.replace('/films/', '/clarity/'))
  film.readyState = 1; film.fire('loadedmetadata'); film.decode(false); film.currentTime = 2
  film.show(false); env.advance(900)
  film.show(true); film.tap(); film.readyState = 1; film.fire('loadedmetadata')
  assert.equal(film.currentTime, 2)
  assert.equal(film.src, master.replace('/films/', '/clarity/'))
})

test('clear playback keeps its file on a gesture rejection, native pause, seek and page hide', async t => {
  const env = harness(t)
  Object.assign(window.navigator.connection, { effectiveType: '4g', downlink: 20 })
  const high = '/XIAOKAI/media/films/pcg-demo.mp4'
  const film = env.watch(false, high); film.show(true)
  const play = film.play.bind(film)
  film.play = () => Promise.reject(new DOMException('tap required', 'NotAllowedError'))
  film.tap(); await new Promise(setImmediate); env.advance(20000)
  assert.equal(film.state.status, 'paused'); assert.deepEqual(film.assignments.filter(Boolean), [high])
  film.play = play; film.tap(); film.decode(false)
  film.readyState = 2; film.fire('waiting'); env.advance(6000); film.pause(); env.advance(9000)
  film.tap(); film.decode(false); film.readyState = 2
  film.seeking = true; film.currentTime = 13; film.fire('seeking'); film.fire('waiting'); env.advance(25000)
  assert.deepEqual(film.assignments.filter(Boolean), [high])
  film.seeking = false; film.fire('seeked'); film.decode(false); film.readyState = 2; film.fire('waiting')
  document.hidden = true; document.dispatchEvent(new Event('visibilitychange')); env.advance(9000)
  assert.deepEqual(film.assignments.filter(Boolean), [high]); assert.equal(film.paused, true)
})

test('a stale play rejection from the original tier cannot lower the succeeding rendition', async t => {
  const env = harness(t)
  Object.assign(window.navigator.connection, { effectiveType: '4g', downlink: 20 })
  const high = '/XIAOKAI/media/films/pcg-demo.mp4', next = high.replace('/films/', '/previews/')
  const film = env.watch(false, high); film.show(true)
  const first = Promise.withResolvers(), play = film.play.bind(film)
  film.play = () => { play(); film.play = play; return first.promise }
  film.tap(); env.advance(4500)
  assert.equal(film.src, next)
  film.decode(false); first.reject(new DOMException('old request failed', 'NetworkError'))
  await new Promise(setImmediate); env.advance(10000)
  assert.deepEqual(film.assignments.filter(Boolean), [high, next]); assert.equal(film.state.status, 'playing')
})

test('the hero skips the title on first play and keeps the same shot across clear renditions', t => {
  const env = harness(t)
  const master = '/XIAOKAI/media/films/portfolio-hero-web.mp4'
  const primed = master.replace('/films/', '/previews/')
  const film = env.watch(false, master, v => { v.src = primed; v.dataset = { portfolioSource: primed }; v.duration = 115 })
  film.show(true); film.tap(); film.readyState = 1; film.fire('loadedmetadata')
  assert.ok(Math.abs(film.currentTime - 83 / 24) < 0.001)
  film.fire('seeking'); film.fire('seeked'); film.decode(false)
  film.currentTime = 10; film.error = { code: 2 }; film.fire('error')
  assert.equal(film.src, master.replace('/films/', '/clarity/'))
  film.readyState = 1; film.fire('loadedmetadata')
  assert.equal(film.currentTime, 10)
  film.fire('seeking'); film.fire('seeked'); film.decode(false)
  film.currentTime = 12; film.pause(); film.tap(); film.fire('loadedmetadata')
  assert.equal(film.currentTime, 12)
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

test('at the 720p floor an automatic preview survives a slow transfer and resumes without another download or click', t => {
  const env = harness(t), high = '/XIAOKAI/media/films/pcg-demo.mp4'
  const film = env.watch(true, high)
  film.show(true); env.advance(5000); assert.equal(film.state.slow, true)
  film.networkState = 2
  for (let i = 1; i <= 8; i++) {
    film.buffered = { length: 1, start: () => 0, end: () => i * 0.2 }
    film.fire('progress'); env.advance(5000)
  }
  assert.equal(film.paused, false); assert.equal(film.state.hasFrame, false)
  assert.deepEqual(film.assignments.filter(Boolean), [high.replace('/films/', '/clarity/')])
  film.decode(false); assert.equal(film.state.status, 'playing'); assert.equal(film.plays, 1)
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

const shaderFilm = '/XIAOKAI/media/films/stylized-breakdown-web.mp4'

function fastConnection() {
  Object.assign(window.navigator.connection, { effectiveType: '4g', downlink: 20 })
}

for (const variant of ['previews', 'quick', 'stream', 'mobile', 'start', 'blob']) {
  test(`an AR element primed with ${variant} is released before display and resumes at the 720p floor`, t => {
    const env = harness(t)
    const master = '/XIAOKAI/media/films/unity-ar-pet.mp4'
    const path = variant === 'blob' ? 'blob:old-ar' : master.replace('/films/', `/${variant}/`) + '?revision=old#t=4'
    const film = env.watch(false, master, video => {
      video.src = path
      video.currentTime = 4.2
      video.dataset = { portfolioSource: path }
      // URL matching must work even if metadata has not arrived.
    })
    assert.equal(film.src, '')
    assert.equal(film.loads, 1)
    film.show(true); env.advance(10000)
    assert.equal(film.plays, 0)
    film.tap()
    assert.deepEqual(film.assignments.filter(Boolean), [path, master.replace('/films/', '/clarity/')])
    film.readyState = 1; film.fire('loadedmetadata')
    assert.equal(film.currentTime, 4.2)
    film.fire('seeked'); film.decode(false)
    assert.equal(film.state.status, 'playing')
    assert.equal(film.loads, 1)
  })
}

test('a decoded undersized track is rejected even if its older URL resembles a clear rendition', t => {
  const env = harness(t)
  const film = env.watch(false, shaderFilm, video => {
    video.src = shaderFilm.replace('/films/', '/previews/')
    video.videoWidth = 960; video.videoHeight = 540
  })
  assert.equal(film.src, '')
  film.show(true); film.tap()
  assert.equal(film.src, shaderFilm.replace('/films/', '/clarity/'))
  assert.equal(film.loads, 1)
})

test('an already decoded 720x1280 AR buffer is reused on a manual device, including its playhead', t => {
  const env = harness(t)
  const master = '/XIAOKAI/media/films/unity-ar-pet.mp4'
  const film = env.watch(false, master, video => {
    video.src = master; video.videoWidth = 720; video.videoHeight = 1280
    video.readyState = 4; video.currentTime = 6.3
  })
  film.show(true); film.tap()
  assert.deepEqual(film.assignments.filter(Boolean), [master])
  assert.equal(film.currentTime, 6.3)
  assert.equal(film.loads, 0)
})

test('the legacy hero opening returns to the same shot when its low-resolution decoder is replaced', t => {
  const env = harness(t)
  const master = '/XIAOKAI/media/films/portfolio-hero-web.mp4'
  const quick = master.replace('/films/', '/quick/')
  const film = env.watch(false, master, video => {
    video.src = 'blob:legacy-opening'; video.dataset = { portfolioSource: quick }
    video.duration = 115; video.currentTime = 4.25
  })
  film.show(true); film.tap(); film.readyState = 1; film.fire('loadedmetadata')
  assert.equal(film.src, master.replace('/films/', '/clarity/'))
  assert.ok(Math.abs(film.currentTime - (4.25 + 83 / 24)) < 0.001)
})

test('initial ranges that still grow do not trigger a downgrade, then an idle link falls back once', t => {
  const env = harness(t); fastConnection()
  const film = env.watch(false, shaderFilm); film.show(true); film.tap()
  let end = 0
  film.readyState = 1; film.fire('loadedmetadata')
  film.buffered = { length: 1, start: () => 0, end: () => end }
  for (let i = 0; i < 6; i++) {
    env.advance(3000); end += 0.4; film.fire('progress')
    assert.equal(film.src, shaderFilm)
  }
  env.advance(3500); film.fire('progress'); env.advance(999)
  assert.equal(film.src, shaderFilm)
  env.advance(1)
  assert.equal(film.src, shaderFilm.replace('/films/', '/previews/'))
  film.decode(false); env.advance(15000)
  assert.equal(film.plays, 2)
})

function shortWait(film, head) {
  film.currentTime = head
  film.readyState = 2
  film.buffered = { length: 1, start: () => 0, end: () => head + 0.04 }
  film.fire('waiting')
}

function recoverBriefly(film, env) {
  env.advance(900)
  film.fire('progress')
  env.advance(900)
  film.readyState = 3
  film.fire('canplay'); film.fire('playing')
  env.advance(200)
}

test('trickling data and short recoveries lower an unaffordable tier at the same shot', t => {
  const env = harness(t); fastConnection()
  const film = env.watch(false, shaderFilm); film.show(true); film.tap(); film.decode(false)
  film.volume = 0.58; film.muted = false
  shortWait(film, 4); recoverBriefly(film, env)
  shortWait(film, 4.2); recoverBriefly(film, env)
  assert.equal(film.src, shaderFilm)
  shortWait(film, 4.4)
  const middle = shaderFilm.replace('/films/', '/previews/')
  assert.deepEqual(film.assignments.filter(Boolean), [shaderFilm, middle])
  film.readyState = 1; film.fire('loadedmetadata'); film.fire('seeked'); film.decode(false)
  assert.equal(film.currentTime, 4.4); assert.equal(film.muted, false); assert.equal(film.volume, 0.58)
  shortWait(film, 4.6); recoverBriefly(film, env)
  assert.equal(film.src, middle, 'the new source starts with a fresh history')
  shortWait(film, 4.8); recoverBriefly(film, env); shortWait(film, 5.0)
  assert.equal(film.src, shaderFilm.replace('/films/', '/clarity/'))
})

for (const change of ['pause', 'hidden', 'seek', 'loop wrap', 'slow motion', 'old waits', 'frozen frame']) {
  test(`ordinary playback does not inherit a reason to lower quality: ${change}`, t => {
    const env = harness(t); fastConnection()
    const film = env.watch(false, shaderFilm); film.show(true); film.tap(); film.decode(false)
    if (change === 'slow motion') film.playbackRate = 0.25
    const step = change === 'slow motion' ? 0.45 : 0.2
    shortWait(film, 19); recoverBriefly(film, env)
    shortWait(film, 19 + step); recoverBriefly(film, env)
    if (change === 'pause') { film.tap(); film.tap(); film.decode(false) }
    if (change === 'hidden') {
      document.hidden = true; document.dispatchEvent(new Event('visibilitychange'))
      document.hidden = false; document.dispatchEvent(new Event('visibilitychange')); film.tap(); film.decode(false)
    }
    if (change === 'seek') { film.fire('seeking'); film.fire('seeked'); film.decode(false) }
    if (change === 'loop wrap') film.loop = true
    if (change === 'old waits') env.advance(13000)
    const head = change === 'loop wrap' ? 0.2 : change === 'frozen frame' ? 19 + step : 19 + 2 * step
    shortWait(film, head)
    assert.deepEqual(film.assignments.filter(Boolean), [shaderFilm])
  })
}

test('source errors can step down to 720p with original audio and stop there until a visitor retries', async t => {
  const env = harness(t); fastConnection()
  const film = env.watch(false, shaderFilm); film.show(true)
  film.muted = false; film.volume = 0.68
  film.tap(); film.decode(false); film.currentTime = 13.4
  film.paused = true; film.error = { code: 3 }; film.fire('error')
  const middle = shaderFilm.replace('/films/', '/previews/')
  const floor = shaderFilm.replace('/films/', '/clarity/')
  assert.equal(film.src, middle)
  film.readyState = 1; film.fire('loadedmetadata'); film.fire('seeked'); film.decode(false)
  assert.equal(film.currentTime, 13.4); assert.equal(film.muted, false); assert.equal(film.volume, 0.68)
  const play = film.play.bind(film)
  film.pause()
  film.play = () => { film.play = play; return Promise.reject(new DOMException('Codec', 'NotSupportedError')) }
  film.tap(); await new Promise(setImmediate)
  assert.equal(film.src, floor)
  film.readyState = 1; film.fire('loadedmetadata'); film.fire('seeked'); film.decode(false)
  assert.equal(film.currentTime, 13.4)
  film.error = { code: 2 }; film.fire('error'); env.advance(30000)
  assert.equal(film.state.status, 'error')
  assert.deepEqual(film.assignments.filter(Boolean), [shaderFilm, middle, floor])
  film.tap(); assert.equal(film.src, floor); assert.equal(film.loads, 1)
})

test('a manual Escape film resumes at the current timestamp after another project takes the network', t => {
  const env = harness(t)
  const path = '/XIAOKAI/media/quick/escape-pc-demo.mp4'
  const clear = path.replace('/quick/', '/clarity/')
  const escape = env.watch(false, path), pcg = env.watch(false, '/XIAOKAI/media/films/pcg-demo.mp4')
  escape.show(true); env.advance(30000)
  assert.equal(escape.src, '')
  escape.tap(); escape.decode(false); escape.currentTime = 6.25
  assert.equal(escape.src, clear)
  escape.show(false); pcg.show(true); pcg.tap()
  assert.equal(escape.src, '')
  pcg.show(false); escape.show(true); escape.tap()
  escape.readyState = 1; escape.fire('loadedmetadata'); escape.fire('seeked'); escape.decode(false)
  assert.equal(escape.currentTime, 6.25); assert.equal(escape.src, clear)
  escape.currentTime = 23; escape.fire('seeking'); escape.fire('seeked')
  assert.equal(escape.currentTime, 23); assert.equal(escape.src, clear)
  assert.equal(globalThis.fetch.mock.callCount(), 0)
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
