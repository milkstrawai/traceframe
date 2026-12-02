import test from 'node:test'
import assert from 'node:assert/strict'
import { createCaptureStats } from '../src/capture-stats.mjs'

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
  assert.deepEqual(stats.summary().scrolls, [{ start: 0.2, end: 0.6, changedFrames: 2, changedFps: 5 }])
})
