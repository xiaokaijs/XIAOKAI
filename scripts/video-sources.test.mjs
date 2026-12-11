import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { videoSource } from '../src/videoSources.js'

const desktop = { compact: false, limited: false }
const path = '/XIAOKAI/media/films/portfolio-hero-web.mp4'

test('desktop inline playback uses the stream encode even on a fast connection', () => {
  assert.equal(videoSource(path, desktop), '/XIAOKAI/media/stream/portfolio-hero-web.mp4')
  assert.equal(videoSource(path, { ...desktop, reduced: true }), videoSource(path, desktop))
})

test('small screens and limited connections use the mobile encode', () => {
  for (const policy of [{ compact: true }, { limited: true }, { compact: true, limited: true }]) {
    assert.equal(videoSource(path, policy), '/XIAOKAI/media/mobile/portfolio-hero-web.mp4')
  }
})

test('source selection preserves the host, site prefix, suffix and non-film paths', () => {
  assert.equal(videoSource(`https://example.org${path}?demo=1#t=5`, desktop), `https://example.org/XIAOKAI/media/stream/portfolio-hero-web.mp4?demo=1#t=5`)
  assert.equal(videoSource('/XIAOKAI/media/dagger.webp', desktop), '/XIAOKAI/media/dagger.webp')
})

function hasFastStart(file) {
  const buffer = readFileSync(file)
  for (let i = 0; i + 8 <= buffer.length;) {
    const size = buffer.readUInt32BE(i)
    const type = buffer.toString('ascii', i + 4, i + 8)
    if (type === 'moov') return true
    if (type === 'mdat' || size < 8) return false
    i += size
  }
  return false
}

test('each film has a smaller, fast-start file at both inline URLs', () => {
  const root = new URL('../public/media/', import.meta.url)
  for (const name of readdirSync(new URL('films/', root)).filter((file) => file.endsWith('.mp4'))) {
    const master = statSync(new URL(`films/${name}`, root)).size
    for (const policy of [desktop, { limited: true }]) {
      const relative = videoSource(`/media/films/${name}`, policy).slice('/media/'.length)
      const file = new URL(relative, root)
      assert.ok(statSync(file).size < master, relative)
      assert.ok(hasFastStart(file), relative)
    }
  }
})
