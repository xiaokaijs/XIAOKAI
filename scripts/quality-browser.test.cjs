const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { join } = require('node:path')
const test = require('node:test')

const base = process.env.PORTFOLIO_TEST_URL
const timeout = Number(process.env.PORTFOLIO_QUALITY_TIMEOUT_MS || 35000)
const sampleSeconds = 8
const cases = [
  { project: 'character-rendering', mbps: 24, minWidth: 1920, minHeight: 1080, manual: true },
  { project: 'pcg-forest', mbps: 24, minWidth: 1280, minHeight: 720 },
  { project: 'character-rendering', mbps: 16, minWidth: 1280, minHeight: 720, mobile: true, manual: true },
  { project: 'pcg-forest', mbps: 2, minWidth: 1280, minHeight: 720 },
]

const movieExtension = /\.(?:mp4|m4s|webm|m3u8|mpd)$/i
const probed = new Map()
function isMovie(request) {
  return request.resourceType() === 'media' || movieExtension.test(new URL(request.url()).pathname)
}

// Fallbacks that fail before decoding still count. Some portrait and landscape
// files use different resolutions within the same directory; inspect each MP4.
function assertMinimumSource(src) {
  const url = new URL(src)
  assert.match(url.protocol, /^https?:$/, `native video URL required: ${src}`)
  const match = /\/media\/([\w-]+)\/([\w-]+)\.mp4$/.exec(decodeURIComponent(url.pathname))
  assert.ok(match && !['start', 'quick'].includes(match[1]), `unexpected segment or legacy preview: ${src}`)
  const [, folder, name] = match
  const file = join(__dirname, '..', 'public', 'media', folder, `${name}.mp4`)
  if (!probed.has(file)) {
    const info = execFileSync(process.env.FFPROBE || 'ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'json', file], { encoding: 'utf8' })
    probed.set(file, JSON.parse(info).streams[0])
  }
  const { width, height } = probed.get(file)
  const available = name === 'unity-ar-pet' ? width >= 720 && height >= 1280 : width >= 1280 && height >= 720
  assert.ok(available, `below the minimum picture size: ${url.pathname} is ${width}×${height}`)
}

// Chromium's network shaper controls actual response bodies. Expose the same
// connection hint to site JS regardless of the test machine's local adapter.
async function setConnection(page, profile, deferThrottle = false) {
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Network.enable')
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true })
  const throttle = () => cdp.send('Network.emulateNetworkConditionsByRule', {
    offline: false,
    matchedNetworkConditions: [{ urlPattern: '', latency: profile.latency,
      downloadThroughput: profile.mbps * 125000, uploadThroughput: 125000 }],
  })
  if (!deferThrottle) await throttle()
  await page.addInitScript(({ mbps, latency, saveData = false, effectiveType = '4g' }) => {
    const connection = Object.assign(new EventTarget(), { effectiveType, downlink: mbps, rtt: latency, saveData, type: 'wifi' })
    Object.defineProperty(navigator, 'connection', { configurable: true, value: connection })
  }, profile)
  return throttle
}

function observeFrames({ project, minWidth, minHeight }) {
  const selector = `#${project} .inline-media-frame video`
  const portrait = project === 'unity-ar-pet'
  const stats = window.qualityQA = { start: 0, first: null, clear: null, clearDraws: 0, last: null, invalidFrame: null, waits: [], gaps: [] }
  const visited = new WeakSet()
  function scan() {
    const video = document.querySelector(selector)
    if (!video || visited.has(video)) return
    visited.add(video)
    video.addEventListener('waiting', () => {
      if (stats.clear !== null && !video.seeking) stats.waits.push(Math.round(performance.now()))
    })
    video.requestVideoFrameCallback(function frame(now, meta) {
      if (document.querySelector(selector) !== video) return
      video.requestVideoFrameCallback(frame)
      const rect = video.getBoundingClientRect()
      const poster = video.parentElement.querySelector('.media-poster')
      const onScreen = rect.height > 0 && Math.min(innerHeight, rect.bottom) - Math.max(0, rect.top) >= rect.height / 5
      if (!onScreen || !video.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) ||
          (poster && Number(getComputedStyle(poster).opacity) >= .5)) return
      const width = Math.min(meta.width, video.videoWidth), height = Math.min(meta.height, video.videoHeight)
      if (!stats.invalidFrame && (width < (portrait ? 720 : 1280) || height < (portrait ? 1280 : 720) || video.currentSrc.startsWith('blob:'))) {
        stats.invalidFrame = { at: now, time: meta.mediaTime, width, height, source: video.currentSrc }
      }
      if (video.paused || video.seeking || meta.mediaTime <= .001 || (meta.presentationTime ?? now) < stats.start) return
      if (!stats.first) stats.first = { at: now, time: meta.mediaTime, width: video.videoWidth, height: video.videoHeight }
      if (video.videoWidth < minWidth || video.videoHeight < minHeight || meta.width < minWidth || meta.height < minHeight) return
      if (stats.last?.time === meta.mediaTime) return
      const mark = { at: now, time: meta.mediaTime, width: video.videoWidth, height: video.videoHeight }
      if (!stats.clear) stats.clear = mark
      if (stats.last && now - stats.last.at > 550) stats.gaps.push(Math.round(now - stats.last.at))
      stats.last = mark
      stats.clearDraws++
    })
  }
  new MutationObserver(scan).observe(document, { subtree: true, childList: true })
  scan()
}

