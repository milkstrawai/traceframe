import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { probeFfmpeg, runCommand } from '../src/ffmpeg.mjs'
import { cursorFades } from '../src/cursor.mjs'
import { createTrace, LIMITS } from '../src/flow.mjs'
import { planZooms, zoomFilter } from '../src/zoom.mjs'

const viewport = { width: 1000, height: 600 }
const click = (at, x = 500, y = 300) => ({ at, point: { x, y } })
function plan(clicks, { captions = [], changes = async () => [], focus, autoZoom, ...trace } = {}) {
  return planZooms({ trace: { ...createTrace({ x: 0, y: 0 }), end: 10, clicks, ...trace }, viewport, captions, changes, postRoll: 0, focus, autoZoom })
}

test('narration frames nearby subjects together through the last line, with or without automatic clicks', async () => {
  const box = { x: 200, y: 250, width: 120, height: 50 }
  const focus = [{ start: 1, end: 3, box }, { start: 3.3, end: 6, box: { ...box, x: 650 } }]
  const [shot] = await plan([], { focus, changes: assert.fail })
  assert.deepEqual([shot.start, shot.leave, shot.end], [1, 6, 7])
  assert.ok(shot.x < 0.2 && shot.x + shot.fraction > 0.77)
  assert.deepEqual(await plan([click(9)], { focus, autoZoom: false, changes: assert.fail }), [shot])
  assert.deepEqual(await plan([click(2)], { focus }), [shot])
  assert.equal((await plan([click(9)], { focus })).length, 2)
})

test('a scroll between focused lines leaves room for two independent shots', async () => {
  const box = { x: 60, y: 250, width: 70, height: 50 }
  const focus = [{ start: 1, end: 4, box }, { start: 4.8, end: 7, box: { ...box, x: 900 } }]
  const shots = await plan([], { focus, transitions: [{ start: 4.1, end: 4.6 }] })
  assert.deepEqual(shots.map(s => [s.start, s.end]), [[1, 4.1], [4.8, 8]])
  // Finish the return just before the last word to preserve a short rest.
  const quick = await plan([], { focus: [focus[0], { ...focus[1], start: 4.5 }], transitions: [{ start: 4.1, end: 4.35 }] })
  assert.deepEqual(quick.map(s => [s.start, s.end]), [[1, 3.9], [4.5, 8]])
})

test('the first cue can enter a close-up and the camera pulls back before the next action', async () => {
  const box = { x: 60, y: 250, width: 70, height: 50 }
  const focus = [{ start: 1, end: 4, box }]
  const near = { x: 95, y: 275 }, far = { x: 950, y: 275 }
  const cue = { at: 2.7, duration: 0.5, from: far, to: near }
  const next = { at: 4.3, duration: 0.5, from: near, to: far }
  const captions = [{ start: 4.3, end: 6, box: { ...box, y: 20 }, avoid: { ...box, x: 900 } }]
  const [shot] = await plan([], { focus, moves: [cue, next], captions })
  assert.deepEqual([shot.start, shot.leave, shot.end], [1, 3.3, 4.3])
  assert.deepEqual(await plan([], { focus, moves: [next] }), [shot])
  const stationary = { ...click(4.55, near.x, near.y), dwellAt: 4.3 }
  assert.deepEqual(await plan([stationary], { focus, changes: assert.fail }), [shot])
  assert.deepEqual(await plan([], { focus, badges: [{ at: 4.3, keyboard: true }], changes: assert.fail }), [shot])
  assert.equal((await plan([], { focus, captions }))[0].end, 5)
})

test('narration alone does not wake an idle cursor or hide the response to a click', async () => {
  const focus = [{ start: 4, end: 7, box: { x: 60, y: 250, width: 70, height: 50 } }]
  const shots = await plan([], { focus })
  const trace = createTrace({ x: 500, y: 300 })
  trace.targets.push({ at: 9, stationary: true })
  assert.deepEqual(cursorFades(trace, focus, 10, shots), cursorFades(trace, focus, 10))
  const grid = { columns: 125, rows: 75, cells: new Uint8Array(125 * 75) }
  grid.cells.fill(1, -10)
  const changes = async () => [{ during: grid }]
  assert.deepEqual(await plan([click(5, 85, 275)], { focus, changes }), [])
  assert.deepEqual(await plan([], { focus, changes, badges: [{ at: 5, keyboard: true, keys: ['Ctrl', 'K'] }] }), [])
})

