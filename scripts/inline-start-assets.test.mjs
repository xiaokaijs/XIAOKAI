import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { mp4Boxes, startClips } from './build-inline-starts.mjs'
import { inlineStartData } from '../src/inlineStartData.js'

const base = new URL('../public/media/', import.meta.url)
const digest = data => createHash('sha256').update(data).digest('hex')

for (const clip of startClips) {
  const name = `${clip}.mp4`
  test(`${name} opens independently and continues at an identical fragment boundary`, () => {
    const start = readFileSync(new URL(`start/${name}`, base))
    const full = readFileSync(new URL(`quick/${name}`, base))
    const { bytes, size, mime, revision, parts, firstBuffer } = inlineStartData[name]
    const boxes = [...mp4Boxes(start)]
    const moof = boxes.find(box => box.type === 'moof')
    const indices = boxes.filter(box => box.type === 'sidx')
    const fragments = boxes.filter(box => box.type === 'moof').length
    assert.equal(bytes, start.length)
    assert.equal(size, full.length)
    assert.equal(revision, createHash('sha256').update(full).update(start).digest('hex').slice(0, 16))
    assert.equal(full.toString('ascii', bytes + 4, bytes + 8), 'moof')
    assert.equal(boxes.at(-1).type, 'mdat')
    const hasAudio = ['stylized-breakdown-web', 'taptap-first-light'].includes(clip)
    assert.equal(indices.length, hasAudio ? 2 : 1)
    for (const { pos, end } of indices) {
      assert.equal(start.readUInt16BE(pos + 38), fragments)
      assert.equal(end + Number(start.readBigUInt64BE(pos + 28)), moof.pos)
      let duration = 0
      for (let i = 0; i < fragments; i++) duration += start.readUInt32BE(pos + 44 + i * 12)
      const target = clip === 'escape-pc-demo' ? 2 : 8
      assert.ok(duration / start.readUInt32BE(pos + 16) >= target - 0.05 && duration / start.readUInt32BE(pos + 16) <= target + 2.05)
    }
    if (clip === 'escape-pc-demo') assert.ok(bytes < 64 * 1024, 'keep the reusable preview opening small')
    if (clip === 'portfolio-hero-web') {
      const prefix = [...mp4Boxes(start.subarray(0, firstBuffer))]
      assert.equal(prefix.at(-1).type, 'mdat')
      assert.ok(firstBuffer > 0 && firstBuffer < bytes * 0.65)
      const { pos } = indices[0]
      let ticks = 0
      for (let i = 0; i < prefix.filter(box => box.type === 'moof').length; i++) ticks += start.readUInt32BE(pos + 44 + i * 12)
      const seconds = ticks / start.readUInt32BE(pos + 16)
      assert.ok(seconds >= 4 && seconds <= 6)
    }
    const avc = full.indexOf('avcC')
    assert.equal(mime, `video/mp4; codecs="avc1.${full.subarray(avc + 5, avc + 8).toString('hex')}${hasAudio ? ',mp4a.40.2' : ''}"`)
    assert.equal(digest(start.subarray(0, indices[0].pos)), digest(full.subarray(0, indices[0].pos)))
    assert.equal(digest(start.subarray(moof.pos)), digest(full.subarray(moof.pos, bytes)))
    let offset = bytes
    for (const [i, length] of parts.entries()) {
      const data = readFileSync(new URL(`start/${clip}/${i + 1}.m4s`, base))
      const boxes = [...mp4Boxes(data)]
      assert.equal(boxes[0].type, 'moof')
      assert.equal(boxes.at(-1).type, 'mdat')
      assert.equal(data.length, length)
      assert.ok(data.length <= 220 * 1024)
      assert.equal(digest(data), digest(full.subarray(offset, offset + length)))
      offset += data.length
    }
    assert.equal(offset, full.length)
  })
}
