import { open } from 'node:fs/promises'

import { runCommand } from './ffmpeg.mjs'

// Pictures are compared on a grid of cells this many CSS pixels square. They are decoded at an eighth of their size,
// from each JPEG block's average alone, which takes a few milliseconds each.
export const CELL = 8
// A cell has changed when its brightness moved by more than this, out of 255. Blocks that did not change decode the
// same.
const THRESHOLD = 2
// What changed in the seconds before a caption shows counts too, such as a menu that opened on the line before.
const LOOKBACK = 3
// The new pictures compared while a caption shows, spread from the first to the last.
const SAMPLES = 4
// Allow one second for the first paint and at most one second for the gap itself.
const FLASH_SECONDS = 1
// Chromium's blank dark-mode canvas is #121212. Allow for JPEG rounding at either end.
const DARK = 20, LIGHT = 253
// A gradual fade into the same shade is not a flash.
const CONTRAST = 8

// Where the page changed for each caption ({ start, end } in seconds from the first frame, or undefined to skip it),
// from the capture's new `pictures` ({ at, offset, length }, in time order): `during` it, from the picture showing as
// it starts, and `before` it, over the LOOKBACK seconds to its start. Each is a grid, { columns, rows, cells }, with a
// 1 in `cells` for each cell that changed, row by row. `during` is undefined when no new picture arrived while the
// caption shows, and the result is undefined when none arrived from LOOKBACK seconds before.
// Zoom framing also uses the low-resolution picture at the press, even on a static page.
export async function pageChanges({ rawPath, pictures, intervals, viewport, signal, includeFrame = false }) {
  const plans = intervals.map(interval => interval && samplePictures(pictures, interval, includeFrame))
  const used = [...new Set(plans.flatMap(plan => plan ? [plan.lookBack, plan.first, ...plan.during] : []))].sort((a, b) => a - b)
  if (!used.length) return plans.map(() => undefined)
  const columns = Math.ceil(viewport.width / CELL), rows = Math.ceil(viewport.height / CELL), size = columns * rows
  const decoded = await decodePictures(rawPath, pictures, used, columns, rows, signal)
  function changed(from, to) {
    if (!to.length) return undefined
    const before = decoded.get(from), cells = new Uint8Array(size)
    for (const index of to) {
      const after = decoded.get(index)
      for (let cell = 0; cell < size; cell++) if (Math.abs(after[cell] - before[cell]) > THRESHOLD) cells[cell] = 1
    }
    return { columns, rows, cells }
  }
  return plans.map(plan => plan && {
    during: changed(plan.first, plan.during),
    before: changed(plan.lookBack, [plan.first]),
    ...(includeFrame && { frame: { columns, rows, cells: decoded.get(plan.first) } }),
  })
}

async function readPictures(rawPath, pictures, used) {
  const input = Buffer.alloc(used.reduce((total, index) => total + pictures[index].length, 0))
  const file = await open(rawPath)
  try {
    let position = 0
    for (const index of used) {
      const { offset, length } = pictures[index]
      await file.read(input, position, length, offset)
      position += length
    }
  } finally {
    await file.close()
  }
  return input
}

