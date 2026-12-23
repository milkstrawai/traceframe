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
  const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-lowres', '3', '-f', 'image2pipe', '-c:v', 'mjpeg', '-i', 'pipe:0',
    '-vf', `scale=${columns}:${rows}:flags=area,format=gray`, '-f', 'rawvideo', 'pipe:1'], { signal, input, encoding: 'buffer', maxBuffer: Infinity })
  const decoded = new Map(used.map((index, order) => [index, stdout.subarray(order * size, (order + 1) * size)]))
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
