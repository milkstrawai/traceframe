import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { titleCardSeconds } from './scene-edits.mjs'
import { savedTake, takeCues } from './take.mjs'
import { checkVideo, probeVideo, runCommand } from './ffmpeg.mjs'

// The shortest near-black or near-white picture and the shortest silence that review reports, in seconds.
const BLANK_SECONDS = 0.3
const SILENT_SECONDS = 4
// A flash: from 2 frames to this many seconds whose near-white or near-black share of the picture rises at least
// FLASH_JUMP points above that of the frame before them, and then falls at least FLASH_JUMP points below their highest,
// such as a dark page that shows white between pages. The fall can take several frames, and the page may settle
// somewhere else after it.
const FLASH_SECONDS = 1
const FLASH_JUMP = 50
// Measured on a copy that fits in 320×240 pixels, which costs little beside decoding. Each of its pixels averages those
// it replaces, about 4×4 CSS pixels of a page 1280 wide at either scale, so a 1-pixel line still shows and a blinking
// caret barely does. A pixel is near black below 25 of 255 in video range, where blackdetect's 4% and blackframe's
// threshold both cut, and near white when inverted.
// - Blank pictures: at least 99.8% near black or near white, so a sparse page is not blank. FFmpeg 5 and 7 omit custom
//   blackdetect instance names in logs, so the dark ones' starts are written down before inverting. A gray frame after
//   the last one makes a blank picture that runs to the end stop at the movie's end, not at the start of its last
//   frame.
// - Each frame's share of near-black and near-white pixels, in whole percent, for flashes.
// - The frames that visibly changed from the last one that did.
// Each goes to its own file: outputs to one stream interleave.
const BLANK = `blackdetect=d=${BLANK_SECONDS}:pix_th=0.04:pic_th=0.998`
const SHARE = 'blackframe=amount=0:threshold=25'
const MEASURE = [
  'scale=320:240:force_original_aspect_ratio=decrease:force_divisible_by=2:flags=area', 'tpad=stop=1:color=gray',
  BLANK, 'metadata=mode=print:key=lavfi.black_start:file=dark-starts.txt',
  SHARE, 'metadata=mode=print:key=lavfi.blackframe.pblack:file=dark.txt',
  'negate', BLANK, SHARE, 'metadata=mode=print:key=lavfi.blackframe.pblack:file=light.txt',
  'mpdecimate', 'metadata=mode=print:key=lavfi.blackframe.pblack:file=changed.txt',
].join(',')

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
  const fps = take.fps ?? media.fps
  const slack = 0.5 / fps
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
  // A title card is meant to be a plain, silent picture. Report what lies outside the cards, if it is still long enough.
  const cards = chapters.filter(chapter => chapter.contentStart > chapter.start)
  const scratch = await mkdtemp(join(tmpdir(), 'traceframe-review-'))
  try {
    const { stderr } = await runCommand('ffmpeg', ['-hide_banner', '-nostats', '-nostdin', '-xerror', '-i', take.output,
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', MEASURE, '-af', `silencedetect=n=-40dB:d=${SILENT_SECONDS}`, '-f', 'null', '-'], { cwd: scratch, signal, maxBuffer: Infinity })
    const read = name => readFile(join(scratch, name), 'utf8')
    const darkStarts = new Set(Array.from((await read('dark-starts.txt')).matchAll(/lavfi\.black_start=([\d.]+)/g), match => Number(match[1])))
    const screens = Array.from(stderr.matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g), match => {
      const at = Number(match[1])
      return outsideCards(cards, darkStarts.has(at) ? 'black-screen' : 'white-screen', at, Number(match[2]), BLANK_SECONDS, slack)
    }).flat()
    findings.push(...screens)
    // Without the gray frame added after the last. FFmpeg 5 and 6 print its time to 6 significant digits.
    const [dark, light, changed] = await Promise.all(['dark.txt', 'light.txt', 'changed.txt'].map(async name =>
      Array.from((await read(name)).matchAll(/pts_time:(\S+)\s+lavfi\.blackframe\.pblack=(\d+)/g), match => ({ at: Number(match[1]), share: Number(match[2]) }))
        .filter(({ at }) => at < media.duration - slack)))
    for (const [tone, frames] of [['black', dark], ['white', light]]) {
      // A flash already reported as a blank picture is left out.
      for (const [at, end] of flashes(frames, fps)) {
        if (!screens.some(screen => screen.kind === `${tone}-screen` && screen.at < end && at < screen.end)) {
          findings.push(...outsideCards(cards, `${tone}-flash`, at, end, 2 / fps, slack))
        }
      }
    }
    // Silence counts only while the picture also stays still: a flow may type or point without narration.
    for (const match of stderr.matchAll(/silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/g)) {
      const end = Number(match[1]), from = Math.max(0, end - Number(match[2]))
      const bounds = [from, ...changed.map(({ at }) => at).filter(at => at > from && at < end), end]
      for (let index = 1; index < bounds.length; index++) findings.push(...outsideCards(cards, 'silence', bounds[index - 1], bounds[index], SILENT_SECONDS, slack))
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code !== 'COMMAND_FAILED') throw error
    findings.push({ kind: 'decode-error', message: error.message })
  } finally {
    await rm(scratch, { recursive: true, force: true })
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

// The flashes in `frames` ({ at, share } in time order, `fps` a second), [at, end] in seconds.
export function flashes(frames, fps) {
  const found = []
  for (let first = 1; first < frames.length; first++) {
    const before = frames[first - 1].share
    let high = frames[first].share
    if (high - before < FLASH_JUMP) continue
    for (let next = first + 1; next < frames.length && next - first <= FLASH_SECONDS * fps; next++) {
      const { share } = frames[next]
      if (high - share >= FLASH_JUMP) {
        if (next - first >= 2) {
          found.push([frames[first].at, frames[next].at])
          first = next - 1
          break
        }
        // One bright frame is no flash by itself: the rest of the run is measured from here.
        high = share
      }
      if (share - before < FLASH_JUMP) break
      high = Math.max(high, share)
    }
  }
  return found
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
