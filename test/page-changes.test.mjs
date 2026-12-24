import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runCommand } from '../src/ffmpeg.mjs'
import { createJpegCapture } from '../src/jpeg-capture.mjs'
import { loadingFlashes, pageChanges } from '../src/page-changes.mjs'

test('only a short, solid blank between visible pages near navigation qualifies for a hold', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-flashes-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const rawPath = join(directory, 'capture.mkv')
  const video = { width: 320, height: 192, fps: 60 }
  const capture = createJpegCapture(rawPath, { ...video, onError: assert.fail })
  const frames = {}
  for (const [name, filter] of Object.entries({
    page: 'gray', white: 'white', nearWhite: '0xfefefe', black: 'black',
    fade: '0xfafafa', canvas: '0x121212', navy: '0x000080',
    // A gray line per JPEG block looks uniformly dark at reduced resolution.
    stripes: 'black,drawgrid=w=8:h=400:y=300:color=gray:t=1',
    spinner: 'white,drawbox=x=156:y=92:w=8:h=8:color=black:t=1',
  })) {
    const path = join(directory, name + '.jpg')
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=320x192:c=' + filter, '-frames:v', '1', path])
    frames[name] = await readFile(path)
  }
  const source = at => at < 6 ? 1 : at < 8 ? 2 : 3
  const navigation = at => ({ at, source: source(at) })
  for (const [timestamp, name] of [
    [0, 'white'], [200, 'page'], [1003, 'white'], [1300, 'white'], [2003, 'page'],
    [3000, 'black'], [4001, 'page'], [5000, 'spinner'], [5300, 'page'],
    [6000, 'white'], [6200, 'page'], [7000, 'fade'], [7100, 'white'], [7400, 'page'],
    [8000, 'fade'], [8500, 'black'], [8600, 'page'], [9000, 'stripes'], [9300, 'page'],
    [10000, 'white'], [10100, 'nearWhite'], [10600, 'black'], [10700, 'page'],
    [12000, 'white'], [12500, 'black'], [13200, 'page'], [14000, 'canvas'], [14296, 'white'], [14300, 'fade'],
    [15000, 'navy'], [15300, 'page'], [16000, 'white'],
  ]) await capture.append({ timestamp, source: source(timestamp / 1000), data: frames[name] })
  await capture.stop(16400)
  const pictures = capture.pictures.map(({ timestamp, ...p }) => ({ ...p, at: timestamp / 1000 }))
  const input = { rawPath, pictures, trace: { end: 16.4 } }
  const config = { video, postRoll: 0 }
  assert.deepEqual(await loadingFlashes({ ...input, navigations: [] }, config), { pictures, hiddenFlashes: [] })
  // A destination painted beyond the last output frame leaves a trailing blank.
  const trailing = await loadingFlashes({ ...input, navigations: [navigation(1)], trace: { end: 2.005 } }, config)
  assert.deepEqual(trailing.hiddenFlashes, [])
  // The blank at 6s is the new tab's first picture. The navigation at 7.9s
  // belongs to the old tab and cannot qualify the blank at 8.5s.
  const navigations = [0, 2, 3, 5, 6, 7, 7.9, 9, 10, 12, 13.2, 15, 16].map(navigation)
  const plan = await loadingFlashes({ ...input, navigations }, config)
  assert.deepEqual(plan.hiddenFlashes, [
    { start: 1.003, end: 2.003, color: 'white' },
    { start: 10, end: 10.6, color: 'white' },
    { start: 10.6, end: 10.7, color: 'black' },
    { start: 14, end: 14.3, color: 'black' },
  ])
  // The white picture and destination share a frame. Only the destination reaches the viewer.
  assert.ok(!plan.pictures.some(p => p.at === 14.296))
  // Returning to the very same page should not count as an action with a visible response.
  assert.deepEqual(plan.pictures.slice(0, 3).map(p => p.at), [0, 0.2, 3])
  const [held] = await pageChanges({ rawPath, pictures: plan.pictures, viewport: video,
    intervals: [{ start: 1.5, end: 2.1 }], includeFrame: true })
  assert.equal(held.during, undefined)
  assert.ok(held.frame.cells.every(value => Math.abs(value - 128) < 5))
})

test('identical tab pictures keep their source boundaries without counting as visual changes', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-tabs-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const rawPath = join(directory, 'capture.mkv')
  const video = { width: 160, height: 96, fps: 30 }
  const image = async color => (await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=s=160x96:c=${color}`,
    '-frames:v', '1', '-f', 'mjpeg', '-'], { encoding: 'buffer' })).stdout
  const page = await image('gray'), blank = await image('white')
  const capture = createJpegCapture(rawPath, { ...video, onError: assert.fail })
  for (const [timestamp, source, data] of [
    // The second tab looks the same, then navigates within that tab.
    [0, 1, page], [300, 2, page], [600, 2, blank], [900, 2, page],
    // Switch again during a blank. A late frame from the second tab follows.
    [1300, 2, blank], [1450, 3, blank], [1500, 2, page], [1700, 3, page],
  ]) await capture.append({ timestamp, source, data })
  await capture.stop(2000)
  const pictures = capture.pictures.map(({ timestamp, ...p }) => ({ ...p, at: timestamp / 1000 }))
  const navigations = [{ at: 0.6, source: 2 }, { at: 1.3, source: 2 }]
  const plan = await loadingFlashes({ rawPath, pictures, navigations, trace: { end: 2 } }, { video, postRoll: 0 })
  assert.deepEqual(plan.hiddenFlashes, [{ start: 0.6, end: 0.9, color: 'white' }])
  assert.deepEqual(plan.pictures.map(p => p.at), [0, 1.3, 1.5])
})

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
