import { TraceframeError } from './errors.mjs'

// Reading time for a title card: about 12 characters per second and at least 2.5 seconds, as the recording
// guide advises for captions. Rounded up to a tenth of a second, a whole number of frames at 30 and 60 FPS.
// Characters are counted as the reader sees them, so combining marks such as Arabic vowel signs add no time.
export function titleCardSeconds(title) {
  const characters = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(title.trim())].length
  return Math.ceil(Math.max(2.5, characters / 12) * 10) / 10
}

export function checkScene(condition, message) {
  if (!condition) throw new TraceframeError(message, { code: 'INVALID_SCENE' })
}

export function checkEdits({ cuts = [], endHold = 0 }, where) {
  checkScene(Number.isFinite(endHold) && endHold >= 0, `${where} endHold must be a nonnegative number of seconds.`)
  checkScene(Array.isArray(cuts) && cuts.every(cut => Array.isArray(cut) && cut.length === 2),
    `${where} cuts must be an array of [from, to] pairs.`)
}

// A saved movie can carry several messages. Preserve their wording and order across imports.
export function mergeGraphicsAdvice(reports) {
  const messages = reports.flatMap(report =>
    typeof report?.advice === 'string' ? report.advice.split(/\r?\n/).filter(Boolean) : [])
  return [...new Set(messages)].join('\n')
}

// Keep both the authored cut (which cues belong to it) and its representable video
// interval. Choose the nearest frame boundary that preserves adjacent speech.
export function planScene(scene, take, firstFrame) {
  const checkCut = (condition, message) => checkScene(condition, `Scene "${scene.id}": ${message}`)
  const { fps, duration, marks = [], lines = [], captions = [] } = take
  const total = Math.round(duration * fps)
  const titleFrames = scene.card ? Math.max(1, Math.round((scene.card.duration ?? titleCardSeconds(scene.title)) * fps)) : 0
  const holdFrames = Math.round((scene.endHold ?? 0) * fps)
  const cuts = (scene.cuts ?? []).map(pair => pair.map(seconds)).sort((a, b) => a[0] - b[0])
  const ranges = []
  let cursor = 0
  let output = firstFrame + titleFrames
  const splice = new Map()
  for (const [i, [start, end]] of cuts.entries()) {
    checkCut(start < end && (!i || start >= cuts[i - 1][1]), 'Cuts must be nonoverlapping and at least one frame long.')
    const startTick = tick(start), endTick = tick(end)
    let from = Math.round(startTick), to = Math.round(endTick)
    for (const line of lines) {
      const speechStart = tick(line.start), speechEnd = tick(line.end)
      if (speechEnd <= startTick) from = Math.max(from, Math.ceil(speechEnd))
      else if (speechStart >= endTick) to = Math.min(to, Math.floor(speechStart))
      else {
        checkCut(speechStart >= startTick && speechEnd <= endTick, 'A cut splits a narration line. Move the cut outside the spoken interval.')
        from = Math.min(from, Math.floor(speechStart))
        to = Math.max(to, Math.ceil(speechEnd))
      }
    }
    checkCut(lines.every(line => tick(line.start) < startTick || tick(line.end) > endTick || (tick(line.start) >= from && tick(line.end) <= to)),
      'A cut splits a narration line. Move the cut outside the spoken interval.')
    checkCut(from >= cursor && from < to, 'Cuts must be nonoverlapping and at least one frame long.')
    keep(cursor, from)
    splice.set(end, output / fps)
    cursor = to
  }
  keep(cursor, total)
  checkCut(ranges.length, 'A scene must keep at least one frame.')
  const endFrame = output + holdFrames
  const parts = [...ranges]
  if (titleFrames) parts.unshift({ kind: 'card', startFrame: firstFrame, endFrame: firstFrame + titleFrames })
  if (holdFrames) parts.push({ kind: 'hold', from: ranges.at(-1).to - 1, startFrame: output, endFrame })
  const chapter = { id: scene.id, title: scene.title, start: firstFrame / fps, contentStart: (firstFrame + titleFrames) / fps,
    end: endFrame / fps, take: take.output, ...chapterGraphics() }
  const keptMarks = marks.filter(mark => !cuts.some(([from, to]) => mark.at >= from && mark.at < to))
    .map(mark => ({ ...mark, scene: scene.id, at: splice.get(mark.at) ?? mapped(mark.at) }))
  const keptLines = []
  for (const line of lines) {
    if (cuts.some(([from, to]) => tick(line.start) >= tick(from) && tick(line.end) <= tick(to))) continue
    checkCut(ranges.some(({ from, to }) => (from === 0 || tick(line.start) >= from) && (to === total || tick(line.end) <= to)),
      'A cut splits a narration line. Move the cut outside the spoken interval.')
    const end = mapped(line.end)
    keptLines.push({ ...line, scene: scene.id, start: mapped(line.start), end,
      overrun: mapped(line.end + (line.overrun ?? 0)) - end,
      ...(line.click && { click: { ...line.click, at: mapped(line.click.at) } }) })
  }
  const keptCaptions = []
  const lastPicture = (ranges.at(-1).to - 1) / fps
  for (const caption of captions) {
    const start = mapped(caption.start)
    const held = holdFrames > 0 && caption.start <= lastPicture && lastPicture <= caption.end
    const end = held ? chapter.end : mapped(caption.end)
    if (start < end) keptCaptions.push({ ...caption, scene: scene.id, start, end })
  }
  // A choppy scroll moves onto the assembled timeline unless a cut removes all of it.
  const keptChoppy = (take.choppyScrolls ?? []).filter(scroll => !cuts.some(([from, to]) => scroll.start >= from && scroll.end <= to))
    .map(scroll => ({ ...scroll, scene: scene.id, start: mapped(scroll.start), end: mapped(scroll.end) }))
    // A scroll that only grazes a cut can leave a stub shorter than a frame.
    .filter(scroll => scroll.end - scroll.start > 1 / fps - 1e-9)
  return { total, parts, firstFrame, endFrame, chapter, marks: keptMarks, lines: keptLines, captions: keptCaptions, choppyScrolls: keptChoppy }

  function chapterGraphics() {
    // Only a movie can mix renderers. Keep the affected intervals on the edited timeline so a later
    // import can cut them again. A title card uses none of the take's frames.
    const warnings = take.chapters?.flatMap(({ start, contentStart = start, end, graphics, graphicsRanges }) =>
      graphicsRanges ?? (graphics?.advice ? [{ start: contentStart, end, advice: graphics.advice }] : []))
    if (!warnings?.length) return take.graphics && { graphics: take.graphics }
    const graphicsRanges = []
    for (const warning of warnings) {
      const start = Math.round(mapped(warning.start) * fps)
      const end = Math.round(mapped(warning.end) * fps)
      if (start >= end) continue
      // A hold repeats the last kept frame.
      graphicsRanges.push({ start: start / fps, end: (end === output ? endFrame : end) / fps, advice: warning.advice })
    }
    const advice = mergeGraphicsAdvice(graphicsRanges)
    return advice && { graphics: { advice }, graphicsRanges }
  }

  function seconds(value) {
    if (typeof value === 'string') {
      const matches = marks.filter(mark => mark.name === value)
      checkCut(matches.length === 1, 'A cut must name exactly one mark: ' + value)
      value = matches[0].at
    }
    checkCut(Number.isFinite(value) && value >= 0 && value <= duration, 'Cut endpoints must be seconds within the take or names of marks.')
    return value
  }
  function tick(at) {
    if (at === duration) return total
    const value = at * fps, nearest = Math.round(value)
    return Math.abs(value - nearest) <= Number.EPSILON * value ? nearest : value
  }
  function keep(from, to) {
    if (to <= from) return
    ranges.push({ kind: 'take', from, to, startFrame: output, endFrame: output + (to - from) })
    output += to - from
  }
  function mapped(at) {
    for (const range of ranges) {
      if (at < range.to / fps) return range.startFrame / fps + Math.max(0, at - range.from / fps)
    }
    return output / fps
  }
}

