import { access, readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, resolve, win32 } from 'node:path'

import { TraceframeError } from './errors.mjs'

// A recording that fails leaves an empty file where its summary was redirected, so say which file is broken.
export async function readJson(path) {
  const contents = await readFile(path, 'utf8')
  try {
    return JSON.parse(contents)
  } catch (cause) {
    // V8 can include part of the input in the error. Keep only the location.
    const location = cause.message.match(/\((line \d+ column \d+)\)$/)?.[1]
    const problem = contents.trim() ? 'is not valid JSON' : 'is empty'
    throw new TraceframeError(`${path} ${problem}${location ? ' at ' + location : ''}.`, { code: 'INVALID_FILE' })
  }
}

export async function savedTake(path) {
  const take = await readJson(path)
  if (typeof take?.output !== 'string' || !take.output.trim()) {
    throw new TraceframeError(`${path} is not a recording summary. It names no output video.`, { code: 'INVALID_FILE' })
  }
  take.output = await savedVideo(path, take.output)
  return take
}

export async function savedVideo(summary, output) {
  const original = resolve(dirname(summary), output)
  if (!isAbsolute(output) && !win32.isAbsolute(output)) {
    await access(original)
    return original
  }
  // An archive can keep its original absolute path after the movie and summary move.
  const filename = isAbsolute(output) ? basename(output) : win32.basename(output)
  const sibling = resolve(dirname(summary), filename)
  try {
    await access(sibling)
    return sibling
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  await access(original)
  return original
}

export function takeCues(take) {
  const cues = []
  for (const [index, line] of (take.lines ?? []).entries()) {
    cues.push({ kind: 'line', number: index + 1, text: line.text, at: line.start, end: line.end, ...(line.scene && { scene: line.scene }) })
    if (line.click) cues.push({ kind: 'click', number: index + 1, text: line.click.word, at: line.click.at, ...(line.scene && { scene: line.scene }) })
  }
  for (const [index, caption] of (take.captions ?? []).entries()) {
    cues.push({ kind: 'caption', number: index + 1, text: caption.text, at: caption.start, end: caption.end, ...(caption.scene && { scene: caption.scene }) })
  }
  for (const [index, mark] of (take.marks ?? []).entries()) {
    cues.push({ kind: 'mark', number: index + 1, text: mark.name, at: mark.at, ...(mark.scene && { scene: mark.scene }) })
  }
  cues.sort((a, b) => a.at - b.at)
  return cues
}
