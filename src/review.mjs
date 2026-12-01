import { savedTake } from './scenes.mjs'
import { runCommand } from './ffmpeg.mjs'

export async function reviewTake({ summary, signal }) {
  signal?.throwIfAborted()
  const take = await savedTake(summary)
  const cues = []
  for (const [index, line] of (take.lines ?? []).entries()) {
    cues.push({ kind: 'line', number: index + 1, text: line.text, at: line.start, end: line.end })
    if (line.click) cues.push({ kind: 'click', number: index + 1, text: line.click.word, at: line.click.at })
  }
  for (const [index, caption] of (take.captions ?? []).entries()) {
    cues.push({ kind: 'caption', number: index + 1, text: caption.text, at: caption.start, end: caption.end })
  }
  for (const [index, mark] of (take.marks ?? []).entries()) {
    cues.push({ kind: 'mark', number: index + 1, text: mark.name, at: mark.at })
  }
  cues.sort((a, b) => a.at - b.at)
  const findings = []
  const chapters = take.chapters ?? [{ start: 0, end: take.duration }]
  for (const chapter of chapters) {
    const last = cues.reduce((end, cue) => cue.at >= chapter.start && cue.at < chapter.end ? Math.max(end, cue.end ?? cue.at) : end, -Infinity)
    if (chapter.end - last < 1.5) findings.push({ kind: 'short-hold', at: last, end: chapter.end, scene: chapter.id })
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
  findings.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
  return { output: take.output, duration: take.duration, cues, findings }
}