test('a focus stays wide if it would crop a comparison, cover the result, or cross a wide action', async () => {
  const box = { x: 200, y: 250, width: 120, height: 50 }
  const line = { start: 1, end: 4, box }
  const focus = [line]
  assert.deepEqual(await plan([], { focus: [{ ...line, start: 9.3, end: 9.7 }] }), [])
  assert.deepEqual(await plan([], { focus: [{ ...line, box: { ...box, width: 780 } }] }), [])
  const wide = [{ ...line, box: { ...box, width: 780 } }]
  assert.deepEqual(await plan([click(5)], { focus: wide }), await plan([click(5)]))
  assert.deepEqual(await plan([], { focus: [{ ...line, box: { ...box, x: -20 } }] }), [])
  assert.deepEqual(await plan([], { focus, captions: [line] }), [])
  assert.deepEqual(await plan([click(2)], { focus, transitions: [{ start: 2, end: 2.1 }] }), [])
})

test('only helper clicks with room to ease in trigger a zoom', async () => {
  const noRead = { changes: assert.fail }
  assert.deepEqual(await plan([], { ...noRead, moves: [{ at: 1, to: { x: 50, y: 50 } }] }), [])
  assert.deepEqual(await plan([click(0.2)], noRead), [])
  assert.deepEqual(await plan([click(0.2), click(0.85)], noRead), [])
  assert.deepEqual(await plan([click(0.2), click(1.5)]), await plan([click(1.5)]))
  assert.equal((await plan([click(0.2), click(2.5), click(4)])).length, 1)
  assert.deepEqual(await plan([click(1)], { ...noRead, transitions: [{ start: 0.1, end: 0.5 }] }), [])
  assert.deepEqual(await plan([click(1)], { ...noRead, transitions: [{ start: 2, end: 4 }] }), [])
})

test('a transition separates shots and leaves time to rest between them', async () => {
  const clicks = [click(2), click(5.2)]
  const changes = async intervals => {
    assert.deepEqual(intervals, [{ start: 2, end: 4 }, undefined])
    return []
  }
  const first = await plan(clicks, { transitions: [{ start: 4.1, end: 4.5 }], changes })
  assert.deepEqual(first, await plan([clicks[0]]))
  const second = await plan(clicks, { transitions: [{ start: 3.8, end: 4.2 }] })
  assert.deepEqual(second, await plan([clicks[1]]))
  // Both shots fit around this short scroll, but there would be no time to rest between them.
  assert.deepEqual(await plan(clicks, { transitions: [{ start: 4.1, end: 4.2 }] }), first)
})

test('a press too close to a scroll does not cancel other close-ups', async () => {
  const transitions = [{ start: 5, end: 5.5 }]
  const before = click(2), after = [click(7.8), click(9.4)]
  assert.deepEqual(await plan([before, click(4.6), click(6.24), ...after], { transitions }),
    await plan([before, ...after]))
  // The second press falls inside the first shot and its return would overlap the scroll.
  assert.deepEqual(await plan([before, click(3.5)], { transitions }), [])
})

test('a menu and selection share one crop, a later click gets its own, and a short ending holds steady', async () => {
  const zooms = await plan([click(1, 970, 20), click(2, 820, 200), click(9.9, 40, 580)])
  assert.equal(zooms.length, 2)
  const [first, last] = zooms
  assert.deepEqual([first.start, first.settle, first.leave, first.end], [0.25, 1.5, 3, 4])
  assert.equal(first.x + first.fraction, 1)
  assert.equal(first.y, 0)
  assert.equal(last.x, 0)
  assert.equal(last.y + last.fraction, 1)
  assert.ok(first.end < last.start && last.leave >= 10)
})

test('zoom tightly on isolated controls but keep the row or label the click belongs to', async () => {
  const button = click(2, 880)
  const [tight] = await plan([button])
  assert.equal(tight.fraction, 1 / 1.8)
  const context = { x: 320, y: 280, width: 100, height: 40 }
  const [crop] = await plan([{ ...button, context }])
  assert.ok(crop.x <= 0.32 && crop.x + crop.fraction >= 0.88 && crop.fraction > tight.fraction)
  assert.deepEqual(await plan([{ ...button, context: { ...context, x: 20, width: 900 } }]), [])
})

