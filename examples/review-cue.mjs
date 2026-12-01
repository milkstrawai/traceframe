import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, win32 } from 'node:path'

const [summaryPath, kind, number, ...extra] = process.argv.slice(2)
if (!summaryPath || extra.length || Boolean(kind) !== Boolean(number)) {
  throw new Error('Usage: node review-cue.mjs summary.json [line|click|mark|caption number]')
}
const { output, duration, fps, lines = [], marks = [], captions = [] } = JSON.parse(await readFile(summaryPath, 'utf8'))
const cues = []
for (const [i, line] of lines.entries()) {
  cues.push({ kind: 'line', number: i + 1, at: line.start, end: line.end, text: line.text })
  if (line.click) cues.push({ kind: 'click', number: i + 1, at: line.click.at, text: line.click.word })
}
for (const [i, caption] of captions.entries()) {
  cues.push({ kind: 'caption', number: i + 1, at: caption.start, end: caption.end, text: caption.text })
}
for (const [i, mark] of marks.entries()) {
  cues.push({ kind: 'mark', number: i + 1, at: mark.at, text: mark.name })
}
if (!kind) {
  for (const cue of cues.sort((a, b) => a.at - b.at)) {
    console.log(`${cue.kind} ${cue.number}\t${cue.at.toFixed(3)} s\t${cue.text}`)
  }
} else {
  const cue = cues.find(cue => cue.kind === kind && String(cue.number) === number)
  if (!cue) throw new Error('Unknown cue. Run with the summary path alone to list available cues.')
  const folder = dirname(resolve(summaryPath))
  // A saved take may have been copied from another machine, including from Windows.
  const filename = isAbsolute(output) ? basename(output) : win32.basename(output)
  const sibling = join(folder, filename)
  const video = existsSync(sibling) ? sibling : resolve(output)
  const directory = await mkdtemp(join(folder, 'review-'))
  function extract(time, args, file) {
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', '-abort_on', 'empty_output', '-ss', String(time), '-i', video, ...args, join(directory, file)], { stdio: 'inherit' })
  }
  try {
    const start = Math.max(0, cue.at - 1)
    const end = Math.min(duration, (cue.end ?? cue.at) + 1)
    extract(start, ['-t', String(end - start), '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-threads:v', '2', '-crf', '18', '-c:a', 'aac'], 'replay.mp4')

    // Seek just before each desired frame, including at the boundaries of a take.
    const last = Math.round(duration * fps) - 1
    const position = cue.at * fps
    const nearest = Math.round(position)
    // A cue exactly on a frame can multiply out to 249.00000000000003.
    const atFrame = Math.abs(position - nearest) <= Number.EPSILON * position ? nearest : position
    for (const [file, frame] of [['before.png', Math.ceil(atFrame) - 1], ['after.png', Math.floor(atFrame) + 1]]) {
      const time = Math.max(0, (Math.min(frame, last) - 0.25) / fps)
      extract(time, ['-frames:v', '1', '-update', '1'], file)
    }
    console.log(directory)
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}
