import assert from 'node:assert/strict'
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import test from 'node:test'
import { lowerVideoQuality, selectTierForClip, selectVideoQuality } from '../src/videoQuality.js'

const site = new URL('https://portfolio.example/XIAOKAI/')
const makePath = (name, tier = 'clarity') => `/XIAOKAI/media/${tier}/${name}.mp4`
const now = 100000
function browser({ rate, type = '4g', saveData = false, width = 1440, ratio = 1, compact = false, entries = [] } = {}) {
  return { win: { location: site, innerWidth: width, devicePixelRatio: ratio,
    navigator: { connection: { effectiveType: type, saveData, downlink: rate } },
    performance: { now: () => now, getEntriesByType: () => entries }, matchMedia: () => ({ matches: compact }) } }
}
function sample(mbps, overrides = {}) {
  const encodedBodySize = 256 * 1024
  return { name: `${site}assets/main.js`, encodedBodySize, transferSize: encodedBodySize + 300,
    responseEnd: now - 1, responseStart: now - 1 - encodedBodySize * 8 / (mbps * 1000), ...overrides }
}

// All shipped progressive MP4s put movie metadata first. The final two
// 16.16 fields in a tkhd box give its track width and height.
function dimensions(url) {
  const header = Buffer.alloc(16384)
  const fd = openSync(url, 'r')
  try { readSync(fd, header, 0, header.length, 0) } finally { closeSync(fd) }
  for (let pos = header.indexOf('tkhd'); pos >= 4; pos = header.indexOf('tkhd', pos + 4)) {
    const end = pos - 4 + header.readUInt32BE(pos - 4)
    if (end > header.length || end < pos + 8) continue
    const width = header.readUInt32BE(end - 8) >>> 16
    const height = header.readUInt32BE(end - 4) >>> 16
    if (width && height) return [width, height]
  }
  assert.fail(`Missing fast-start video metadata: ${url.pathname}`)
}

test('each source needs enough measured bandwidth for its actual film or regular-preview file', () => {
  const duration = { 'portfolio-hero-web': 115, 'stylized-breakdown-web': 111.872, 'pcg-demo': 27.967,
    'bg3-ai-reconstruction': 38.233, 'escape-pc-demo': 28, 'mmd03-middle-loop': 15, 'vr-extension-demo': 42.233,
    'unity-genshin-furina': 10.2, 'unity-ar-pet': 23.967, 'zero-echo-highlights': 33, 'taptap-first-light': 104.7 }
  for (const [name, seconds] of Object.entries(duration)) {
    for (const [tier, factor] of [['films', 1.55], ['previews', 1.45]]) {
      // AR's ordinary preview is 540px wide. Furina duplicates clarity and
      // GameJam's regular preview saves too little bandwidth on fallback.
      if (tier === 'previews' && ['unity-ar-pet', 'unity-genshin-furina', 'taptap-first-light'].includes(name)) continue
      const { size } = statSync(new URL(`../public/media/${tier}/${name}.mp4`, import.meta.url))
      const required = size * 8 / (seconds * 1e6) * factor
      assert.equal(selectTierForClip(name, required * 1.015), tier, `${name} ${tier}`)
      assert.notEqual(selectTierForClip(name, required * 0.985), tier, `${name} ${tier} has bandwidth headroom`)
    }
    for (const mbps of [undefined, null, 0, 0.22, 0.30, 0.45, 0.8]) {
      assert.equal(selectTierForClip(name + '.mp4', mbps), 'clarity', `${name} on ${mbps} Mbps`)
    }
    for (const mbps of [undefined, 0.3, 4, 24]) {
      const tier = selectTierForClip(name, mbps)
      const [width, height] = dimensions(new URL(`../public/media/${tier}/${name}.mp4`, import.meta.url))
      assert.ok(name === 'unity-ar-pet' ? width >= 720 && height >= 1280 : width >= 1280 && height >= 720,
        `${name} at ${mbps} Mbps selects ${tier}, encoded at ${width}x${height}`)
    }
  }
})

test('four Mbps supports original-size shader detail on a 1260px laptop and 720p for the forest', () => {
  const choices = browser({ rate: 4, width: 1260 })
  assert.equal(selectVideoQuality(makePath('stylized-breakdown-web'), choices), makePath('stylized-breakdown-web', 'films'))
  assert.equal(selectVideoQuality(makePath('pcg-demo'), choices), makePath('pcg-demo', 'previews'))
  assert.equal(selectVideoQuality(makePath('pcg-demo'), browser({ rate: .95 })), makePath('pcg-demo', 'clarity'))
})

