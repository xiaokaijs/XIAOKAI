const assert = require('node:assert/strict')
const test = require('node:test')

const base = process.env.PORTFOLIO_TEST_URL
const heroMedia = /\/media\/[^/]+\/portfolio-hero-web(?:\.|\/)/

// Hold the chunk that renders the hero controls. Discovery by route content
// also works when the production build gives the UI chunk a different name.
async function holdInterface(page) {
  let release, held = false
  const gate = new Promise(resolve => { release = resolve })
  await page.route(/\/assets\/[^/?]+\.js(?:\?|$)/, async route => {
    const response = await route.fetch()
    if ((await response.text()).includes('hero-video-toggle')) {
      held = true
      await gate
    }
    if (!page.isClosed()) await route.fulfill({ response })
  })
  return { release, get held() { return held } }
}

function recordMovieRequests(page) {
  const requests = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (request.resourceType() === 'media' || /\.(?:mp4|m4s|webm|m3u8|mpd)$/i.test(url.pathname)) requests.push(url.href)
  })
  return requests
}

// Wait for two genuinely distinct frames submitted while the video is on
// screen. readyState, buffered and even 'playing' alone do not imply a draw.
function watchEarlyVideo() {
  const h = window.heroTest = { video: null, draws: 0, last: null, source: null, firstSize: null, invalidFrame: null, events: [] }
  const observer = new MutationObserver(find)
  observer.observe(document, { childList: true, subtree: true })
  function find() {
    const v = document.querySelector('video')
    if (!v || !v.isConnected || document.querySelector('.site-shell')) return
    observer.disconnect()
    h.video = v
    for (const type of ['loadstart', 'emptied', 'waiting', 'pause', 'seeking', 'error']) {
      v.addEventListener(type, () => h.events.push({ type, time: v.currentTime }))
    }
    v.requestVideoFrameCallback(function frame(now, meta) {
      v.requestVideoFrameCallback(frame)
      const r = v.getBoundingClientRect()
      const screenArea = Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) *
        Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0))
      if (screenArea < innerWidth * innerHeight / 4 ||
          !v.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
          Number(getComputedStyle(v).opacity) < .15) return
      const size = { width: v.videoWidth, height: v.videoHeight, frameWidth: meta.width, frameHeight: meta.height }
      h.firstSize ??= size
      if (!h.invalidFrame && (Math.min(size.width, size.frameWidth) < 1280 || Math.min(size.height, size.frameHeight) < 720 ||
          v.currentSrc.startsWith('blob:'))) h.invalidFrame = { ...size, at: meta.mediaTime, source: v.currentSrc }
      if (v.paused || v.seeking || meta.mediaTime <= .001 || meta.mediaTime === h.last) return
      h.draws++
      h.last = meta.mediaTime
      h.source ??= v.currentSrc
    })
  }
  find()
}

test('the homepage can present video before the interactive page arrives', {
  skip: !base && 'set PORTFOLIO_TEST_URL to the built portfolio preview',
}, async t => {
  const { chromium } = require(process.env.PW_CORE || 'playwright-core')
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'msedge' })
  t.after(() => browser.close())

  await t.test('visible early frames continue in the same video after React mounts', async t => {
    const page = await browser.newPage({ viewport: { width: 1365, height: 875 } })
    const gate = await holdInterface(page)
    t.after(async () => { gate.release(); await page.close() })
    const requests = recordMovieRequests(page)
    await page.addInitScript(watchEarlyVideo)
    await page.goto(base, { waitUntil: 'commit' })
    await page.waitForFunction(() => window.heroTest.draws >= 2, null, { timeout: 15000 })
    assert.ok(gate.held, 'the UI must still be waiting when the early video plays')
    assert.equal(await page.locator('.site-shell').count(), 0)

    // Check actual screen pixels in a text-free corner so an invisible decoder
    // advancing behind an opaque cover cannot pass the frame callback check.
    const clip = { x: 900, y: 240, width: 270, height: 230 }
    const image = await page.screenshot({ clip })
    const start = await page.evaluate(() => window.heroTest.video.currentTime)
    await page.waitForFunction(time => window.heroTest.last > time + .5, start)
    assert.equal((await page.screenshot({ clip })).equals(image), false, 'the early scene should visibly change')

    const before = await page.evaluate(() => {
      const h = window.heroTest
      return { at: h.video.currentTime, source: h.video.currentSrc, size: h.firstSize, events: h.events.length }
    })
    // A single native MP4 can use multiple Range requests. A different MP4
    // or a second media load indicates a change of source during the handoff.
    const opening = [...new Set(requests)]
    assert.equal(opening.length, 1, 'the early player should select one opening resource')
    assert.equal(opening[0], before.source, 'early frames must come from the requested native video')
    assert.match(new URL(before.source).pathname, /\/media\/(?!quick\/|start\/)[^/]+\/portfolio-hero-web\.mp4$/)
    gate.release()
    await page.locator('.hero video').waitFor({ state: 'attached' })
    await page.waitForFunction(at => {
      const v = document.querySelector('.hero video')
      return v && !v.paused && v.currentTime >= at + .5
    }, before.at, { timeout: 10000 })
    const after = await page.evaluate(events => {
      const h = window.heroTest, v = document.querySelector('.hero video')
      return { sameElement: v === h.video, source: v.currentSrc, at: v.currentTime,
        lastVisibleFrame: h.last, invalidFrame: h.invalidFrame, eventsDuringHandoff: h.events.slice(events) }
    }, before.events)
    assert.ok(after.sameElement, 'React should adopt the visible video')
    assert.equal(after.invalidFrame, null, `every visible hero frame must be native 720p or better: ${JSON.stringify(after.invalidFrame)}`)
    assert.equal(after.source, before.source, 'the active decoder should retain its source')
    assert.deepEqual(after.eventsDuringHandoff, [], 'handoff should not interrupt playback or reload the source')
    assert.deepEqual([...new Set(requests)], opening, 'keep one native video resource across the handoff')
    t.diagnostic(JSON.stringify({ before, after }))
  })

  for (const [name, options, hash] of [
    ['mobile', { viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true }, ''],
    ['project link', {}, '#character-rendering'],
    ['data saver', {}, ''],
    ['very slow connection', {}, ''],
    ['reduced motion', { reducedMotion: 'reduce' }, ''],
  ]) {
    await t.test(`${name} sends zero automatic requests for the home video`, async t => {
      const page = await browser.newPage({ viewport: { width: 1365, height: 875 }, ...options })
      t.after(() => page.close())
      const requests = recordMovieRequests(page)
      if (name === 'data saver' || name === 'very slow connection') await page.addInitScript(saveData => {
        const connection = Object.assign(new EventTarget(), { saveData, effectiveType: saveData ? '4g' : '2g', downlink: saveData ? 12 : .2 })
        Object.defineProperty(navigator, 'connection', { configurable: true, value: connection })
      }, name === 'data saver')
      await page.goto(`${base}${hash}`, { waitUntil: 'domcontentloaded' })
      await page.locator('.site-shell').waitFor({ state: 'attached' })
      await new Promise(resolve => setTimeout(resolve, 650))
      assert.deepEqual(requests.filter(src => heroMedia.test(new URL(src).pathname)), [], 'hero bytes should not compete with the selected content')
    })
  }
})
