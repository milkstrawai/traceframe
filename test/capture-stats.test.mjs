import test from 'node:test'
import assert from 'node:assert/strict'
import { choppyScrolls, createCaptureStats } from '../src/capture-stats.mjs'

test('distinguishes capture timestamp gaps from delayed delivery and reordered frames', () => {
  const stats = createCaptureStats()
  stats.observe(1000, 0)
  stats.observe(1020, 20)
  stats.observe(1040, 90)
  stats.observe(1030, 91)
  stats.observe(1080, 100)
  assert.deepEqual(stats.summary(), {
    framesReceived: 5,
    sourceSpanSeconds: 0.08,
    receivedFps: 50,
    maxFrameGapMs: 40,
    maxDeliveryGapMs: 70,
    outOfOrderFrames: 1,
  })
})

test('a single frame on a static page does not imply a sustained frame rate', () => {
  const stats = createCaptureStats()
  assert.equal(stats.summary().receivedFps, 0)
  stats.observe(1000, 0)
  assert.equal(stats.summary().receivedFps, 0)
  assert.equal(stats.summary().framesReceived, 1)
})

test('the timestamp span includes an older frame delivered after the first frame', () => {
  const stats = createCaptureStats()
  stats.observe(1020, 0)
  stats.observe(1000, 1)
  stats.observe(1040, 20)
  assert.equal(stats.summary().sourceSpanSeconds, 0.04)
  assert.equal(stats.summary().receivedFps, 50)
  assert.equal(stats.summary().outOfOrderFrames, 1)
})

test('scroll counts compare consecutive source JPEGs on the capture clock', (t) => {
  const stats = createCaptureStats()
  const clock = t.mock.method(Date, 'now', () => 1200)
  const finish = stats.beginScroll(1000)
  clock.mock.mockImplementation(() => 1600)
  finish()
  let previous
  for (const [timestamp, picture] of [[1190, 1], [1220, 1], [1300, 2], [1320, 2], [1450, 1], [1600, 3]]) {
    const frame = { timestamp, data: Buffer.from([picture]) }
    stats.observePicture(frame, previous)
    previous = frame
  }
  assert.deepEqual(stats.summary().scrolls, [{ start: 0.2, end: 0.6, changedFrames: 2, changedFps: 5,
    motionSeconds: 0.15, motionFps: 2 / 0.15, longestFreezeMs: 130 }])
})

test('an isolated picture before or after the movement, such as a caret blink, does not lower its rate', (t) => {
  const clock = t.mock.method(Date, 'now', () => 1000)
  const stats = createCaptureStats()
  const finish = stats.beginScroll(1000)
  clock.mock.mockImplementation(() => 2000)
  finish(400)
  // A caret blink 200 ms before a 0.3-second scroll at 60 pictures per second, and another 120 ms after it.
  const times = [1000, ...Array.from({ length: 19 }, (_, i) => 1200 + i * 50 / 3), 1620]
  let previous = { timestamp: 999, data: Buffer.from([0]) }
  for (const [index, timestamp] of times.entries()) {
    const frame = { timestamp, data: Buffer.from([index + 1]) }
    stats.observePicture(frame, previous)
    previous = frame
  }
  const [scroll] = stats.summary().scrolls
  assert.equal(scroll.changedFrames, 21)
  assert.ok(Math.abs(scroll.motionSeconds - 0.3) < 1e-9 && Math.abs(scroll.motionFps - 60) < 1e-9, JSON.stringify(scroll))
  assert.ok(scroll.longestFreezeMs < 17)
  // Evenly spaced pictures of a choppy scroll are all part of the movement.
  const choppy = createCaptureStats()
  clock.mock.mockImplementation(() => 1000)
  const done = choppy.beginScroll(1000)
  clock.mock.mockImplementation(() => 5000)
  done(400)
  previous = { timestamp: 999, data: Buffer.from([0]) }
  for (let index = 0; index < 10; index++) {
    const frame = { timestamp: 1200 + index * 333, data: Buffer.from([index + 1]) }
    choppy.observePicture(frame, previous)
    previous = frame
  }
  assert.equal(choppy.summary().scrolls[0].motionSeconds, 2.997)
})