test('keep an existing second pane whole, even when the click has a known row', async () => {
  const columns = 125, rows = 75, cells = new Uint8Array(columns * rows)
  const frame = { columns, rows, cells }
  const changes = async (_, options) => {
    assert.equal(options.includeFrame, true)
    return [{ frame }]
  }
  const item = { ...click(2, 150), context: { x: 16, y: 285, width: 220, height: 30 } }
  assert.equal((await plan([item], { changes }))[0].fraction, 1 / 1.8)
  // A line of text in the adjacent pane straddles the proposed right edge.
  cells.fill(200, 37 * columns + 60, 37 * columns + 111)
  assert.deepEqual(await plan([item], { changes }), [])
  // A newly opened menu has distinct bounds. The background can fall outside the crop.
  const during = { columns, rows, cells: new Uint8Array(columns * rows) }
  during.cells[37 * columns + 16] = during.cells[54 * columns + 36] = 1
  const [menu] = await plan([item], { changes: async () => [{ frame, during }] })
  assert.equal(menu.fraction, 1 / 1.8)
  assert.ok(menu.y + menu.fraction >= 440 / viewport.height)
})

test('keep the heading above a compact form without trying to fit a whole long list', async () => {
  const columns = 125, rows = 75, cells = new Uint8Array(columns * rows)
  const changes = async () => [{ frame: { columns, rows, cells } }]
  const submit = click(2, 500, 400)
  for (let row = 20; row <= 50; row += 3) cells.fill(120, row * columns + 50, row * columns + 75)
  const [form] = await plan([submit], { changes })
  assert.ok(form.y <= 160 / viewport.height && form.y + form.fraction > 400 / viewport.height)
  for (let row = 2; row < rows; row += 3) cells[row * columns + 62] = 200
  const [list] = await plan([submit], { changes })
  assert.equal(list.fraction, 1 / 1.8)
})

test('keep distant clicks, large targets and the next pointer cue in view', async () => {
  const left = click(2, 40)
  assert.deepEqual(await plan([left, click(3, 950)]), [])
  assert.deepEqual(await plan([left], { moves: [{ at: 2.4, to: { x: 970, y: 300 } }] }), [])
  assert.deepEqual(await plan([left], { targets: [{ at: 0, box: { x: 10, y: 280, width: 900, height: 40 } }] }), [])
})

test('allow room for a result after each click and stay wide for a distant change', async () => {
  const cells = new Uint8Array(125 * 75)
  const changes = async intervals => {
    assert.deepEqual(intervals, [{ start: 1, end: 4 }, { start: 4, end: 6 }])
    return [{ during: { columns: 125, rows: 75, cells } }]
  }
  const clicks = [click(1, 100), click(4, 120)]
  cells[37 * 125 + 80] = 1
  const [crop] = await plan(clicks, { changes })
  assert.ok(crop.x <= 0.1 && crop.x + crop.fraction >= 0.72)
  cells[37 * 125 + 122] = 1
  assert.deepEqual(await plan(clicks, { changes }), [])
})

test('keep caption subjects in frame and avoid zooming a control under a fixed caption', async () => {
  const box = { x: 200, y: 515, width: 600, height: 53 }
  const label = { start: 1, end: 3, box }
  // This button starts just right of the caption and finishes just above it.
  const targets = [{ at: 1, box: { x: 817, y: 520, width: 24, height: 22 } }]
  assert.deepEqual(await plan([click(2, 830, 530)], { captions: [label], targets }), [])
  assert.deepEqual(await plan([click(2, 500, 550)], { captions: [label] }), [])
  assert.deepEqual(await plan([click(2, 50)], { captions: [{ ...label, avoid: { x: 900, y: 100, width: 50, height: 30 } }] }), [])
  assert.equal((await plan([click(2)], { captions: [label] })).length, 1)
})