async function decodePictures(rawPath, pictures, used, columns, rows, signal) {
  const size = columns * rows
  const input = await readPictures(rawPath, pictures, used)
  const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-lowres', '3', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0',
    '-vf', `scale=${columns}:${rows}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'], { signal, input, encoding: 'buffer', maxBuffer: Infinity })
  return new Map(used.map((index, order) => [index, stdout.subarray(order * size, (order + 1) * size)]))
}

// The last picture on an output frame wins. Account for the capture's microsecond
// clock before rounding to frames, just as FFmpeg does when resampling to fps.
export function outputFrame(seconds, fps) {
  return Math.round(Math.round(seconds * 1e6) * fps / 1e6)
}

// A small pattern can look solid when averaged over JPEG blocks. Confirm that the
// original pixels have a single brightness and no color before hiding anything.
async function solidPictures(rawPath, pictures, indices, signal) {
  const input = await readPictures(rawPath, pictures, indices)
  const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0',
    '-vf', 'signalstats,metadata=print:file=-', '-f', 'null', '-'], { input, signal })
  return stdout.split(/^frame:/m).slice(1).map(frame => {
    const low = frame.match(/YMIN=(\d+)/)?.[1]
    return low !== undefined && low === frame.match(/YMAX=(\d+)/)?.[1] && /SATMAX=0\b/.test(frame)
  })
}

async function pictureKinds(rawPath, pictures, indices, { width, height }, signal) {
  // Decode in batches so a long recording with animated pages doesn't keep all its JPEGs in memory.
  const kinds = []
  for (let offset = 0; offset < indices.length; offset += 64) {
    const batch = indices.slice(offset, offset + 64)
    const decoded = await decodePictures(rawPath, pictures, batch, Math.ceil(width / CELL), Math.ceil(height / CELL), signal)
    const blanks = []
    for (const [i, cells] of decoded) {
      const value = cells[0]
      if ((value <= DARK || value >= LIGHT) && cells.every(v => v === value)) blanks.push(i)
      kinds[i] = { brighter: cells.some(v => v > DARK + CONTRAST), darker: cells.some(v => v < LIGHT - CONTRAST) }
    }
    if (!blanks.length) continue
    const solid = await solidPictures(rawPath, pictures, blanks, signal)
    blanks.forEach((i, j) => {
      if (solid[j]) kinds[i].color = decoded.get(i)[0] <= DARK ? 'black' : 'white'
    })
  }
  return kinds
}

// Look for short blank runs around a main-frame navigation. Chromium may clear
// the old page while waiting for the new one, or briefly paint a blank document.
export async function loadingFlashes({ rawPath, pictures, navigations, trace }, { video, postRoll }, signal) {
  const hiddenFlashes = []
  if (!navigations.length) return { pictures, hiddenFlashes }
  const { fps } = video
  const tick = p => outputFrame(p.at, fps)
  const frames = pictures.filter((p, i) => !pictures[i + 1] || tick(p) < tick(pictures[i + 1]))
  const used = new Set()
  // Include both ends of a possible one-second run, even if it changes color.
  for (let i = 1; i < frames.length - 1; i++) {
    const { at, source } = frames[i]
    if (!navigations.some(nav => nav.source === source && at >= nav.at - FLASH_SECONDS && at <= nav.at + 2 * FLASH_SECONDS)) continue
    used.add(i - 1).add(i).add(i + 1)
  }
  const kinds = await pictureKinds(rawPath, frames, [...used], video, signal)
  const hidden = new Set()
  // Leave fades alone. A white flash against a dark background still counts, and vice versa.
  const distinct = (neighbor, color) => color === 'white' ? neighbor?.darker : neighbor?.brighter
  for (let i = 0; i < frames.length; i++) {
    if (!kinds[i]?.color) continue
    const first = i
    while (kinds[i + 1]?.color) i++
    if (!distinct(kinds[first - 1], kinds[first].color) || !distinct(kinds[i + 1], kinds[i].color)) continue
    const before = frames[first - 1], after = frames[i + 1]
    if (tick(after) >= Math.round((trace.end + postRoll) * fps)) continue
    const { at: start, source } = frames[first], end = after.at
    if (Math.round(end * 1e6) - Math.round(start * 1e6) > FLASH_SECONDS * 1e6) continue
    // A tab switch can leave the picture unchanged. The previous picture must
    // finish on this tab, and the gap must stay on it until the next picture.
    if ((before.lastSource ?? before.source) !== source || after.source !== source) continue
    if (frames.slice(first, i + 1).some(frame => frame.source !== source || frame.lastSource !== undefined)) continue
    if (!navigations.some(nav => nav.source === source && nav.at <= end && start <= nav.at + FLASH_SECONDS)) continue
    for (let j = first; j <= i; j++) {
      hidden.add(j)
      const { color } = kinds[j]
      if (j > first && color === kinds[j - 1].color) hiddenFlashes.at(-1).end = frames[j + 1].at
      else hiddenFlashes.push({ start: frames[j].at, end: frames[j + 1].at, color })
    }
    // Reloading the same page shouldn't count as a visible response to a press.
    const length = after.length
    if (before.length === length) {
      const pair = await readPictures(rawPath, frames, [first - 1, i + 1])
      if (pair.subarray(0, length).equals(pair.subarray(length))) hidden.add(i + 1)
    }
  }
  // Leave the original analysis untouched unless we changed what viewers see.
  return { pictures: hidden.size ? frames.filter((_, i) => !hidden.has(i)) : pictures, hiddenFlashes }
}

// How many changed cells `rect`, in CSS pixels, covers: each counts by the share of it inside `rect`.
export function changedArea(rect, { columns, rows, cells }) {
  const overlap = (from, to, cell) => (Math.min(to, (cell + 1) * CELL) - Math.max(from, cell * CELL)) / CELL
  let area = 0
  for (let row = Math.max(0, Math.floor(rect.y / CELL)); row < Math.min(rows, Math.ceil((rect.y + rect.height) / CELL)); row++) {
    for (let column = Math.max(0, Math.floor(rect.x / CELL)); column < Math.min(columns, Math.ceil((rect.x + rect.width) / CELL)); column++) {
      area += cells[row * columns + column] * overlap(rect.x, rect.x + rect.width, column) * overlap(rect.y, rect.y + rect.height, row)
    }
  }
  return area
}

// Indices of the last picture LOOKBACK seconds before `start`, of the one showing at `start`, and of up to SAMPLES
// new pictures after it until `end`; undefined when the page did not change.
function samplePictures(pictures, { start, end }, includeFrame) {
  const showing = at => Math.max(0, pictures.findLastIndex(picture => picture.at <= at))
  const lookBack = showing(start - LOOKBACK), first = showing(start)
  const during = []
  for (let index = first + 1; index < pictures.length && pictures[index].at <= end; index++) during.push(index)
  if (!includeFrame && lookBack === first && !during.length) return undefined
  return { lookBack, first, during: during.length <= SAMPLES ? during
    : Array.from({ length: SAMPLES }, (_, k) => during[Math.round(k * (during.length - 1) / (SAMPLES - 1))]) }
}

// The extent of a sampled response, in CSS pixels.
export function changedBounds(grid) {
  if (!grid) return
  const { cells, columns, rows } = grid
  let left = columns, right = -1, top = rows, bottom = -1
  for (let i = 0; i < cells.length; i++) {
    if (!cells[i]) continue
    const x = i % columns, y = Math.floor(i / columns)
    left = Math.min(left, x)
    right = Math.max(right, x)
    top = Math.min(top, y)
    bottom = y
  }
  if (right >= 0) return { x: left * CELL, y: top * CELL, width: (right - left + 1) * CELL, height: (bottom - top + 1) * CELL }
}
