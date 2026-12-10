import { titleCardSeconds } from './scene-edits.mjs'
import { savedTake, takeCues } from './take.mjs'
import { checkVideo, probeVideo, runCommand } from './ffmpeg.mjs'

// The shortest near-black or near-white picture and the shortest silence that review reports, in seconds.
const BLANK_SECONDS = 0.3
const SILENT_SECONDS = 4

export async function reviewTake({ summary, signal }) {
  signal?.throwIfAborted()
  const take = await savedTake(summary)
  let media
  try {
    media = await probeVideo(take.output, signal)
    checkVideo(media, take, take.audio)
  } catch (error) {
    signal?.throwIfAborted()
    if (!['OUTPUT_MISMATCH', 'COMMAND_FAILED'].includes(error.code)) throw error
    const kind = error.code === 'OUTPUT_MISMATCH' ? 'media-mismatch' : 'decode-error'
    return { output: take.output, duration: media?.duration ?? null, cues: [], findings: [{ kind, message: error.message }] }
  }
  const cues = takeCues(take)
  const findings = []
  const chapters = take.chapters ?? [{ start: 0, end: media.duration }]
  // Allow half a frame for rounding to the frame clock.
  const slack = 0.5 / (take.fps ?? media.fps)
  for (const chapter of chapters) {
    let last = -Infinity
    for (const cue of cues) {
      const owned = cue.scene !== undefined ? cue.scene === chapter.id
        : cue.at >= chapter.start && (cue.at < chapter.end || (chapter === chapters.at(-1) && cue.at === chapter.end))
      if (owned) last = Math.max(last, cue.kind === 'caption' ? cue.at : cue.end ?? cue.at)
    }
    if (chapter.end - last < 1.5) findings.push({ kind: 'short-hold', at: last, end: chapter.end, ...(chapter.id && { scene: chapter.id }) })
    // A title card runs from the chapter start to its content.
    if (chapter.contentStart > chapter.start && typeof chapter.title === 'string') {
      const minimum = titleCardSeconds(chapter.title)
      if (chapter.contentStart - chapter.start < minimum - slack) {
        findings.push({ kind: 'short-title-card', at: chapter.start, end: chapter.contentStart, minimum, ...(chapter.id && { scene: chapter.id }) })
      }
    }
  }
  // FFmpeg 5 and 7 omit custom blackdetect instance names in logs. Tag the dark
  // interval starts on stdout before inverting, so both detectors share one decode.
  // A gray frame after the last one makes a blank picture that runs to the end stop at the movie's end, not at the
  // start of its last frame.
  const blank = `blackdetect=d=${BLANK_SECONDS}:pix_th=0.04`
  const video = `tpad=stop=1:color=gray,${blank},metadata=mode=print:key=lavfi.black_start:file=-,negate,${blank}`
  // A title card is meant to be a plain, silent picture. Report what lies outside the cards, if it is still long enough.
  const cards = chapters.filter(chapter => chapter.contentStart > chapter.start)
  try {
    const { stdout, stderr } = await runCommand('ffmpeg', ['-hide_banner', '-nostats', '-nostdin', '-xerror', '-i', take.output,
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', video, '-af', `silencedetect=n=-40dB:d=${SILENT_SECONDS}`, '-f', 'null', '-'], { signal, maxBuffer: Infinity })
    const darkStarts = new Set(Array.from(stdout.matchAll(/lavfi\.black_start=([\d.]+)/g), match => Number(match[1])))
    for (const match of stderr.matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g)) {
      const at = Number(match[1])
      findings.push(...outsideCards(cards, darkStarts.has(at) ? 'black-screen' : 'white-screen', at, Number(match[2]), BLANK_SECONDS, slack))
    }
    for (const match of stderr.matchAll(/silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/g)) {
      const end = Number(match[1])
      findings.push(...outsideCards(cards, 'silence', Math.max(0, end - Number(match[2])), end, SILENT_SECONDS, slack))
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code !== 'COMMAND_FAILED') throw error
    findings.push({ kind: 'decode-error', message: error.message })
  }
  for (const [index, { start, end, pageUnchanged, scene }] of (take.lines ?? []).entries()) {
    if (pageUnchanged) findings.push({ kind: 'page-unchanged', at: start, end, line: index + 1, ...(scene && { scene }) })
  }
  for (const { start, end, motionFps, longestFreezeMs, scene } of take.choppyScrolls ?? []) {
    findings.push({ kind: 'choppy-scroll', at: start, end, motionFps, longestFreezeMs, ...(scene && { scene }) })
  }
  findings.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  return { output: take.output, duration: media.duration, cues, findings }
}

// The parts of a detected interval outside every title card that last `minimum` seconds, give or take `slack`.
function outsideCards(cards, kind, at, end, minimum, slack) {
  let parts = [[at, end]]
  for (const { start, contentStart } of cards) {
    parts = parts.flatMap(([from, to]) => [[from, Math.min(to, start)], [Math.max(from, contentStart), to]])
      .filter(([from, to]) => to > from)
  }
  return parts.filter(([from, to]) => to - from >= minimum - slack)
    .map(([from, to]) => ({ kind, at: from, end: to }))
}