async function openProject(t, browser, address, sample, { deferThrottle = false } = {}) {
  const context = await browser.newContext({
    viewport: sample.mobile ? { width: 393, height: 852 } : { width: 1440, height: 900 },
    isMobile: !!sample.mobile, hasTouch: !!sample.mobile, serviceWorkers: 'block',
  })
  const mediaRequests = [], errors = []
  t.after(async () => {
    await context.close()
    for (const source of new Set(mediaRequests.map(request => request.url))) assertMinimumSource(source)
    assert.deepEqual(errors, [])
  })
  // Same-origin range requests pass through the actual Chromium network stack.
  await context.route(url => /^https?:$/.test(url.protocol) && url.origin !== address.origin, route => route.abort())
  const page = await context.newPage()
  page.on('request', request => {
    if (isMovie(request)) mediaRequests.push({ url: request.url(), range: request.headers().range || null })
  })
  page.on('pageerror', error => errors.push(error.message))
  const latency = sample.latency ?? (sample.mbps <= 2 ? 100 : 35)
  const throttle = await setConnection(page, { ...sample, latency }, deferThrottle)
  await page.addInitScript(observeFrames, sample)
  const destination = new URL(address)
  destination.hash = sample.project
  await page.goto(destination.href, { waitUntil: 'domcontentloaded', timeout })
  const card = page.locator(`#${sample.project} .inline-media`)
  const video = card.locator('video')
  await video.waitFor({ state: 'attached', timeout })
  await video.evaluate(v => v.scrollIntoView({ block: 'center', behavior: 'instant' }))
  return { page, card, video, mediaRequests, errors, throttle, latency }
}

async function expectPosterWithoutRequests({ page, card, mediaRequests }) {
  const poster = card.locator('.media-poster')
  await poster.waitFor({ state: 'visible', timeout })
  await poster.evaluate(image => image.decode())
  assert.ok(await poster.evaluate(image => image.naturalWidth > 0 && Number(getComputedStyle(image).opacity) >= .5), 'show a decoded poster before the visitor taps')
  await page.waitForTimeout(500)
  assert.deepEqual(mediaRequests, [], 'the poster must not start a video download')
}

