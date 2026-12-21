import test from 'node:test'
import assert from 'node:assert/strict'

import { captionY } from '../src/captions.mjs'

const viewport = { width: 1280, height: 800 }
// A caption at the bottom, 32 pixels above the edge.
const caption = { start: 1, end: 3, box: { x: 400, y: 715, width: 480, height: 53 } }
const trace = ({ moves = [], targets = [] } = {}) => ({ initialPointer: { x: 320, y: 720 }, moves, clicks: [], targets })
// The caption's top edge at the bottom (715) or at the top (32).
const position = (caption, trace) => (captionY(caption, trace, viewport) === 715 ? 'bottom' : 'top')
const saveBar = { x: 560, y: 650, width: 160, height: 56 }

test('keeps a caption at the bottom when nothing in use is there', () => {
  assert.equal(position(caption, trace()), 'bottom')
  assert.equal(position(caption, trace({ targets: [{ at: 0, box: { x: 560, y: 80, width: 160, height: 40 } }] })), 'bottom')
})

test('moves a caption to the top when it would cover the element in use', () => {
  assert.equal(position(caption, trace({ targets: [{ at: 2, box: saveBar }] })), 'top')
  // Once the pointer sets off for another element, the first is no longer in use.
  const used = trace({ targets: [{ at: 0, box: saveBar }, { at: 0.5, box: { x: 40, y: 40, width: 80, height: 30 } }] })
  assert.equal(position(caption, used), 'bottom')
  // An element used only after the caption has gone does not count.
  assert.equal(position(caption, trace({ targets: [{ at: 3.5, box: saveBar }] })), 'bottom')
})

test('moves a caption to the top when the pointer moves through it, but not for a resting pointer', () => {
  const across = { at: 1.5, duration: 0.8, from: { x: 100, y: 740 }, to: { x: 1200, y: 740 } }
  assert.equal(position(caption, trace({ moves: [across] })), 'top')
  assert.equal(position(caption, trace({ moves: [{ ...across, progress: 0.05 }] })), 'bottom')
  const done = { at: 0, duration: 0.5, from: { x: 100, y: 100 }, to: { x: 600, y: 740 } }
  assert.equal(position(caption, trace({ moves: [done] })), 'bottom')
})

test('stays at the bottom when the top would cover as much', () => {
  const tall = { x: 0, y: 0, width: 1280, height: 800 }
  assert.equal(position(caption, trace({ targets: [{ at: 0, box: tall }] })), 'bottom')
})

test('an element stops being in use when the pointer moves elsewhere or the page scrolls', () => {
  assert.equal(position(caption, trace({ targets: [{ at: 0, box: saveBar }, { at: 0.5 }] })), 'bottom')
})

test('the flow can fix a caption at either edge', () => {
  assert.equal(captionY({ ...caption, position: 'top' }, trace(), viewport), 32)
  assert.equal(captionY({ ...caption, position: 'bottom' }, trace({ targets: [{ at: 2, box: saveBar }] }), viewport), 715)
})

test('a passive result near the bottom takes priority over the pointer', () => {
  const viewport = { width: 500, height: 400 }
  const box = { x: 50, y: 320, width: 400, height: 50 }
  const line = { start: 0, end: 1, box, avoid: { x: 100, y: 330, width: 80, height: 20 } }
  const trace = { targets: [{ at: 0, box: { x: 90, y: 30, width: 100, height: 40 } }], moves: [] }
  assert.equal(captionY(line, trace, viewport), 30)
  assert.equal(captionY({ ...line, position: 'bottom' }, trace, viewport), 320)
})

// Where the page changed, as page-changes.mjs gives it: each 8-pixel cell that any of `rects` touches.
function changedIn(...rects) {
  const columns = viewport.width / 8, rows = viewport.height / 8, cells = new Uint8Array(columns * rows)
  for (const { x, y, width, height } of rects) {
    for (let row = Math.floor(y / 8); row < Math.ceil((y + height) / 8); row++) {
      for (let column = Math.floor(x / 8); column < Math.ceil((x + width) / 8); column++) cells[row * columns + column] = 1
    }
  }
  return { columns, rows, cells }
}

test('keeps a caption clear of what changed on the page, before the element in use', () => {
  // A menu opens near the bottom from a button at the top, which the pointer just pressed.
  const menu = { x: 500, y: 560, width: 240, height: 200 }
  const button = trace({ targets: [{ at: 1, box: { x: 560, y: 20, width: 160, height: 40 } }] })
  assert.equal(position({ ...caption, changed: { during: changedIn(menu) } }, button), 'top')
  // Without seeing the change, the caption would keep clear of the button instead.
  assert.equal(position(caption, button), 'bottom')
  // A blinking caret or a small spinner is too little to decide it.
  assert.equal(position({ ...caption, changed: { during: changedIn({ x: 620, y: 730, width: 2, height: 20 }, { x: 700, y: 730, width: 24, height: 24 }) } }, button), 'bottom')
  // When the whole page changed, as on a new page, the element in use decides.
  assert.equal(position({ ...caption, changed: { during: changedIn({ x: 0, y: 0, width: 1280, height: 800 }) } }, button), 'bottom')
  // A result the flow names comes first.
  assert.equal(position({ ...caption, changed: { during: changedIn(menu) }, avoid: { x: 600, y: 40, width: 80, height: 20 } }, trace()), 'bottom')
})

test('what changes while a caption shows comes before what changed just before it', () => {
  // A banner at the bottom went away before the caption, and a menu opens at the top while it shows.
  const banner = { x: 0, y: 700, width: 1280, height: 100 }, menu = { x: 500, y: 30, width: 240, height: 120 }
  assert.equal(position({ ...caption, changed: { during: changedIn(menu), before: changedIn(banner) } }, trace()), 'bottom')
  // With nothing new while it shows, what changed before decides.
  assert.equal(position({ ...caption, changed: { before: changedIn(banner) } }, trace()), 'top')
})

test('a cell the caption covers in part counts in part', () => {
  // At 1440×900 the cells do not line up with the caption's edges the same way at the top and the bottom. With the
  // whole page changed, both cover as much, and the element in use, at the bottom, decides.
  const viewport = { width: 1440, height: 900 }
  const box = { x: 480, y: 815, width: 480, height: 53 }
  const columns = 180, rows = 113
  const changed = { during: { columns, rows, cells: new Uint8Array(columns * rows).fill(1) } }
  const target = { at: 0, box: { x: 600, y: 820, width: 100, height: 30 } }
  assert.equal(captionY({ start: 1, end: 3, box, changed }, { moves: [], targets: [target] }, viewport), 32)
})
