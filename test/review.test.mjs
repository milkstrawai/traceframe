import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { recordScenes, reviewTake } from '../src/index.mjs'
import { flashes } from '../src/review.mjs'

// Frames at 30 FPS from runs of [share, frame count].
function frames(...runs) {
  const list = []
  for (const [share, count] of runs) for (let k = 0; k < count; k++) list.push({ at: list.length / 30, share })
  return list
}

test('finds a flash of 2 frames to a second, much whiter than the frame before it', () => {
  assert.deepEqual(flashes(frames([0, 30], [90, 6], [0, 30]), 30), [[1, 1.2]])
  // A whole second is a flash; one frame, or a frame more than a second, is not; neither is a change that stays.
  assert.deepEqual(flashes(frames([0, 30], [90, 30], [0, 30]), 30), [[1, 2]])
  assert.deepEqual(flashes(frames([0, 30], [90, 1], [0, 30]), 30), [])
  assert.deepEqual(flashes(frames([0, 30], [90, 31], [0, 30]), 30), [])
  assert.deepEqual(flashes(frames([0, 30], [90, 30]), 30), [])
  // Too small a step up, or down: a lasting change that dips a little after it, as when a caption appears, is not one.
  assert.deepEqual(flashes(frames([10, 30], [55, 6], [10, 30]), 30), [])
  assert.deepEqual(flashes(frames([0, 30], [50, 6], [49, 30]), 30), [])
  assert.deepEqual(flashes(frames([0, 30], [52, 9], [48, 30]), 30), [])
  // A page whose picture arrives late, settling lower than its first paint, is not one either.
  assert.deepEqual(flashes(frames([29, 30], [99, 15], [66, 30]), 30), [])
  // The page can settle at another level after it, and rise or fall through frames in between.
  assert.deepEqual(flashes(frames([0, 30], [100, 6], [50, 30]), 30), [[1, 1.2]])
  assert.deepEqual(flashes(frames([0, 30], [100, 5], [70, 1], [0, 30]), 30), [[1, 1.2]])
  assert.deepEqual(flashes(frames([0, 30], [100, 1], [50, 5], [0, 30]), 30), [[1, 1.2]])
  assert.deepEqual(flashes(frames([0, 30], [100, 3], [80, 1], [60, 1], [40, 1], [20, 30]), 30), [[1, 35 / 30]])
  assert.deepEqual(flashes(frames([0, 30], [60, 1], [100, 2], [20, 30]), 30), [[1, 1.1]])
})

test('finds a flash inside a longer change', () => {
  // The page turns half white for two seconds, and flashes fully white within it.
  assert.deepEqual(flashes(frames([0, 30], [50, 60], [100, 6], [50, 30]), 30), [[3, 3.2]])
})

test('a summary or manifest that cannot be read is named in the error', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-json-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'take.json')
  for (const [text, problem] of [['', /is empty/], ['null', /names no output video/], ['{"a":1,}', /line 1 column 8/]]) {
    await writeFile(path, text)
    await assert.rejects(reviewTake({ summary: path }), error => error.message.startsWith(path) && problem.test(error.message) && error.code === 'INVALID_FILE')
  }
  await writeFile(path, 'line 98 column 98')
  await assert.rejects(recordScenes({ manifest: path }), { code: 'INVALID_FILE', message: path + ' is not valid JSON.' })
  await writeFile(path, 'null')
  await assert.rejects(recordScenes({ manifest: path }), { code: 'INVALID_SCENE', message: path + ' must be an object.' })
})