test('keep a tall confirmation and its result visible even when the next button moves', async () => {
  const during = { columns: 125, rows: 75, cells: new Uint8Array(125 * 75) }
  during.cells[4 * 125 + 37] = during.cells[66 * 125 + 87] = 1
  const changes = async () => [{ during }, { during }]
  const clicks = [click(1.5, 500, 480), click(3.3, 500, 480)]
  assert.deepEqual(await plan(clicks, { changes, end: 4.2 }), [])
  assert.deepEqual(await plan([clicks[0], click(3.3, 600, 468)], { changes }), [])
  assert.deepEqual(await plan([clicks[0], click(3.3, 600, 360)], { changes }), [])
})

test('a caption on an earlier control does not block the next close-up', async () => {
  const clicks = [click(2, 500, 540), click(4.2, 500, 60)]
  const captions = [
    { start: 1, end: 2.8, box: { x: 250, y: 30, width: 500, height: 60 }, avoid: clicks[0].point },
    { start: 4.1, end: 6, box: { x: 250, y: 510, width: 500, height: 60 }, avoid: clicks[1].point },
  ]
  const moves = [{ at: 3.45, duration: 0.5, from: clicks[0].point, to: clicks[1].point }]
  const [zoom] = await plan(clicks, { captions, moves })
  assert.equal(zoom.pans.length, 1)
  assert.deepEqual([zoom], await plan(clicks, { moves }))
})

test('an early pan cannot leave a caption subject behind during a long dwell', async () => {
  const left = click(2, 100), right = click(4.6, 900)
  const moves = [{ at: 3.2, duration: 0.6, from: left.point, to: right.point }]
  const label = { start: 1, end: 3.7, box: { x: 250, y: 30, width: 500, height: 60 },
    avoid: { x: 65, y: 285, width: 70, height: 30 } }
  assert.deepEqual(await plan([left, right], { moves, captions: [label] }), [])
  const [shot] = await plan([left, right], { moves, captions: [{ ...label, end: 2.8 }] })
  assert.ok(shot.pans[0].start < label.end)
})

test('skip a close-up if it would lose the pointer before a short move starts', async () => {
  const save = click(2, 910, 130)
  const move = { from: { x: 250, y: 520 }, to: save.point, at: 1.55, duration: 0.2 }
  assert.deepEqual(await plan([save], { moves: [move] }), [])
  const normal = { ...move, at: 1.25, duration: 0.5 }
  assert.equal((await plan([save], { moves: [normal] })).length, 1)
})

test('pan between distant controls only when the pointer can stay on screen', async () => {
  const left = click(2, 100), right = click(4, 900)
  const move = { at: 3.25, duration: 0.5, from: left.point, to: right.point }
  const [shot] = await plan([left, right], { moves: [move] })
  assert.equal(shot.x, 0)
  const [pan] = shot.pans
  assert.equal(pan.x + pan.fraction, 1)
  assert.ok(pan.start >= shot.settle && pan.start < move.at && pan.settle <= right.at)
  assert.equal(shot.leave, 5)
  const fast = { ...move, duration: 0.05 }
  assert.deepEqual(await plan([left, right], { moves: [fast] }), [])
  const caption = { start: 3, end: 4, box: { x: 460, y: 250, width: 80, height: 100 } }
  assert.deepEqual(await plan([left, right], { moves: [move], captions: [caption] }), [])
  const nearby = await plan([left, click(4, 280)])
  assert.equal(nearby.length, 1)
  assert.equal(nearby[0].pans, undefined)
})

test('split distant actions if the camera can return to wide and rest', async () => {
  const shots = await plan([click(2, 60), click(5, 940)])
  assert.equal(shots.length, 2)
  assert.ok(shots[0].leave >= shots[0].settle)
  assert.ok(shots[1].start >= shots[0].end + 0.6)
  assert.equal(shots[0].x, 0)
  assert.equal(shots[1].x + shots[1].fraction, 1)
  // A long dwell after a fast approach leaves no time to go wide first.
  const left = click(2, 100), right = click(5, 900)
  const moves = [{ at: 2.85, from: left.point, to: right.point, duration: 0.6 }]
  const following = await plan([left, right], { moves })
  assert.equal(following.length, 1)
  assert.equal(following[0].pans.length, 1)
})

