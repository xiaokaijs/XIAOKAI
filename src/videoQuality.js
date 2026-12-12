// Container-inclusive kbit/s, in films / previews / clarity order. A zero
// marks a regular preview whose dimensions fall below the site's 720p floor.
const rates = {
  'portfolio-hero-web': [4117, 1396, 1090],
  'stylized-breakdown-web': [2440, 1022, 713],
  'mmd03-middle-loop': [6210, 2435, 1492],
  'pcg-demo': [6056, 2349, 1566],
  'vr-extension-demo': [6128, 2451, 1427],
  'escape-pc-demo': [6084, 2244, 1284],
  'bg3-ai-reconstruction': [5967, 2371, 1514],
  'unity-genshin-furina': [1332, 441, 441],
  'unity-ar-pet': [5108, 0, 1369],
  'zero-echo-highlights': [3879, 1565, 931],
  'taptap-first-light': [1134, 538, 505],
}
const knownClip = name => Object.prototype.hasOwnProperty.call(rates, name)
const validRate = rate => Number.isFinite(rate) && rate > 0
const savingData = (saveData, effectiveType) => saveData || effectiveType === '2g' || effectiveType === 'slow-2g'
// Switching MP4s costs a new request and buffer. Keep another 720p version
// only when its fallback saves at least 15% of the regular preview.
const savesBandwidth = (current, next) => next > 0 && next <= current * 0.85
const hasUsefulPreview = ([, preview, clarity]) => savesBandwidth(preview, clarity)

// Both HTML priming and the regular player may call the same synchronous policy.
// mbps is decimal megabits per second. width is the intended CSS width, if known.
export function selectTierForClip(name, mbps, { width = 1440, pixelRatio = 1, compact = false, saveData, effectiveType } = {}) {
  const key = typeof name === 'string' ? name.replace(/\.mp4$/, '') : ''
  if (!knownClip(key)) return null
  if (savingData(saveData, effectiveType) || !validRate(mbps)) return 'clarity'

  const [film, preview] = rates[key]
  const targetPixels = width * Math.min(pixelRatio, 2)
  // Fine labels in the shader graph benefit from 1080p on a laptop, too.
  const desktopThreshold = key === 'stylized-breakdown-web' ? 1100 : 1280
  const fullUseful = key === 'unity-ar-pet' ? targetPixels >= 600 : targetPixels >= desktopThreshold && (!compact || width >= 1100)
  const budget = mbps * 1000
  if (fullUseful && film * 1.55 <= budget) return 'films'
  if (hasUsefulPreview(rates[key]) && preview * 1.45 <= budget) return 'previews'
  return 'clarity'
}

function mediaAsset(src, win) {
  if (typeof src !== 'string' || !src) return null
  try {
    const location = win?.location
    const base = new URL(win?.document?.baseURI || location?.href || location?.origin)
    const url = new URL(src, base)
    if (!/^https?:$/.test(url.protocol) || url.origin !== (location?.origin || base.origin) || url.username || url.password) return null
    const dir = new URL('media/', base).pathname
    if (!url.pathname.startsWith(dir)) return null
    // Recognise old entry URLs so existing links can be upgraded in place.
    const match = /^(films|previews|clarity|stream|mobile|quick)\/([\w-]+)\.mp4$/.exec(url.pathname.slice(dir.length))
    if (!match || !knownClip(match[2])) return null
    return { tier: match[1], name: match[2], origin: url.origin }
  } catch { return null }
}