test('pictures at either end count as movement unless set apart by a quiet gap', (t) => {
  const clock = t.mock.method(Date, 'now', () => 1000)
  const measure = (frames, isChanged = () => true) => {
    clock.mock.mockImplementation(() => 1000)
    const stats = createCaptureStats()
    const finish = stats.beginScroll(1000)
    clock.mock.mockImplementation(() => 3000)
    finish(800)
    let previous = { timestamp: 999, data: Buffer.from([0]) }
    for (const [index, timestamp] of frames.entries()) {
      const frame = { timestamp, data: isChanged(index) ? Buffer.from([index + 1]) : previous.data }
      stats.observePicture(frame, previous)
      previous = frame
    }
    return stats.summary().scrolls[0]
  }
  const smooth = Array.from({ length: 31 }, (_, i) => 1250 + i * 50 / 3)
  // A frame 33 ms before the rest, as Chromium's 1-1-2 cadence gives, is part of the movement.
  assert.ok(Math.abs(measure([1250 - 100 / 3, ...smooth]).motionSeconds - (0.5 + 1 / 30)) < 1e-9)
  // A chart drawn after 350 ms of work once the scroll stops is not, so the smooth scroll is not flagged.
  const chart = measure([...smooth, 1750 + 350, 1750 + 367])
  assert.ok(Math.abs(chart.motionSeconds - 0.5) < 1e-9 && chart.longestFreezeMs < 17, JSON.stringify(chart))
  assert.deepEqual(choppyScrolls([chart], { fps: 60, scale: 2 }), [])
  // A caret blink 0.5 s after the scroll stops is not, though identical frames kept arriving for 0.1 s as it settled.
  const settled = [...smooth, 1767, 1783, 1817, 1850]
  const caret = measure([...settled, 2250], index => index < smooth.length || index === settled.length)
  assert.ok(Math.abs(caret.motionSeconds - 0.5) < 1e-9 && caret.longestFreezeMs < 17, JSON.stringify(caret))
  // A stall of 350 ms after nine smooth pictures is part of the movement, and flagged.
  const stalled = measure([...smooth.slice(0, 9), ...smooth.slice(9).map(time => time + 350)])
  assert.ok(Math.abs(stalled.longestFreezeMs - (350 + 50 / 3)) < 1e-9)
  assert.equal(choppyScrolls([stalled], { fps: 60, scale: 2 }).length, 1)
  // The same stall after the first picture reads as a late start and is left out.
  assert.ok(measure([smooth[0], ...smooth.slice(1).map(time => time + 350)]).longestFreezeMs < 17)
  // Choppy all through: three pictures, then a 260 ms stall, six times. With no longer run, every picture counts.
  const bursty = measure(Array.from({ length: 18 }, (_, i) => 1200 + Math.floor(i / 3) * 293 + (i % 3) * 50 / 3))
  assert.ok(bursty.motionSeconds > 1.4 && bursty.longestFreezeMs > 250, JSON.stringify(bursty))
  assert.equal(choppyScrolls([bursty], { fps: 60, scale: 2 }).length, 1)
  // A slow scroll at 4 pictures per second stays whole, though identical frames arrive at 60 per second as it settles.
  const slow = measure([1200, 1450, 1700, 1950, 2200, 2217, 2233, 2250, 2267], index => index < 5)
  assert.ok(Math.abs(slow.motionSeconds - 1) < 1e-9 && Math.abs(slow.motionFps - 4) < 1e-9, JSON.stringify(slow))
  // At most one picture before the movement is left out, and any short runs after it; a longer run counts.
  const end = smooth.at(-1)
  const lead = count => measure([...Array.from({ length: count }, (_, i) => 1000 + i * 50 / 3), ...smooth]).motionSeconds
  assert.ok(Math.abs(lead(1) - 0.5) < 1e-9 && lead(2) > 0.7, `${lead(1)} ${lead(2)}`)
  const trail = extra => measure([...smooth, ...extra]).motionSeconds
  assert.ok(Math.abs(trail([end + 300, end + 317, end + 333]) - 0.5) < 1e-9)
  assert.ok(Math.abs(trail([end + 300, end + 317, end + 600, end + 617, end + 900]) - 0.5) < 1e-9)
  assert.ok(trail([end + 300, end + 317, end + 333, end + 350]) > 0.8)
  // A gap of 4 typical frame gaps with no frame sets a picture apart; 2 or 2.5 do not.
  assert.ok(Math.abs(measure([1250 - 125 / 3, ...smooth]).motionSeconds - (0.5 + 1 / 24)) < 1e-9)
  assert.ok(Math.abs(trail([end + 200 / 3]) - 0.5) < 1e-9)
  // One new picture, then a plain area for 0.2 s with frames still arriving, then movement again.
  const plain = measure(Array.from({ length: 19 }, (_, i) => 1200 + i * 50 / 3), index => index === 0 || index >= 12)
  assert.ok(Math.abs(plain.motionSeconds - 0.3) < 1e-9 && Math.abs(plain.motionFps - 60) < 1e-6, JSON.stringify(plain))
})

