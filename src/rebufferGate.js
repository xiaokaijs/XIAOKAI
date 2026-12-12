const repeatWindowMs = 12000
const noGrowthMs = 10000
const maxHoldMs = 36000
const frameTolerance = 0.05

// A later, disjoint range (for example after a seek) cannot play the current shot.
function contiguousEnd(video) {
  const head = video.currentTime
  const ranges = video.buffered
  for (let i = 0; i < ranges.length; i++) {
    if (ranges.start(i) <= head + 0.001 && ranges.end(i) >= head) return ranges.end(i)
  }
  return head
}

function desiredLead(remaining, speed, arrivalRate, initialLead) {
  // Arrival rate is playable media seconds per real second. A short clip can
  // finish in one run when its buffer covers what the connection cannot deliver
  // during playback. Cap that wait for long films or an extremely slow link.
  const deficit = remaining * Math.max(0, 1 - arrivalRate / speed) + 0.5 * speed
  const withinWaitBudget = initialLead + 20 * arrivalRate
  return Math.min(remaining, Math.max(2.5 * speed, Math.min(12 * speed, deficit, withinWaitBudget)))
}

// Wire playing()/waiting() to the native events, forwarding only genuine
// playback waits. eligible() must remain true while paused by this gate.
// cancel() on explicit pause, seeking, source/visibility changes or teardown.
// resumeNow() lets an explicit click play immediately on its gesture stack.
export function createRebufferGate(video, {
  eligible, onHoldChange, resume, now = () => performance.now(), timers = globalThis.window ?? globalThis,
}) {
  let armedSource = null
  let lastWait = null
  let hold = null
  let timer = null
  let nativeUntil = 0
  const source = () => video.getAttribute('src') || video.currentSrc
  const speed = () => video.playbackRate ?? 1
  const usable = () => eligible() && !video.ownerDocument?.hidden && !video.seeking && !video.ended && !video.error &&
    Number.isFinite(video.currentTime) && Number.isFinite(video.duration) && video.duration > video.currentTime &&
    Number.isFinite(speed()) && speed() > 0

  function cancel() {
    armedSource = null
    lastWait = null
    nativeUntil = 0
    if (timer !== null) timers.clearTimeout(timer)
    timer = null
    if (hold) {
      hold = null
      onHoldChange(false)
    }
  }

  function resumeNow() {
    if (!hold) return false
    const heldSource = hold.source
    cancel()
    if (usable() && source() === heldSource && video.paused) resume()
    return true
  }

  function poll() {
    timer = null
    if (!hold) return
    if (!usable() || source() !== hold.source || !video.paused || Math.abs(video.currentTime - hold.head) > frameTolerance) {
      cancel()
      return
    }
    const time = now()
    const end = contiguousEnd(video)
    const elapsed = time - hold.started
    if (end > hold.lastEnd + 0.015) {
      hold.lastEnd = end
      hold.lastGrowth = time
    }
    const remaining = video.duration - video.currentTime
    const rate = elapsed >= 1200 && end > hold.initialEnd ? (end - hold.initialEnd) * 1000 / elapsed : hold.rate
    const target = desiredLead(remaining, speed(), rate, hold.initialEnd - hold.head)
    if (video.readyState >= 2 && end - video.currentTime + frameTolerance >= target) {
      resumeNow()
      return
    }
    // preload=auto is a hint. A browser can suspend fetches while paused, so
    // hand control back to its native pending play request if progress stops.
    if (time - hold.lastGrowth >= noGrowthMs || elapsed >= maxHoldMs) {
      resumeNow()
      nativeUntil = time + repeatWindowMs
      return
    }
    timer = timers.setTimeout(poll, 500)
  }

  function playing() {
    if (hold) return
    armedSource = usable() && !video.paused ? source() : null
    if (lastWait?.source !== armedSource) lastWait = null
  }

  function waiting() {
    if (hold) return true
    if (!armedSource || !usable() || video.paused || video.readyState >= 3 || armedSource !== source()) return false
    const sample = { source: armedSource, time: now(), head: video.currentTime, end: contiguousEnd(video) }
    armedSource = null // duplicate waiting events without a new playing event are one interruption
    const previous = lastWait && sample.head >= lastWait.head - frameTolerance ? lastWait : null
    if (previous && sample.head <= previous.head + 0.015) return false
    lastWait = sample
    if (!previous || sample.time < nativeUntil || sample.time - previous.time > repeatWindowMs ||
        sample.time <= previous.time) return false
    const rate = Math.max(0, sample.end - previous.end) * 1000 / (sample.time - previous.time)
    const ahead = sample.end - sample.head
    if (ahead + frameTolerance >= desiredLead(video.duration - sample.head, speed(), rate, ahead)) return false

    hold = { source: sample.source, started: sample.time, head: sample.head, initialEnd: sample.end,
      lastEnd: sample.end, lastGrowth: sample.time, rate }
    onHoldChange(true)
    if (hold) {
      video.preload = 'auto'
      video.pause()
      if (hold) timer = timers.setTimeout(poll, 500)
    }
    return true
  }

  return { get holding() { return hold !== null }, playing, waiting, cancel, resumeNow }
}
