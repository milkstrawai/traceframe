// A scroll is choppy when, while it moves, Chromium delivers frames at less than this share of the output rate.
// From the 11-17 study takes: GPU scrolls kept 57–60 of 60 pictures per second, software rendering 26–28.
// Delivered frames rather than changed pictures, because scrolling across a plain area still delivers a frame
// for every step, each identical to the one before.
const SMOOTH_SHARE = 0.75
// Or when no frame arrived for this long while it moved. Study scrolls paused for at most 33 ms on the GPU,
// 67 ms in software and 150–167 ms on a page deliberately expensive to paint.
export const STALL_MS = 250
// Too short or too slow to judge: under 0.25 s of movement, under 60 device pixels, or under 2 device
// pixels per output frame, where repeated pictures are expected.
const MIN_MOTION_SECONDS = 0.25
const MIN_DEVICE_PIXELS = 60
const MIN_PIXELS_PER_FRAME = 2
// A quiet stretch, with no frame delivered for more than this many typical frame gaps, splits a scroll's new
// pictures into runs. The movement spans the runs of more than MOVING_RUN_PICTURES. At most LEAD_PICTURES before
// them, such as a caret blink just as the scroll starts, and any shorter runs after them, such as a chart drawn or a
// clock ticking while Traceframe checks that the page has stopped, are left out. Frames alone cannot tell those from
// a stall right after the first step or among the last few pictures, so such a stall is not counted. Without a
// longer run, every picture counts.
const EDGE_GAP_FACTOR = 3
const MOVING_RUN_PICTURES = 3
const LEAD_PICTURES = 1

// Delivery cadence includes all received frames. Scroll measurements use the frames
// the writer actually kept, after reordering and before constant-rate export.
export function createCaptureStats() {
  let framesReceived = 0, earliestTimestamp, latestTimestamp, lastDelivery
  let maxFrameGapMs = 0, maxDeliveryGapMs = 0, outOfOrderFrames = 0
  const scrolls = []
  return {
    beginScroll(clock) {
      const interval = { start: Date.now(), end: Infinity, clock, changed: [], frames: [], distance: undefined }
      scrolls.push(interval)
      // `distance` is how far the target moved on screen, in CSS pixels, when known.
      return (distance) => { interval.end = Date.now(); interval.distance = distance }
    },
    observePicture(frame, previous) {
      if (!previous || frame.timestamp <= previous.timestamp) return
      for (const scroll of scrolls) {
        if (frame.timestamp < scroll.start || frame.timestamp >= scroll.end) continue
        scroll.frames.push(frame.timestamp)
        if (!frame.data.equals(previous.data)) scroll.changed.push(frame.timestamp)
      }
    },
    observe(timestamp, delivery) {
      if (framesReceived === 0) earliestTimestamp = latestTimestamp = timestamp
      else {
        earliestTimestamp = Math.min(earliestTimestamp, timestamp)
        if (timestamp < latestTimestamp) outOfOrderFrames++
        else {
          maxFrameGapMs = Math.max(maxFrameGapMs, timestamp - latestTimestamp)
          latestTimestamp = timestamp
        }
        maxDeliveryGapMs = Math.max(maxDeliveryGapMs, delivery - lastDelivery)
      }
      lastDelivery = delivery
      framesReceived++
    },
    summary() {
      const sourceSpanSeconds = framesReceived > 1 ? (latestTimestamp - earliestTimestamp) / 1000 : 0
      return {
        framesReceived,
        sourceSpanSeconds,
        receivedFps: sourceSpanSeconds > 0 ? (framesReceived - 1) / sourceSpanSeconds : 0,
        maxFrameGapMs,
        maxDeliveryGapMs,
        outOfOrderFrames,
        ...(scrolls.length && { scrolls: scrolls.map(({ start, end, clock, changed, frames, distance }) => ({
          start: (start - clock) / 1000, end: (end - clock) / 1000, changedFrames: changed.length,
          changedFps: end > start ? 1000 * changed.length / (end - start) : 0,
          ...(distance !== undefined && { distance: Math.round(distance) }),
          ...motion(changed, frames),
        })) }),
      }
    },
  }
}

// Movement runs from the first new picture to the last, leaving out short runs set apart at either end. That excludes
// the wait before the page moves and Traceframe's checks after it stops. Its rate and longest wait come from
// every frame delivered in between.
function motion(changed, frames) {
  const still = { motionSeconds: 0, motionFps: 0, longestFreezeMs: 0 }
  if (changed.length < 2) return still
  // The typical gap between frames, from the first new picture to the last; the identical frames Chromium sends as
  // the page settles would make a slow scroll look split.
  const between = frames.filter(time => time >= changed[0] && time <= changed.at(-1))
  const gaps = between.slice(1).map((time, index) => time - between[index]).sort((a, b) => a - b)
  const typical = gaps[Math.floor((gaps.length - 1) / 2)]
  // Chromium keeps sending a few identical frames as a scroll settles, so look for the longest wait between
  // delivered frames from one new picture to the next. Across a plain area, frames keep arriving.
  const runs = [[changed[0]]]
  let frame = frames.indexOf(changed[0])
  for (let index = 1; index < changed.length; index++) {
    let wait = 0
    for (; frames[frame] < changed[index]; frame++) wait = Math.max(wait, frames[frame + 1] - frames[frame])
    if (wait > EDGE_GAP_FACTOR * typical) runs.push([changed[index]])
    else runs.at(-1).push(changed[index])
  }
  const long = runs.filter(run => run.length > MOVING_RUN_PICTURES)
  const before = long.length ? changed.indexOf(long[0][0]) : 0
  const start = changed[before <= LEAD_PICTURES ? before : 0]
  const end = long.length ? long.at(-1).at(-1) : changed.at(-1)
  if (end === start) return still
  const moving = frames.filter(time => time >= start && time <= end)
  const motionSeconds = (end - start) / 1000
  let longestFreezeMs = 0
  for (let index = 1; index < moving.length; index++) longestFreezeMs = Math.max(longestFreezeMs, moving[index] - moving[index - 1])
  return { motionSeconds, motionFps: (moving.length - 1) / motionSeconds, longestFreezeMs }
}

// The measured scrolls that moved far and fast enough to judge, but while moving received frames at less than
// SMOOTH_SHARE of the output rate, or none for STALL_MS.
export function choppyScrolls(scrolls = [], { fps, scale }) {
  return scrolls.filter(({ distance, motionSeconds, motionFps, longestFreezeMs }) => {
    if (distance === undefined || motionSeconds < MIN_MOTION_SECONDS) return false
    const pixels = distance * scale
    if (pixels < MIN_DEVICE_PIXELS || pixels / (motionSeconds * fps) < MIN_PIXELS_PER_FRAME) return false
    return motionFps < SMOOTH_SHARE * fps || longestFreezeMs >= STALL_MS
  }).map(({ start, end, motionFps, longestFreezeMs }) => ({
    start: round(start, 3), end: round(end, 3), motionFps: round(motionFps, 1), longestFreezeMs: Math.round(longestFreezeMs),
  }))
}

function round(value, digits) {
  return Math.round(value * 10 ** digits) / 10 ** digits
}