test('scrolling across a plain area still counts every delivered frame', (t) => {
  const clock = t.mock.method(Date, 'now', () => 1000)
  const stats = createCaptureStats()
  const finish = stats.beginScroll(1000)
  clock.mock.mockImplementation(() => 3000)
  finish(2000)
  // One second of frames at 60 per second. The middle half crosses a blank section, so its pictures repeat.
  let previous = { timestamp: 999, data: Buffer.from([0]) }
  for (let index = 0; index <= 60; index++) {
    const blank = index > 15 && index < 45
    const frame = { timestamp: 1200 + index * 50 / 3, data: Buffer.from([blank ? 255 : index + 1]) }
    stats.observePicture(frame, previous)
    previous = frame
  }
  const [scroll] = stats.summary().scrolls
  assert.equal(scroll.changedFrames, 33)
  assert.ok(Math.abs(scroll.motionFps - 60) < 1e-6 && scroll.longestFreezeMs < 17, JSON.stringify(scroll))
  assert.deepEqual(choppyScrolls([scroll], { fps: 60, scale: 2 }), [])
})

test('a scroll counts as choppy only when it moved far and fast enough to judge', () => {
  const scroll = { start: 1, end: 2, distance: 600, motionSeconds: 0.8, motionFps: 27, longestFreezeMs: 50 }
  const standard = { fps: 60, scale: 2 }
  assert.deepEqual(choppyScrolls([scroll], standard), [{ start: 1, end: 2, motionFps: 27, longestFreezeMs: 50 }])
  // GPU scrolls in the study kept 57–60 pictures per second; 45 is the lowest that passes at 60 FPS.
  assert.deepEqual(choppyScrolls([{ ...scroll, motionFps: 57 }, { ...scroll, motionFps: 45 }], standard), [])
  // A stall inside the movement is choppy even when the average rate is high, as at 30 FPS from a 60 Hz capture.
  assert.equal(choppyScrolls([{ ...scroll, motionFps: 55, longestFreezeMs: 250 }], standard).length, 1)
  assert.equal(choppyScrolls([{ ...scroll, motionFps: 26, longestFreezeMs: 633 }], { fps: 30, scale: 2 }).length, 1)
  assert.deepEqual(choppyScrolls([{ ...scroll, motionFps: 55, longestFreezeMs: 249 }], standard), [])
  assert.deepEqual(choppyScrolls([{ ...scroll, motionFps: 27 }], { fps: 30, scale: 2 }), [])
  assert.equal(choppyScrolls([{ ...scroll, motionFps: 20 }], { fps: 30, scale: 2 }).length, 1)
  for (const unjudged of [
    { distance: undefined },
    { motionSeconds: 0.2 },
    { distance: 25 },
    // A slow timed scroll: under 2 device pixels per output frame repeats pictures by design.
    { distance: 50, motionSeconds: 1 },
  ]) assert.deepEqual(choppyScrolls([{ ...scroll, ...unjudged }], standard), [], JSON.stringify(unjudged))
  assert.deepEqual(choppyScrolls(undefined, standard), [])
})
