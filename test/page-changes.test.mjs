import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runCommand } from '../src/ffmpeg.mjs'
import { createJpegCapture } from '../src/jpeg-capture.mjs'
import { pageChanges } from '../src/page-changes.mjs'

test('finds the cells where the page changed while each caption shows, and in the seconds before', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-changes-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const width = 320, height = 192, viewport = { width: 160, height: 96 }
  // A white page at scale 2; then a menu opens at the bottom right; then a toast shows at the top left as well.
  const frames = [
    'color=white',
    'color=white,drawbox=x=200:y=120:w=96:h=64:color=black:t=fill',
    'color=white,drawbox=x=200:y=120:w=96:h=64:color=black:t=fill,drawbox=x=16:y=16:w=64:h=32:color=gray:t=fill',
  ]
  const data = []
  for (const [index, filter] of frames.entries()) {
    const path = join(directory, `${index}.jpg`)
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', filter.replace('color=white', `color=white:s=${width}x${height}`), '-frames:v', '1', path])
    data.push(await readFile(path))
  }
  const rawPath = join(directory, 'capture.mkv')
  const capture = createJpegCapture(rawPath, { width, height, fps: 60, onError: assert.fail })
  for (const [index, timestamp] of [[0, 1000], [0, 1500], [1, 2000], [2, 3000]]) await capture.append({ data: data[index], timestamp })
  await capture.stop(4000)
  const pictures = capture.pictures.map(({ timestamp, ...picture }) => ({ at: (timestamp - 1000) / 1000, ...picture }))

  const [still, menu, both, after, skipped] = await pageChanges({ rawPath, pictures, viewport, intervals: [
    { start: 0, end: 0.9 }, { start: 0.5, end: 1.5 }, { start: 0.5, end: 3 }, { start: 2.5, end: 3.5 }, undefined,
  ] })
  assert.equal(still, undefined)
  assert.equal(skipped, undefined)
  assert.equal(menu.frame, undefined)
  const [staticPage, atPress] = await pageChanges({ rawPath, pictures, viewport, includeFrame: true,
    intervals: [{ start: 0, end: 0.9 }, { start: 1.1, end: 2.5 }] })
  assert.equal(staticPage.during, undefined)
  assert.ok(staticPage.frame.cells.every(value => value > 240))
  assert.ok(atPress.frame.cells[8 * 20 + 14] < 10) // The menu is open at the press.
  assert.ok(atPress.frame.cells[2 * 20 + 2] > 240) // The toast has not appeared yet.
  const changed = ({ columns, cells }) => [...cells.keys()].filter(cell => cells[cell]).map(cell => [cell % columns, Math.floor(cell / columns)])
  // The 8-pixel cells of the 160×96 page: the menu covers 100–148 across and 60–92 down, the toast 8–40 and 8–24.
  const cells = (x0, x1, y0, y1) => Array.from({ length: (y1 - y0) * (x1 - x0) }, (_, k) => [x0 + k % (x1 - x0), y0 + Math.floor(k / (x1 - x0))])
  const sorted = list => list.sort(([ax, ay], [bx, by]) => ay - by || ax - bx)
  const menuCells = cells(12, 19, 7, 12), toastCells = cells(1, 5, 1, 3)
  assert.deepEqual([menu.during.columns, menu.during.rows], [20, 12])
  assert.deepEqual(sorted(changed(menu.during)), sorted(menuCells))
  // Nothing changed in the 3 seconds before it.
  assert.deepEqual(changed(menu.before), [])
  assert.deepEqual(sorted(changed(both.during)), sorted([...toastCells, ...menuCells]))
  // Nothing changes while the last caption shows; both opened in the 3 seconds before it.
  assert.equal(after.during, undefined)
  assert.deepEqual(sorted(changed(after.before)), sorted([...toastCells, ...menuCells]))
})