function withTier(src, tier) {
  // Preserve the caller's original relative/absolute form and the entire suffix.
  return src.replace(/^[^?#]+/, path => path.replace(/(^|\/)media\/\w+\/([\w-]+\.mp4)$/, `$1media/${tier}/$2`))
}

function recentThroughput(performance, origin) {
  const entries = performance?.getEntriesByType?.('resource')
  const now = performance?.now?.()
  if (!entries || !Number.isFinite(now)) return null
  const samples = []
  for (const entry of entries) {
    const { responseStart, responseEnd, encodedBodySize, transferSize } = entry
    if (!(responseStart > 0 && responseEnd >= responseStart && responseEnd <= now && now - responseEnd <= 45000)) continue
    if (!(encodedBodySize >= 48 * 1024 && transferSize >= encodedBodySize) || entry.workerStart > 0 || entry.deliveryType === 'cache') continue
    if (entry.responseStatus && ![200, 206].includes(entry.responseStatus)) continue
    // PerformanceResourceTiming.name is an absolute URL. The slash excludes
    // lookalike origins, including the same hostname with a different port.
    if (!entry.name?.startsWith(origin + '/')) continue
    const duration = Math.max(50, responseEnd - responseStart)
    samples.push({ end: responseEnd, rate: encodedBodySize * 8 / (duration * 1000) })
  }
  if (!samples.length) return null
  samples.sort((a, b) => b.end - a.end)
  const recent = samples.slice(0, 5).map(sample => sample.rate).sort((a, b) => a - b)
  return Math.min(recent[Math.floor((recent.length - 1) / 2)], samples[0].rate * 1.25)
}

export function isLiteMode(win = globalThis.window) {
  if (!win?.location?.href) return false
  const mode = new URL(win.location.href).searchParams.get('lite')
  if (mode === '0' || mode === '1') return mode === '1'
  if (typeof win.portfolioLiteStart === 'boolean') return win.portfolioLiteStart
  if (win.location.hostname !== 'xiaokaijs.github.io') return false
  // The HTML may still be streaming. Freeze this choice through the React
  // handoff; a later change of network hint must not orphan the primed video.
  const nav = win.performance?.getEntriesByType?.('navigation')?.[0]
  const hint = win.navigator?.connection?.downlink
  const firstByte = nav?.responseStart - (nav?.startTime || 0)
  return win.portfolioLiteStart = firstByte >= 1500 ||
    (firstByte >= 500 && validRate(hint) && hint < 2) || (validRate(hint) && hint < 1)
}

// Only hold back new autoplay requests. Never discard a primed video or
// switch off the whole UI because a script shared the network with a movie.
export function preferPosters(win = globalThis.window) {
  if (!win?.location?.href) return false
  const mode = new URL(win.location.href).searchParams.get('lite')
  if (mode === '1') return true
  if (mode === '0') return false
  const speed = recentThroughput(win.performance, win.location.origin)
  return (speed !== null && speed < 0.85) || win.portfolioSlowMediaUntil > Date.now()
}

export function selectVideoQuality(src, { win = globalThis.window, width, pixelRatio, compact, connection, performance } = {}) {
  const asset = mediaAsset(src, win)
  if (!asset) return src
  const net = connection ?? win.navigator?.connection ?? win.navigator?.mozConnection ?? win.navigator?.webkitConnection
  const { saveData, effectiveType, downlink } = net || {}
  if (savingData(saveData, effectiveType)) return withTier(src, 'clarity')
  const mbps = recentThroughput(performance ?? win.performance, asset.origin) ?? downlink
  const tier = selectTierForClip(asset.name, mbps, {
    width: width ?? win.innerWidth, pixelRatio: pixelRatio ?? win.devicePixelRatio,
    compact: compact ?? win.matchMedia?.('(max-width: 800px), (pointer: coarse)')?.matches, effectiveType,
  })
  return withTier(src, tier)
}

export function lowerVideoQuality(src, { win = globalThis.window } = {}) {
  const asset = mediaAsset(src, win)
  if (!asset || asset.tier === 'clarity') return null
  const clip = rates[asset.name]
  const [film, preview, clarity] = clip
  if (asset.tier === 'films') {
    if (hasUsefulPreview(clip) && savesBandwidth(film, preview)) return withTier(src, 'previews')
    return savesBandwidth(film, clarity) ? withTier(src, 'clarity') : null
  }
  if (asset.tier === 'previews' && preview > 0 && !hasUsefulPreview(clip)) return null
  return withTier(src, 'clarity')
}
