import test from 'node:test'
import assert from 'node:assert/strict'
import { copyPlan, copyPoints, planScene, titleCardSeconds } from '../src/scene-edits.mjs'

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

test('graphics advice follows the last affected frame through cards, holds and repeated movie edits', () => {
  const graphics = { advice: 'Check GPU access.' }
  const movie = { fps: 30, duration: 4, graphics, chapters: [
    { start: 0, end: 2, graphics: { hardwareAccelerated: true } },
    { start: 2, contentStart: 3, end: 4, graphics },
  ] }
  // Both cuts keep the title card. Only the second keeps a frame of the affected recording.
  assert.equal(planScene({ cuts: [[3.01, 4]] }, movie, 0).chapter.graphics, undefined)
  const { chapter } = planScene({ cuts: [[1, 2], [3.02, 4]], card: { duration: 1 }, endHold: 1 }, movie, 30)
  assert.deepEqual(chapter.graphics, graphics)
  assert.deepEqual(chapter.graphicsRanges, [{ start: 4, end: 151 / 30, advice: graphics.advice }])

  const saved = { fps: 30, duration: chapter.end, graphics, chapters: [{ start: 0, end: 1 }, chapter] }
  assert.equal(planScene({ cuts: [[4, chapter.end]] }, saved, 0).chapter.graphics, undefined)
  // The hold alone still shows that frame.
  assert.deepEqual(planScene({ cuts: [[0, 121 / 30]] }, saved, 0).chapter.graphics, graphics)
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

test('a take splits for copying only before a keyframe that everything earlier in decoding order is shown before', () => {
  // Packets in decoding order: a number is the frame a packet shows, and `{ key }` a keyframe showing that frame.
  const frames = (...list) => list.map(frame => (typeof frame === 'number' ? { frame } : { frame: frame.key, key: true }))
  // x264's order: each group starts with its keyframe, and its later frames are decoded before the B-frames shown
  // ahead of them.
  assert.deepEqual(copyPoints(frames({ key: 0 }, 3, 1, 2, { key: 4 }, 7, 5, 6, { key: 8 }, 9), 10), [0, 4, 8, 10])
  // In an open group, frames shown before the keyframe are decoded after it.
  assert.deepEqual(copyPoints(frames({ key: 0 }, 1, { key: 4 }, 2, 3, 5), 6), [0, 6])
  // Frames off the frame clock, a frame shown twice, or a count that does not fill the take, give nothing to copy.
  assert.deepEqual(copyPoints(frames({ key: 0 }, 1, 2), 4), [])
  assert.deepEqual(copyPoints(frames({ key: 0 }, NaN, 2), 3), [])
  assert.deepEqual(copyPoints(frames({ key: 0 }, 2, 2, { key: 3 }, 1), 5), [])
})

test('a cut keeps whole groups of pictures to copy and encodes only the frames up to the nearest keyframe', () => {
  const points = [0, 30, 60, 90]
  assert.deepEqual(copyPlan(0, 45, points), [{ from: 0, to: 30, copy: true }, { from: 30, to: 45, copy: false }])
  assert.deepEqual(copyPlan(40, 90, points), [{ from: 40, to: 60, copy: false }, { from: 60, to: 90, copy: true }])
  assert.deepEqual(copyPlan(20, 70, points), [{ from: 20, to: 30, copy: false }, { from: 30, to: 60, copy: true }, { from: 60, to: 70, copy: false }])
  // Under three frames, x264 starts a piece on a different decoding clock, so the next group is encoded with them.
  assert.deepEqual(copyPlan(28, 90, points), [{ from: 28, to: 60, copy: false }, { from: 60, to: 90, copy: true }])
  assert.deepEqual(copyPlan(0, 62, points), [{ from: 0, to: 30, copy: true }, { from: 30, to: 62, copy: false }])
  assert.deepEqual(copyPlan(29, 90, [0, 30, 31, 60, 90]), [{ from: 29, to: 60, copy: false }, { from: 60, to: 90, copy: true }])
  assert.deepEqual(copyPlan(0, 61, [0, 30, 59, 60]), [{ from: 0, to: 30, copy: true }, { from: 30, to: 61, copy: false }])
  // Without a whole group to copy, every frame is encoded.
  assert.deepEqual(copyPlan(29, 61, points), [{ from: 29, to: 61, copy: false }])
  assert.deepEqual(copyPlan(5, 25, points), [{ from: 5, to: 25, copy: false }])
  assert.deepEqual(copyPlan(5, 25, []), [{ from: 5, to: 25, copy: false }])
})
