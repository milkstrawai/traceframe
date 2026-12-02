// Delivery cadence includes all received frames. Scroll measurements use the frames
// the writer actually kept, after reordering and before constant-rate export.
export function createCaptureStats() {
  let framesReceived = 0, earliestTimestamp, latestTimestamp, lastDelivery
  let maxFrameGapMs = 0, maxDeliveryGapMs = 0, outOfOrderFrames = 0
  const scrolls = []
  return {
    beginScroll(clock) {
      const interval = { start: Date.now(), end: Infinity, clock, changed: 0 }
      scrolls.push(interval)
      return () => { interval.end = Date.now() }
    },
    observePicture(frame, previous) {
      if (!previous || frame.timestamp <= previous.timestamp) return
      for (const scroll of scrolls) {
        if (frame.timestamp >= scroll.start && frame.timestamp < scroll.end && !frame.data.equals(previous.data)) scroll.changed++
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
        ...(scrolls.length && { scrolls: scrolls.map(({ start, end, clock, changed }) => ({
          start: (start - clock) / 1000, end: (end - clock) / 1000, changedFrames: changed,
          changedFps: end > start ? 1000 * changed / (end - start) : 0,
        })) }),
      }
    },
  }
}