test('the delivered picture matches the simulated connection and device', {
  skip: !base && 'set PORTFOLIO_TEST_URL to the local production preview',
}, async t => {
  const address = new URL(base)
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname), 'use a local preview for reproducible throughput tests')
  const { chromium } = require(process.env.PW_CORE || 'playwright-core')
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'msedge' })
  t.after(() => browser.close())

  for (const sample of cases) {
    const name = `${sample.mobile ? 'phone' : 'desktop'} ${sample.project} ${sample.mbps} Mbps`
    await t.test(name, async t => {
      const session = await openProject(t, browser, address, sample)
      const { page, card, video, mediaRequests, errors, latency } = session
      if (sample.manual) {
        const play = card.getByRole('button', { name: /^播放/ }).first()
        await play.waitFor({ state: 'visible', timeout })
        if (sample.mobile) await expectPosterWithoutRequests(session)
        await page.evaluate(() => document.addEventListener('click', () => { window.qualityQA.start = performance.now() }, { once: true, capture: true }))
        if (sample.mobile) await play.tap({ timeout })
        else await play.click({ timeout })
      }
      try {
        await page.waitForFunction(() => window.qualityQA.clearDraws >= 2, null, { timeout })
        await page.waitForFunction(amount => {
          const { last, clear } = window.qualityQA
          return last && clear && last.time - clear.time >= amount
        }, sampleSeconds, { timeout })
        const output = await video.evaluate(v => ({ ...window.qualityQA, width: v.videoWidth, height: v.videoHeight,
          paused: v.paused, muted: v.muted, audioBytes: v.webkitAudioDecodedByteCount, source: v.currentSrc }))
        assertMinimumSource(output.source)
        assert.equal(output.invalidFrame, null, `low resolution first frame or source switch: ${JSON.stringify(output.invalidFrame)}`)
        assert.ok(!output.paused && output.width >= sample.minWidth && output.height >= sample.minHeight)
        if (sample.manual) assert.ok(!output.muted && output.audioBytes > 0, 'manual film should decode the original audio track')
        if (sample.mbps === 2) {
          assert.ok(output.waits.length <= 1, `unexpected waits after clear frames: ${output.waits.length}`)
          assert.ok(output.gaps.every(ms => ms <= 1500), `gap between clear frames: ${output.gaps.join(', ')} ms`)
          assert.ok(output.last.at - output.clear.at <= (sampleSeconds + 2) * 1000, 'playback took too long to advance through the sampled footage')
        }
      } finally {
        const evidence = await video.evaluate(v => ({ ...window.qualityQA, at: v.currentTime, duration: v.duration, width: v.videoWidth,
          height: v.videoHeight, muted: v.muted, audioBytes: v.webkitAudioDecodedByteCount, ready: v.readyState, source: v.currentSrc }))
        t.diagnostic(JSON.stringify({ name, latency, afterClearSeconds: sampleSeconds,
          firstMs: evidence.first ? Math.round(evidence.first.at - evidence.start) : null,
          firstClearMs: evidence.clear ? Math.round(evidence.clear.at - evidence.start) : null, evidence, mediaRequests, errors }))
      }
    })
  }

  for (const sample of [
    { project: 'pcg-forest', file: 'pcg-demo', mbps: .2, effectiveType: '2g', minWidth: 1280, minHeight: 720 },
    { project: 'unity-ar-pet', file: 'unity-ar-pet', mbps: 12, saveData: true, minWidth: 720, minHeight: 1280 },
  ]) {
    await t.test(`${sample.project} waits for a tap and selects HD on ${sample.saveData ? 'data saver' : '0.2 Mbps'}`, async t => {
      // Keep the document setup quick, with the correct network hint from its
      // first script. Enable actual body throttling before any video bytes flow.
      const session = await openProject(t, browser, address, sample, { deferThrottle: true })
      const { page, card, video, mediaRequests, throttle } = session
      const play = card.getByRole('button', { name: /^播放/ }).first()
      await play.waitFor({ state: 'visible', timeout })
      await expectPosterWithoutRequests(session)
      await throttle()
      const [request] = await Promise.all([page.waitForRequest(isMovie, { timeout }), play.click({ timeout })])
      assertMinimumSource(request.url())
      assert.equal(new URL(request.url()).pathname.split('/').pop(), `${sample.file}.mp4`)
      await page.waitForFunction(selector => !!document.querySelector(selector)?.currentSrc,
        `#${sample.project} .inline-media-frame video`, { timeout })
      const source = await video.evaluate(v => v.currentSrc)
      assertMinimumSource(source)
      if (sample.saveData) {
        await page.waitForFunction(() => window.qualityQA.clearDraws >= 2, null, { timeout })
        const frame = await video.evaluate(v => ({ width: v.videoWidth, height: v.videoHeight, invalid: window.qualityQA.invalidFrame }))
        assert.ok(frame.width >= sample.minWidth && frame.height >= sample.minHeight)
        assert.equal(frame.invalid, null)
        t.diagnostic(JSON.stringify({ frame }))
      }
      t.diagnostic(JSON.stringify({ source, mediaRequests }))
    })
  }

  await t.test('a 404 and a subsequent manual retry only use HD sources', async t => {
    const sample = { project: 'character-rendering', mbps: 16, mobile: true, minWidth: 1280, minHeight: 720 }
    const session = await openProject(t, browser, address, sample)
    const { page, card, video, mediaRequests } = session
    const play = card.getByRole('button', { name: /^播放/ }).first()
    await play.waitFor({ state: 'visible', timeout })
    await expectPosterWithoutRequests(session)
    let failing = true
    await page.route(url => movieExtension.test(url.pathname), route => failing
      ? route.fulfill({ status: 404, contentType: 'video/mp4', headers: { 'Cache-Control': 'no-store' }, body: '' })
      : route.continue())
    await play.tap({ timeout })
    await card.getByRole('status').filter({ hasText: /重试|无法播放/ }).waitFor({ state: 'visible', timeout })
    assert.ok(mediaRequests.length > 0, 'the initial selection must actually fail')
    const failed = mediaRequests.map(request => request.url)
    failing = false
    const [retry] = await Promise.all([page.waitForRequest(isMovie, { timeout }), play.tap({ timeout })])
    assertMinimumSource(retry.url())
    await page.waitForFunction(() => window.qualityQA.clearDraws >= 2, null, { timeout })
    const recovered = await video.evaluate(v => ({ width: v.videoWidth, height: v.videoHeight, source: v.currentSrc, invalid: window.qualityQA.invalidFrame }))
    assertMinimumSource(recovered.source)
    assert.ok(recovered.width >= sample.minWidth && recovered.height >= sample.minHeight)
    assert.equal(recovered.invalid, null)
    t.diagnostic(JSON.stringify({ failed, recovered, mediaRequests }))
  })
})