// x264 delays decoding to reorder frames only once it has three, so a shorter encoded piece would start on a
// different clock from the copied pictures around it.
const MIN_ENCODED_FRAMES = 3

// The frames of a take where its video can be split and copied: each keyframe that everything before it in decoding
// order is shown before, as at the start of a closed group of pictures, and the end. `packets` gives each packet's
// frame number in decoding order and whether it is a keyframe, which x264 sets only where decoding can start afresh.
// A take whose packets are not frames 0 to `total` - 1, once each, has none.
export function copyPoints(packets, total) {
  const frames = packets.map(({ frame }) => frame).sort((a, b) => a - b)
  if (frames.length !== total || frames.some((frame, index) => frame !== index)) return []
  const points = []
  let latest = -1
  for (const [index, { frame, key }] of packets.entries()) {
    if (key && frame === index && latest === index - 1) points.push(index)
    latest = Math.max(latest, frame)
  }
  return [...points, total]
}

// Frames `from` to `to` of a take as pieces to copy or encode. Copy the whole groups of pictures between copy
// points, and encode only the frames from either end to the nearest one.
export function copyPlan(from, to, points) {
  const first = points.find(point => point === from || point >= from + MIN_ENCODED_FRAMES) ?? Infinity
  const last = points.findLast(point => point === to || point <= to - MIN_ENCODED_FRAMES) ?? -Infinity
  if (!(first < last)) return [{ from, to, copy: false }]
  return [
    ...(from < first ? [{ from, to: first, copy: false }] : []),
    { from: first, to: last, copy: true },
    ...(last < to ? [{ from: last, to, copy: false }] : []),
  ]
}
