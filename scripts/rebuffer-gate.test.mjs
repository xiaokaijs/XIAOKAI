import assert from 'node:assert/strict'
import test from 'node:test'
import { createRebufferGate } from '../src/rebufferGate.js'

function player(duration = 28) {
  let clock = 0, nextId = 0
  let ranges = []
  const timeouts = new Map(), changes = []
  const timers = {
    setTimeout(fn, wait) { timeouts.set(++nextId, { fn, at: clock + wait }); return nextId },
    clearTimeout(id) { timeouts.delete(id) },
  }
  const video = {
    duration, currentTime: 0, playbackRate: 1, paused: false, ended: false, readyState: 2,
    preload: 'none', source: '/media/clarity/pcg-demo.mp4', pauseCount: 0, resumeCount: 0,
    ownerDocument: { hidden: false }, inView: true,
    getAttribute() { return this.source },
    buffered: { get length() { return ranges.length }, start: i => ranges[i][0], end: i => ranges[i][1] },
    pause() { this.paused = true; this.pauseCount++ },
  }
  const gate = createRebufferGate(video, {
    eligible: () => video.inView, now: () => clock, timers,
    onHoldChange: held => changes.push(held), resume() { video.paused = false; video.resumeCount++ },
  })
  function advance(ms) {
    const until = clock + ms
    for (;;) {
      const [next] = [...timeouts].sort((a, b) => a[1].at - b[1].at)
      if (!next || next[1].at > until) break
      timeouts.delete(next[0]); clock = next[1].at; next[1].fn()
    }
    clock = until
  }
  function stall(time, end = time + 0.04, interval = 1000) {
    gate.playing()
    advance(interval)
    video.currentTime = time
    ranges = [[0, end]]
    return gate.waiting()
  }
  function enter() {
    assert.equal(stall(0.1), false)
    assert.equal(stall(0.3), true)
  }
  return { video, gate, changes, advance, stall, enter, buffer(...value) { ranges = value }, timers: timeouts }
}

test('starting up, single stalls and repeat notifications for the same frozen frame stay native', () => {
  const p = player()
  assert.equal(p.gate.waiting(), false)
  assert.equal(p.stall(0.12), false)
  assert.equal(p.gate.waiting(), false)
  assert.equal(p.stall(0.125), false)
  assert.equal(p.stall(4.2, 4.25, 12500), false)
  assert.equal(p.video.pauseCount, 0)
  assert.equal(p.timers.size, 0)
})

test('a slow floor source accumulates several seconds of the same 720p range before resuming once', () => {
  const p = player()
  p.enter()
  assert.equal(p.video.paused, true)
  assert.equal(p.video.preload, 'auto')
  for (let seconds = 1; seconds <= 24; seconds++) {
    p.buffer([0, 0.34 + seconds * 0.13]) // playable media seconds arriving per wall-clock second
    p.advance(1000)
    if (seconds <= 18) assert.equal(p.gate.holding, true)
  }
  assert.deepEqual(p.changes, [true, false])
  assert.equal(p.video.resumeCount, 1)
  assert.equal(p.video.currentTime, 0.3)
  assert.equal(p.video.source, '/media/clarity/pcg-demo.mp4')
  assert.equal(p.timers.size, 0)
})

test('a fast-recovering link can resume a long film after a small useful buffer', () => {
  const p = player(115)
  p.enter()
  p.buffer([0, 2.5]); p.advance(1000)
  assert.equal(p.gate.holding, true)
  p.buffer([0, 3.2]); p.advance(500)
  assert.equal(p.gate.holding, false)
  assert.equal(p.video.resumeCount, 1)
})

test('a short tail only needs its remainder, and a disjoint future range cannot satisfy it', () => {
  const p = player(1.5)
  p.enter()
  p.buffer([0, 0.35], [0.5, 1.5]); p.advance(1500)
  assert.equal(p.gate.holding, true)
  p.buffer([0, 1.5]); p.advance(500)
  assert.equal(p.gate.holding, false)
  assert.equal(p.video.resumeCount, 1)
})

test('do not enter on a stale waiting event or if the entire tail is already buffered', () => {
  const p = player(2)
  p.stall(0.1)
  assert.equal(p.stall(0.5, 2), false)
  p.video.readyState = 4
  assert.equal(p.stall(1, 1.02), false)
  assert.equal(p.video.pauseCount, 0)
})

test('manual continue runs on the caller stack, while manual pause or teardown never restarts playback', () => {
  const p = player()
  p.enter()
  assert.equal(p.gate.resumeNow(), true)
  assert.equal(p.video.resumeCount, 1)
  assert.equal(p.gate.resumeNow(), false)
  p.gate.cancel(); p.enter(); p.gate.cancel(); p.advance(60000)
  assert.equal(p.video.resumeCount, 1)
  assert.equal(p.video.paused, true)
  assert.equal(p.timers.size, 0)
})

test('offscreen, background, changed source, seek, end and error release ownership without playing', () => {
  for (const invalidate of [v => { v.inView = false }, v => { v.ownerDocument.hidden = true },
    v => { v.source = '/media/clarity/another.mp4' }, v => { v.seeking = true }, v => { v.currentTime = 7 },
    v => { v.ended = true }, v => { v.error = { code: 2 } }]) {
    const p = player()
    p.enter(); invalidate(p.video); p.advance(600)
    assert.deepEqual(p.changes, [true, false]); assert.equal(p.video.resumeCount, 0)
    assert.equal(p.timers.size, 0)
  }
})

test('new playback sessions and quality changes never inherit an old stall', () => {
  const p = player()
  p.stall(1); p.gate.cancel()
  assert.equal(p.stall(1.5), false)
  p.video.source = '/media/clarity/other.mp4'
  assert.equal(p.stall(2), false)
  p.video.seeking = true
  assert.equal(p.stall(6), false)
  p.video.seeking = false
  assert.equal(p.stall(6.3), false)
})

test('a paused browser that stops fetching returns to native playback and avoids immediate re-entry', () => {
  const p = player()
  p.enter(); p.advance(9500)
  assert.equal(p.gate.holding, true)
  p.advance(500)
  assert.equal(p.video.resumeCount, 1)
  assert.equal(p.stall(0.5), false)
  assert.equal(p.stall(0.8), false)
  assert.equal(p.video.pauseCount, 1)
})

test('very small but continuing downloads cannot hold the player indefinitely', () => {
  const p = player()
  p.enter()
  for (let seconds = 1; seconds <= 36; seconds++) {
    p.buffer([0, 0.34 + 0.02 * seconds]); p.advance(1000)
  }
  assert.equal(p.gate.holding, false)
  assert.equal(p.video.resumeCount, 1)
})
