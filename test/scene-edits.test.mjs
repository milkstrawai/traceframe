import test from 'node:test'
import assert from 'node:assert/strict'
import { planScene, titleCardSeconds } from '../src/scene-edits.mjs'

test('a title card without a duration stays up for its reading time', () => {
  assert.equal(titleCardSeconds('Pay'), 2.5)
  assert.equal(titleCardSeconds(' ' + 'x'.repeat(40) + ' '), 3.4)
  assert.equal(titleCardSeconds('ادفع الفاتورة الآن من صفحة الحساب ثم راجع الرصيد!'), 4.1)
  // The vowel signs combine with their letters: 49 characters as read, 77 code points.
  assert.equal(titleCardSeconds('اِدْفَعِ الفَاتُورَةَ الآنَ مِنْ صَفْحَةِ الحِسَابِ ثُمَّ رَاجِعِ الرَّصِيدَ!'), 4.1)
  const take = { fps: 30, duration: 2 }
  const long = 'Review the invoice, then confirm the new balance'
  assert.equal(planScene({ id: 'a', title: long, card: {} }, take, 0).chapter.contentStart, 4)
  assert.equal(planScene({ id: 'a', title: long, card: { duration: 1 } }, take, 0).chapter.contentStart, 1)
})

test('choppy scrolls move onto the assembled timeline unless a cut removes them', () => {
  const take = { fps: 30, duration: 5, choppyScrolls: [
    { start: 1.2, end: 1.8, motionFps: 20, longestFreezeMs: 90 }, { start: 3, end: 3.5, motionFps: 27, longestFreezeMs: 50 },
  ] }
  const { choppyScrolls } = planScene({ id: 'demo', title: 'Demo', card: { duration: 1 }, cuts: [[1, 2]] }, take, 30)
  // The scene starts 1 s into the movie behind a 1-second card, and the cut removes 1 s before the kept scroll.
  assert.deepEqual(choppyScrolls, [{ start: 4, end: 4.5, motionFps: 27, longestFreezeMs: 50, scene: 'demo' }])

  // A scroll that ends 10 ms after a cut leaves less than a frame at 60 FPS, which is dropped.
  const grazing = { fps: 60, duration: 5, choppyScrolls: [{ start: 1.5, end: 2.01, motionFps: 27, longestFreezeMs: 50 }] }
  assert.deepEqual(planScene({ id: 'demo', cuts: [[1, 2]] }, grazing, 0).choppyScrolls, [])
  // A frame and a fifth past the cut remain and are kept.
  grazing.choppyScrolls[0].end = 2 + 1.2 / 60
  assert.equal(planScene({ id: 'demo', cuts: [[1, 2]] }, grazing, 0).choppyScrolls.length, 1)
  // Adjacent cuts that together cover a scroll leave nothing of it.
  assert.deepEqual(planScene({ id: 'demo', cuts: [[1, 1.5], [1.5, 2]] }, take, 0).choppyScrolls.map(({ start }) => start), [2])
})

test('each authored caption appears once across cuts, even when another has the same text', () => {
  const take = { fps: 30, duration: 5, captions: [
    { start: 0.5, end: 2.5, text: 'Saved' }, { start: 1, end: 2, text: 'Removed' },
    { start: 2.5, end: 5, text: 'Saved' },
  ] }
  const { captions } = planScene({ id: 'demo', cuts: [[1, 2], [3, 4]], endHold: 3 }, take, 0)
  assert.deepEqual(captions, [
    { start: 0.5, end: 1.5, text: 'Saved', scene: 'demo' },
    { start: 1.5, end: 6, text: 'Saved', scene: 'demo' },
  ])
})

test('an off-frame wait preserves adjacent speech and puts ready at the splice', () => {
  const take = { fps: 30, duration: 3, marks: [{ name: 'wait', at: 0.99 }, { name: 'ready', at: 1.99 }],
    lines: [{ start: 0.1, end: 0.989, overrun: 1.8 }, { start: 1.991, end: 2.2 }],
    captions: [{ start: 2.5, end: 3, text: 'result' }] }
  const edit = planScene({ id: 'a', cuts: [['wait', 'ready']], endHold: 1 }, take, 30)
  assert.deepEqual(edit.marks, [{ name: 'ready', at: 2, scene: 'a' }])
  assert.equal(edit.lines.length, 2)
  assert.ok(Math.abs(edit.lines[0].overrun - (1.8 - 29 / 30)) < 1e-9)
  assert.equal(edit.captions[0].end, edit.chapter.end)
  assert.throws(() => planScene({ cuts: [[0.15, 1.5]] }, take, 0), /splits a narration line/)
})

test('speech that ends or starts on a rounded frame tick survives a neighboring cut', () => {
  const line = { start: 0.4, end: 0.4 + 4800 / 24000 }
  const take = { fps: 30, duration: 3, lines: [line] }
  assert.equal(planScene({ cuts: [[0.61, 1.6]] }, take, 0).lines[0].end, 0.6)
  assert.equal(planScene({ cuts: [[0.6, 1.6]] }, take, 0).lines[0].end, 0.6)
  take.lines = [{ start: 0.7 + 0.2, end: 1.5 }]
  assert.equal(planScene({ cuts: [[0.1, 0.89]] }, take, 0).lines[0].start, 0.1)
})
