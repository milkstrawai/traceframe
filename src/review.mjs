import { titleCardSeconds } from './scene-edits.mjs'
import { savedTake, takeCues } from './take.mjs'
import { checkVideo, probeVideo, runCommand } from './ffmpeg.mjs'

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
  for (const chapter of chapters) {
    let last = -Infinity
    for (const cue of cues) {
      const owned = cue.scene !== undefined ? cue.scene === chapter.id
        : cue.at >= chapter.start && (cue.at < chapter.end || (chapter === chapters.at(-1) && cue.at === chapter.end))
      if (owned) last = Math.max(last, cue.kind === 'caption' ? cue.at : cue.end ?? cue.at)
    }
    if (chapter.end - last < 1.5) findings.push({ kind: 'short-hold', at: last, end: chapter.end, ...(chapter.id && { scene: chapter.id }) })
    // A title card runs from the chapter start to its content. Allow half a frame for rounding to the frame clock.
    if (chapter.contentStart > chapter.start && typeof chapter.title === 'string') {
      const minimum = titleCardSeconds(chapter.title)
      if (chapter.contentStart - chapter.start < minimum - 0.5 / (take.fps ?? media.fps)) {
        findings.push({ kind: 'short-title-card', at: chapter.start, end: chapter.contentStart, minimum, ...(chapter.id && { scene: chapter.id }) })
      }
    }
  }
  // FFmpeg 5 and 7 omit custom blackdetect instance names in logs. Tag the dark
  // interval starts on stdout before inverting, so both detectors share one decode.
  const video = 'blackdetect=d=0.3:pix_th=0.04,metadata=mode=print:key=lavfi.black_start:file=-,negate,blackdetect=d=0.3:pix_th=0.04'
  try {
    const { stdout, stderr } = await runCommand('ffmpeg', ['-hide_banner', '-nostats', '-nostdin', '-xerror', '-i', take.output,
      '-map', '0:v:0', '-map', '0:a:0?', '-vf', video, '-af', 'silencedetect=n=-40dB:d=4', '-f', 'null', '-'], { signal, maxBuffer: Infinity })
    const darkStarts = new Set(Array.from(stdout.matchAll(/lavfi\.black_start=([\d.]+)/g), match => Number(match[1])))
    for (const match of stderr.matchAll(/black_start:([\d.]+) black_end:([\d.]+)/g)) {
      const at = Number(match[1])
      findings.push({ kind: darkStarts.has(at) ? 'black-screen' : 'white-screen', at, end: Number(match[2]) })
    }
    for (const match of stderr.matchAll(/silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/g)) {
      const end = Number(match[1])
      findings.push({ kind: 'silence', at: Math.max(0, end - Number(match[2])), end })
    }
  } catch (error) {
    signal?.throwIfAborted()
    if (error.code !== 'COMMAND_FAILED') throw error
    findings.push({ kind: 'decode-error', message: error.message })
  }
  for (const { start, end, motionFps, longestFreezeMs, scene } of take.choppyScrolls ?? []) {
    findings.push({ kind: 'choppy-scroll', at: start, end, motionFps, longestFreezeMs, ...(scene && { scene }) })
  }
  findings.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  return { output: take.output, duration: media.duration, cues, findings }
}