test('unknown links start at the 720p floor and the portrait card always skips its 540px preview', () => {
  assert.equal(selectVideoQuality(makePath('portfolio-hero-web', 'films'), browser()), makePath('portfolio-hero-web'))
  assert.equal(selectVideoQuality(makePath('pcg-demo'), browser()), makePath('pcg-demo', 'clarity'))
  const phone = browser({ rate: 25, compact: true, width: 390, ratio: 3 })
  assert.equal(selectVideoQuality(makePath('pcg-demo'), phone), makePath('pcg-demo', 'previews'))
  assert.equal(selectVideoQuality(makePath('unity-ar-pet'), phone), makePath('unity-ar-pet', 'films'))
  assert.equal(selectVideoQuality(makePath('pcg-demo'), browser({ type: '3g' })), makePath('pcg-demo', 'clarity'))
  assert.equal(selectVideoQuality(makePath('unity-ar-pet', 'previews'), browser({ rate: 4 })), makePath('unity-ar-pet', 'clarity'))
  assert.equal(selectVideoQuality(makePath('unity-ar-pet'), browser({ rate: 20, compact: true, width: 375 })), makePath('unity-ar-pet', 'clarity'))
  for (const name of ['unity-genshin-furina', 'taptap-first-light']) {
    assert.equal(selectVideoQuality(makePath(name, 'films'), browser({ rate: 1.2 })), makePath(name))
  }
})

test('current same-origin network measurements override downlink in either direction', () => {
  const name = 'pcg-demo'
  assert.equal(selectVideoQuality(makePath(name), browser({ rate: 50, entries: [sample(.95)] })), makePath(name, 'clarity'))
  assert.equal(selectVideoQuality(makePath(name), browser({ rate: .3, entries: [sample(15)] })), makePath(name, 'films'))
  for (const policy of [{ saveData: true }, { type: '2g' }, { type: 'slow-2g' }]) {
    assert.equal(selectVideoQuality(makePath(name, 'films'), browser({ ...policy, rate: 30, entries: [sample(20)] })), makePath(name))
  }
})

test('cached, stale, tiny, failed, unfinished and cross-origin transfers do not influence quality', () => {
  const invalid = [ { transferSize: 0 }, { transferSize: 300 }, { deliveryType: 'cache' }, { workerStart: 900 },
    { encodedBodySize: 512 }, { responseStatus: 404 }, { responseEnd: 0 }, { responseStart: 0 },
    { name: 'https://portfolio.example.evil.test/assets/main.js' }, { responseStart: 1000, responseEnd: 52000 },
    { responseEnd: now + 1 } ]
  for (const fields of invalid) {
    assert.equal(selectVideoQuality(makePath('pcg-demo'), browser({ rate: 4, entries: [sample(30, fields)] })), makePath('pcg-demo', 'previews'))
  }
})

test('input tier does not cap the choice and switches retain the URL form, query and fragment', () => {
  const options = browser({ rate: 20 })
  for (const dir of ['quick', 'stream', 'previews', 'mobile', 'films', 'clarity']) {
    for (const prefix of [`${site}`, '//portfolio.example/XIAOKAI/', '/XIAOKAI/', './', '']) {
      const src = `${prefix}media/${dir}/pcg-demo.mp4?v=artwork-first/stream/#t=4,12`
      assert.equal(selectVideoQuality(src, options), `${prefix}media/films/pcg-demo.mp4?v=artwork-first/stream/#t=4,12`)
      assert.equal(selectVideoQuality(src, browser({ rate: .22 })), `${prefix}media/clarity/pcg-demo.mp4?v=artwork-first/stream/#t=4,12`)
    }
  }
  for (const src of ['https://third.example/XIAOKAI/media/films/pcg-demo.mp4', '/other/media/films/pcg-demo.mp4',
    'media/start/pcg-demo.mp4', 'media/films/unknown.mp4', 'media/films/pcg-demo.jpg', 'blob:opaque', null]) {
    assert.equal(selectVideoQuality(src, options), src)
    assert.equal(lowerVideoQuality(src, options), null)
  }
})

test('fallback saves bandwidth and stops at 720p, skipping equal, near-equal and undersized encodes', () => {
  const env = browser()
  let src = makePath('pcg-demo', 'films') + '?take=1#t=7'
  for (const next of ['previews', 'clarity']) {
    src = lowerVideoQuality(src, env)
    assert.equal(src, makePath('pcg-demo', next) + '?take=1#t=7')
  }
  assert.equal(lowerVideoQuality(src, env), null)
  for (const name of ['unity-ar-pet', 'unity-genshin-furina', 'taptap-first-light']) {
    assert.equal(lowerVideoQuality(makePath(name, 'films'), env), makePath(name))
  }
  assert.equal(lowerVideoQuality(makePath('unity-genshin-furina', 'previews'), env), null)
  assert.equal(lowerVideoQuality(makePath('taptap-first-light', 'previews'), env), null)
  assert.equal(lowerVideoQuality(makePath('unity-ar-pet', 'previews'), env), makePath('unity-ar-pet'))
  for (const oldTier of ['mobile', 'quick', 'stream']) {
    assert.equal(lowerVideoQuality(makePath('pcg-demo', oldTier), env), makePath('pcg-demo'))
  }
})
