// The low-data encode moves 83 frames of its 24 fps title sequence to the
// end. The other files keep the order of the original 115-second edit.
const openingOffset = 83 / 24
const heroPath = /\/media\/(films|previews|clarity|quick)\/portfolio-hero-web\.mp4(?:[?#]|$)/

export function nativeHeroStart(src) {
  const tier = typeof src === 'string' && heroPath.exec(src)?.[1]
  return tier && tier !== 'quick' ? openingOffset : 0
}

export function mapHeroTime(time, fromSrc, toSrc, duration = 115) {
  const from = typeof fromSrc === 'string' && heroPath.exec(fromSrc)?.[1]
  const to = typeof toSrc === 'string' && heroPath.exec(toSrc)?.[1]
  if (!from || !to || (from === 'quick') === (to === 'quick')) return time
  const length = Number.isFinite(duration) && duration > openingOffset ? duration : 115
  const shifted = time + (from === 'quick' ? openingOffset : -openingOffset)
  return (shifted % length + length) % length
}