test('show a compact trigger before revealing the full page or following a dialog', async () => {
  const during = { columns: 125, rows: 75, cells: new Uint8Array(125 * 75).fill(1) }
  const changes = async () => [{ during }]
  const open = click(1, 940, 30)
  const [shot] = await plan([open], { changes })
  assert.ok(shot.leave >= shot.settle && shot.end < 3)
  const [dialog] = await plan([open, click(3, 440), click(4, 520)], { changes })
  assert.equal(dialog.pans.length, 1)
  assert.ok(dialog.pans[0].x < dialog.x && dialog.pans[0].y > dialog.y)
  assert.deepEqual(await plan([open], { changes, end: 1.5 }), [])
  // The same extent from a remote, sparse update still requires a wide view.
  during.cells.fill(0, 1, -1)
  assert.deepEqual(await plan([open], { changes }), [])
})

test('a dialog dismissal stays wide if the close-up would cut off the surrounding text', async () => {
  const frame = { columns: 125, rows: 75, cells: new Uint8Array(125 * 75) }
  frame.cells.fill(200, 20 * 125 + 8, 20 * 125 + 117)
  const during = { ...frame, cells: new Uint8Array(125 * 75).fill(1) }
  const changes = async () => [{}, { frame, during }]
  const save = click(1, 200, 480), close = click(4.1, 940, 50)
  assert.deepEqual(await plan([save, close], { changes }), await plan([save]))
})

test('follow the visited rows of a tall menu, keeping the selection and explicit caption subject visible', async () => {
  const during = { columns: 125, rows: 75, cells: new Uint8Array(125 * 75) }
  during.cells[10 * 125 + 12] = during.cells[74 * 125 + 42] = 1
  const changes = async () => [{ during }, { during }]
  const clicks = [click(1, 120, 90), click(3, 310, 280)]
  const [menu] = await plan(clicks, { changes })
  assert.equal(menu.pans, undefined)
  assert.ok(menu.y <= 90 / viewport.height && menu.y + menu.fraction >= 280 / viewport.height)
  assert.deepEqual(await plan([clicks[0]], { changes }), [])
  const captions = [{ start: 1, end: 3, box: { x: 300, y: 520, width: 400, height: 60 },
    avoid: { x: 910, y: 300, width: 60, height: 40 } }]
  assert.deepEqual(await plan(clicks, { changes, captions }), [])
})

test('FFmpeg can evaluate a separate zoom for every allowed click', async t => {
  const clicks = Array.from({ length: LIMITS.maxClicks }, (_, index) => click(1 + index * 4))
  const zooms = await plan(clicks, { end: clicks.at(-1).at + 3 })
  assert.equal(zooms.length, clicks.length)
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-zoom-limit-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const script = join(directory, 'render.filter')
  const ffmpeg = await probeFfmpeg({ autoZoom: true })
  await writeFile(script, `[0:v]${zoomFilter(zooms, { width: 64, height: 48, fps: 30, zoomBatchSize: ffmpeg.zoomBatchSize })}[out]`)
  // One active frame parses the entire expression.
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=64x48:r=30:d=0.4',
    ffmpeg.filterComplexFileOption, script, '-map', '[out]', '-f', 'null', '-'])
})

test('a long hold adds no camera commands and optional filters can be absent', () => {
  const options = { width: 640, height: 400, fps: 60, zoomBatchSize: 16 }
  const zoom = { start: 0, settle: 1, leave: 2, end: 3, x: 0.1, y: 0.2, fraction: 0.6 }
  const short = zoomFilter([zoom], options)
  const long = zoomFilter([{ ...zoom, leave: 3602, end: 3603 }], options)
  const count = filter => filter.match(/scale@camera w/g).length
  assert.equal(count(long), count(short))
  const fallback = zoomFilter([zoom], { ...options, zoomBatchSize: 0 })
  assert.match(fallback, /^perspective=/)
  assert.doesNotMatch(fallback, /sendcmd|fillborders/)
})

test('CRF 0 preserves every pixel from the zoom filter', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-lossless-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { filterComplexFileOption, zoomBatchSize } = await probeFfmpeg({ autoZoom: true })
  const zoom = { start: 0.2, settle: 1.45, leave: 1.8, end: 2.8, x: 0.2, y: 0.2, fraction: 0.585 }
  const filter = zoomFilter([zoom], { width: 320, height: 200, fps: 30, zoomBatchSize })
  const script = join(directory, 'zoom.filter'), output = join(directory, 'zoom.mp4')
  // Compare the pixels sent to x264 with those decoded from the MP4.
  await writeFile(script, `[0:v]${filter},split[reference][video]`)
  const reference = await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x200:r=30:d=3',
    filterComplexFileOption, script, '-map', '[reference]', '-f', 'hash', '-',
    '-map', '[video]', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '0', output])
  const decoded = await runCommand('ffmpeg', ['-v', 'error', '-i', output, '-f', 'hash', '-'])
  assert.equal(decoded.stdout, reference.stdout)
})

