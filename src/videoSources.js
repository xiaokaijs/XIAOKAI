// Stable URLs allow the browser to reuse video ranges across visits. The HD
// file itself is linked from the caption and is never the inline player source.
export function videoSource(path, policy) {
  const folder = policy.limited ? 'quick' : policy.compact ? 'mobile' : 'stream'
  return path.replace('/media/films/', `/media/${folder}/`)
}

export function quickVideoSource(path) {
  return path.replace(/\/media\/(stream|mobile)\//, '/media/quick/')
}

const productionOrigin = 'https://xiaokaijs.github.io'
const productionBase = '/XIAOKAI/'
const alternateFiles = new Set(['stylized-breakdown-web.mp4', 'taptap-first-light.mp4', 'pcg-demo.mp4', 'mmd03-middle-loop.mp4'])
const verifiedRevision = '7458df84a9623807e109e0e6a4fcf9b2931bc125'

// These exact encodes showed a faster first frame on the alternate host.
export function preferredVideoRoute(source, location = globalThis.window?.location,
  online = globalThis.navigator?.onLine !== false, revision = import.meta.env?.VITE_MEDIA_REVISION || verifiedRevision) {
  if (!online || location?.origin !== productionOrigin ||
      ![productionBase, `${productionBase}index.html`].includes(location.pathname) || !/^[a-f\d]{40}$/i.test(revision)) return source

  const url = new URL(source, `${productionOrigin}${productionBase}`)
  const prefix = `${productionBase}media/quick/`
  const file = url.pathname.slice(prefix.length)
  if (url.origin !== productionOrigin || !url.pathname.startsWith(prefix) || !alternateFiles.has(file)) return source
  return `https://raw.githubusercontent.com/xiaokaijs/XIAOKAI/${revision}/public/media/quick/${file}${url.search}${url.hash}`
}

// The reported Wi-Fi/4G speed says little about this particular video host.
// Use completed transfers from the same host, including the wait for its first byte.
export function hasFastMediaTransfer(entries, origin, now) {
  const samples = entries.filter(entry => entry.name.startsWith(`${origin}/`) &&
    /\/media\/(quick|stream|mobile)\/[^?#]+\.mp4(?:[?#]|$)/.test(entry.name) &&
    entry.transferSize >= 64000 && entry.encodedBodySize >= 64000 &&
    entry.duration > 0 && now - entry.responseEnd < 120000)
    .sort((a, b) => b.responseEnd - a.responseEnd).slice(0, 2)
  return samples.length > 0 && samples.every(entry => entry.encodedBodySize * 8 / entry.duration >= 1600)
}

let useQuickUntil = 0

export function noteSlowMediaTransfer() {
  useQuickUntil = performance.now() + 120000
}

export function initialInlineSource(standardSource) {
  const quick = quickVideoSource(standardSource)
  if (quick === standardSource || performance.now() < useQuickUntil) return quick
  const timing = window.performance
  if (!timing?.getEntriesByType || !window.location) return quick
  return hasFastMediaTransfer(timing.getEntriesByType('resource'), window.location.origin, timing.now())
    ? standardSource : quick
}
