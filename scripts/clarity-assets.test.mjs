import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { mp4Boxes } from './build-inline-starts.mjs'
import { selectVideoQuality, lowerVideoQuality } from '../src/videoQuality.js'

const base = new URL('https://portfolio.test/XIAOKAI/')
const media = new URL('../public/media/', import.meta.url)
function tracks(path) {
  const data = readFileSync(new URL(path, media))
  const children = buffer => [...mp4Boxes(buffer)].map(box => ({ type: box.type, body: buffer.subarray(box.pos + 8, box.end) }))
  const root = children(data)
  assert.ok(root.findIndex(b => b.type === 'moov') < root.findIndex(b => b.type === 'mdat'), `fast start: ${path}`)
  const movie = children(root.find(b => b.type === 'moov').body)
  return movie.filter(b => b.type === 'trak').map(trak => {
    const boxes = children(trak.body)
    const tkhd = boxes.find(b => b.type === 'tkhd').body
    const mdia = children(boxes.find(b => b.type === 'mdia').body)
    return { type: mdia.find(b => b.type === 'hdlr').body.toString('ascii', 8, 12),
      width: tkhd.readUInt32BE(tkhd.length - 8) / 65536, height: tkhd.readUInt32BE(tkhd.length - 4) / 65536 }
  })
}

test('every reachable encode, including the last recovery file, actually contains a 720p or higher video track', () => {
  const names = readdirSync(new URL('films/', media)).filter(name => name.endsWith('.mp4'))
  for (const name of names) {
    const original = new URL(`media/films/${name}`, base).href
    const selected = new Set()
    for (const downlink of [0.18, 2, 4, 25]) {
      const win = { location: base, innerWidth: 1600, navigator: { connection: { downlink } } }
      let path = selectVideoQuality(original, { win })
      while (path && !selected.has(path)) {
        selected.add(path)
        path = lowerVideoQuality(path, { win })
      }
    }
    assert.ok([...selected].some(url => url.includes('/clarity/')), name)
    for (const url of selected) {
      const path = new URL(url).pathname.split('/media/')[1]
      const file = tracks(path)
      const video = file.find(t => t.type === 'vide')
      const sides = [video.width, video.height].sort((a, b) => a - b)
      assert.ok(sides[0] >= 720 && sides[1] >= 1280, `${path}: ${video.width}×${video.height}`)
      assert.equal(file.some(t => t.type === 'soun'), ['stylized-breakdown-web.mp4', 'taptap-first-light.mp4'].includes(name), path)
    }
  }
})