test('zoom and pan stay on the camera path and hold the close-up with the scaler', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-zoom-steps-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const width = 640, height = 400, fps = 60, frames = 210
  const { filterComplexFileOption, zoomBatchSize } = await probeFfmpeg({ autoZoom: true })
  assert.ok(zoomBatchSize, 'the scaler test needs FFmpeg with sendcmd, fillborders, crop, pad and setsar')
  const corner = { x: 0, y: 4 / 9, fraction: 5 / 9 }
  for (const [first, second, tolerance] of [
    [corner, { x: 0.2, y: 0.1, fraction: 0.7131 }, 0.15],
    // A fractional offset where placing a still crop needs the wider tolerance.
    [{ x: 0.17, y: 0.23, fraction: 5 / 9 }, corner, 0.25],
  ]) {
    const zoom = { ...first, start: 0, settle: 1.25, pans: [{ ...second, start: 1.5, settle: 2 }], leave: 2.25, end: 3.25 }
    const filter = zoomFilter([zoom], { width, height, fps, zoomBatchSize })
    const slow = Array.from(filter.matchAll(/between\(round\(t\*60\),(\d+),(\d+)\)/g), match => match.slice(1).map(Number))
    assert.ok(slow.length > 0)
    for (const [from, to] of [[75, 90], [120, 135]]) assert.ok(slow.every(([start, end]) => end < from || start > to), 'hold until frame ' + to)

    // Keep one row and column across the red bars. Measure brightness and colour
    // separately so switching filters cannot make a coloured edge jump.
    const script = join(directory, 'zoom.filter')
    await writeFile(script, [
      `[0:v]drawbox=200:0:8:400:red:fill,drawbox=0:240:640:8:red:fill,format=yuv420p,${filter},split[x][y]`,
      '[x]crop=iw:2:0:20[row]', '[y]crop=2:ih:620:0,transpose=cclock[column]', '[row][column]hstack[out]',
    ].join(';'))
    const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=white:s=${width}x${height}:r=${fps}:d=${frames / fps}`,
      filterComplexFileOption, script, '-map', '[out]', '-f', 'rawvideo', '-'], { encoding: 'buffer', maxBuffer: Infinity })
    function center(start, count, background) {
      let sum = 0, moment = 0
      for (let i = 0; i < count; i++) {
        const value = stdout[start + i] - background
        sum += value
        moment += i * value
      }
      return moment / sum
    }
    // Two rows of Y, then a half-width row each of U and V.
    const line = width + height
    assert.equal(stdout.length, frames * 3 * line)
    const ease = u => u * u * (19 - 2 * u) / (1 + 16 * u * u), smooth = u => u * u * (3 - 2 * u)
    const wide = { x: 0, y: 0, fraction: 1 }
    for (let frame = 0; frame < frames; frame++) {
      const y = frame * 3 * line, v = y + 2.5 * line
      for (const [at, axis, size, offset] of [[203.5, 'x', width, 0], [243.5, 'y', height, width]]) {
        // 4:2:0 has one colour sample per two pixels on each axis.
        let expected = at, color = at - 0.5
        for (const [start, end, curve, view] of [[0, 75, ease, first], [90, 120, smooth, second], [135, 195, ease, wide]]) {
          const weight = curve(Math.max(0, Math.min(1, (frame - start) / (end - start))))
          const project = pos => (pos - view[axis] * size) / view.fraction
          expected += weight * (project(at) - expected)
          color += weight * (project(at - 0.5) - color)
        }
        const luma = center(y + offset, size, 235)
        const chroma = 2 * center(v + offset / 2, size / 2, 128)
        assert.ok(Math.abs(luma - expected) < tolerance, `frame ${frame}: luma ${luma}, expected ${expected}`)
        assert.ok(Math.abs(chroma - color) < tolerance, `frame ${frame}: chroma ${chroma}, expected ${color}`)
      }
    }
  }
})
