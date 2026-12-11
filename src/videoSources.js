// Keep the same preview URL through preloading, playback and repeat visits.
// The caption links directly to the original when the visitor wants detail.
export function quickVideoSource(path) {
  return path.replace(/\/media\/(films|stream|mobile)\//, '/media/quick/')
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
  if (typeof source !== 'string' || !alternateFile(source, location, online, revision) ||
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
