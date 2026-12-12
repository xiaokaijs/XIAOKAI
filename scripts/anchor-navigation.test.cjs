// Optional browser regression. Point PORTFOLIO_TEST_URL to a production preview
// and provide playwright-core on NODE_PATH or via PW_CORE. PW_CHANNEL defaults to Edge.
const assert = require('node:assert/strict')
const test = require('node:test')

const base = process.env.PORTFOLIO_TEST_URL
const target = '#pcg-forest .inline-media-frame'

function readPosition() {
  const frame = document.querySelector('#pcg-forest .inline-media-frame')
  const video = frame.querySelector('video')
  const anchor = document.querySelector(location.hash)
  const padding = parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0
  const expected = Math.min(document.documentElement.scrollHeight - innerHeight,
    Math.max(0, scrollY + anchor.getBoundingClientRect().top - padding))
  return { scrollY, frameTop: Math.round(frame.getBoundingClientRect().top),
    anchorDrift: Math.round(scrollY - expected), time: video.currentTime, paused: video.paused }
}

test('late animation initialization preserves fragment navigation and manual scrolling', {
  skip: !base && 'set PORTFOLIO_TEST_URL to the built portfolio preview',
}, async t => {
  const { chromium } = require(process.env.PW_CORE || 'playwright-core')
  const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'msedge' })
  t.after(() => browser.close())

  for (const moved of [false, true]) {
    await t.test(moved ? 'scroll from Contact to a playing work' : 'open a work directly', async t => {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
      const network = await page.context().newCDPSession(page)
      await network.send('Network.enable')
      // Throttling requests does not fix the browser's network-quality hint.
      // A 3G hint deliberately turns animations off; this case needs a normal
      // desktop connection with a slow route so the animation can arrive late.
      await network.send('Network.emulateNetworkConditionsByRule', {
        offline: false,
        matchedNetworkConditions: [{ urlPattern: '', latency: 100, downloadThroughput: 250000, uploadThroughput: 125000 }],
      })
      await page.addInitScript(() => {
        const connection = Object.assign(new EventTarget(), { effectiveType: '4g', downlink: 2, rtt: 100, saveData: false })
        Object.defineProperty(navigator, 'connection', { configurable: true, value: connection })
      })
      let releaseMotion
      const gate = new Promise(resolve => { releaseMotion = resolve })
      t.after(async () => { releaseMotion(); await page.close() })
      // Hold the animation chunk until the page is positioned and the visitor
      // has had a chance to scroll. This makes the race independent of caching.
      await page.route('**/ScrollTrigger-*.js', async route => {
        await gate
        await route.continue()
      })
      const hash = moved ? '#contact' : '#pcg-forest'
      await Promise.all([
        page.waitForRequest('**/ScrollTrigger-*.js'),
        page.goto(`${base}${hash}`, { waitUntil: 'domcontentloaded' }),
      ])
      await page.waitForFunction(() => document.querySelector('.site-shell') && scrollY > 0)
      const initial = await page.evaluate(readPosition)
      assert.ok(Math.abs(initial.anchorDrift) <= 3, `initial anchor drift ${initial.anchorDrift}px`)

      if (moved) {
        await page.locator(`${target} video`).evaluate(video => {
          window.anchorMediaEvents = []
          for (const name of ['playing', 'pause', 'waiting', 'emptied']) {
            video.addEventListener(name, () => window.anchorMediaEvents.push({
              event: name, y: scrollY, time: Number(video.currentTime.toFixed(2)),
            }))
          }
        })
        const distance = await page.locator(target).evaluate(frame => {
          const { top, height } = frame.getBoundingClientRect()
          return Math.round(top + height / 2 - innerHeight / 2)
        })
        await page.mouse.move(700, 450)
        await page.mouse.wheel(0, distance)
        await page.waitForFunction(selector => {
          const video = document.querySelector(selector).querySelector('video')
          return !video.paused && video.currentTime > 0.45
        }, target)
      }
      const before = await page.evaluate(readPosition)
      releaseMotion()
      await page.locator('.motion-ready').waitFor({ state: 'attached' })
      await page.evaluate(() => document.fonts.ready.then(() => true))
      // Cross the delayed font/layout refresh and collect visible playback time.
      await new Promise(resolve => setTimeout(resolve, moved ? 5500 : 1000))
      const after = await page.evaluate(readPosition)
      const events = moved ? await page.evaluate(() => window.anchorMediaEvents) : []
      t.diagnostic(JSON.stringify({ hash, initial, before, after, events }))
      if (moved) {
        assert.ok(Math.abs(after.frameTop - before.frameTop) <= 4, 'the work moved after animation initialized')
        assert.equal(after.paused, false)
        assert.ok(after.time - before.time >= 4.5, 'the visible video stopped advancing')
        assert.equal(events.some(({ event }) => event === 'pause'), false)
      } else {
        assert.ok(Math.abs(after.anchorDrift) <= 3, `final anchor drift ${after.anchorDrift}px`)
      }
    })
  }
})
