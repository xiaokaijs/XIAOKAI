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
const releaseRevision = import.meta.env?.VITE_MEDIA_REVISION || verifiedRevision
const probeDeadline = 1200
let routeProbe

function alternateFile(source, location, online, revision) {
  if (typeof source !== 'string' || !online || location?.origin !== productionOrigin ||
      ![productionBase, `${productionBase}index.html`].includes(location.pathname) || !/^[a-f\d]{40}$/i.test(revision)) return null

  const url = new URL(source, `${productionOrigin}${productionBase}`)
  const prefix = `${productionBase}media/quick/`
  const file = url.pathname.slice(prefix.length)
  if (url.origin !== productionOrigin || !url.pathname.startsWith(prefix) || !alternateFiles.has(file)) return null
  return `${file}${url.search}${url.hash}`
}

// Only an eligible, visible card calls this. Its click can use Pages immediately
// while the first probe is pending. Subsequent cards share the same result.
export function probeVideoRoute(source, {
  location = globalThis.window?.location, online = globalThis.navigator?.onLine !== false,
  revision = releaseRevision, fetcher = globalThis.fetch, now = () => performance.now(),
} = {}) {
  if (typeof source !== 'string' || !alternateFile(quickVideoSource(source), location, online, revision) ||
      globalThis.document?.hidden || globalThis.navigator?.connection?.saveData ||
      typeof fetcher !== 'function' || typeof AbortController === 'undefined') return Promise.resolve(false)
  if (routeProbe?.revision === revision) return routeProbe.result

  const probe = { revision, fast: false }
  routeProbe = probe
  const controller = new AbortController()
  const started = now()
  const timeout = setTimeout(() => controller.abort(), probeDeadline)
  probe.result = (async () => {
    try {
      const response = await fetcher(`https://raw.githubusercontent.com/xiaokaijs/XIAOKAI/${revision}/.gitattributes`, {
        signal: controller.signal, cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', priority: 'low',
      })
      if (!response.ok) return false
      // Verify the 66-byte file so a network login or filtering page cannot qualify.
      const body = await response.text()
      probe.fast = !controller.signal.aborted && now() - started <= probeDeadline && body.includes('* text=auto')
      return probe.fast
    } catch {
      return false
    } finally {
      clearTimeout(timeout)
    }
  })()
  return probe.result
}

export function preferredVideoRoute(source, location = globalThis.window?.location,
  online = globalThis.navigator?.onLine !== false, revision = releaseRevision) {
  if (!routeProbe?.fast || routeProbe.revision !== revision) return source
  const file = alternateFile(source, location, online, revision)
  return file ? `https://raw.githubusercontent.com/xiaokaijs/XIAOKAI/${revision}/public/media/quick/${file}` : source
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
