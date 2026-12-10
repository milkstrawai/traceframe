import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { reviewTake } from '../src/index.mjs'
import { runCommand } from '../src/ffmpeg.mjs'

test('whole-take review identifies blank video, silence, a short hold and damaged media', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-review-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'sample.mp4')
  const summary = join(dir, 'summary.json')
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    'color=black:s=160x120:d=1[b];color=white:s=160x120:d=4[w];[b][w]concat=n=2:v=1:a=0',
    '-f', 'lavfi', '-i', 'anullsrc', '-t', '5', '-c:v', 'libx264', '-c:a', 'aac', output])
  await writeFile(summary, JSON.stringify({
    output, duration: 5, marks: [{ name: 'done', at: 4.8 }],
    lines: [{ text: 'Go', start: 1, end: 2, click: { word: 'Go', at: 1.2 } }],
  }))
  const report = await reviewTake({ summary })
  assert.deepEqual(report.cues.map(cue => cue.kind), ['line', 'click', 'mark'])
  assert.deepEqual(report.findings.map(finding => finding.kind).sort(), ['black-screen', 'short-hold', 'silence', 'white-screen'])
  const blank = report.findings.filter(finding => finding.kind.endsWith('-screen'))
  assert.deepEqual(blank.map(({ kind, at }) => [kind, at]), [['black-screen', 0], ['white-screen', 1]])
  await writeFile(summary, JSON.stringify({ output, duration: 5,
    chapters: [{ id: 'first', start: 0, end: 1 }, { id: 'next', start: 1, end: 5 }],
    marks: [{ name: 'complete', at: 1, scene: 'first' }] }))
  const { findings } = await reviewTake({ summary })
  assert.deepEqual(findings.filter(item => item.kind === 'short-hold').map(item => item.scene), ['first'])
  await writeFile(output, 'damaged')
  assert.ok((await reviewTake({ summary })).findings.some(finding => finding.kind === 'decode-error'))
})

test('review rejects stale timing and promised audio, and accepts matching silent media', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-review-media-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'silent.mp4'), summary = join(dir, 'take.json')
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=96x64:r=30:d=1', '-c:v', 'libx264', output])
  const take = { output, duration: 1, fps: 30 }
  for (const [change, message] of [[{ duration: 8, marks: [{ at: 5, name: 'late' }] }, /duration/], [{ audio: true }, /audio/]]) {
    await writeFile(summary, JSON.stringify({ ...take, ...change }))
    const report = await reviewTake({ summary })
    assert.equal(report.duration, 1)
    assert.deepEqual(report.cues, [])
    assert.equal(report.findings[0].kind, 'media-mismatch')
    assert.match(report.findings[0].message, message)
  }
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
  await assert.rejects(promisify(execFile)(process.execPath, [cli, 'review', summary]), error =>
    error.code === 1 && JSON.parse(error.stdout).findings[0].kind === 'media-mismatch')
  await writeFile(summary, JSON.stringify({ output, duration: 1.001 }))
  assert.deepEqual((await reviewTake({ summary })).findings, [])
})

test('review flags a title card too short for its title, and repeats choppy scrolls and unchanged pages', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-review-card-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'cards.mp4'), summary = join(dir, 'take.json')
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=96x64:r=30:d=8', '-c:v', 'libx264', output])
  const chapters = [
    { id: 'setup', title: 'Set up the account', start: 0, contentStart: 1, end: 3 },
    { id: 'reply', title: 'Review the reply', start: 3, contentStart: 5.49, end: 8 },
  ]
  const choppyScrolls = [{ start: 6, end: 6.8, motionFps: 27, longestFreezeMs: 50, scene: 'reply' }]
  const lines = [
    { text: 'Set it up.', start: 1.2, end: 2, overrun: 0, scene: 'setup' },
    { text: 'Send the reply.', start: 5.6, end: 6.6, overrun: 0, pageUnchanged: true, scene: 'reply' },
  ]
  await writeFile(summary, JSON.stringify({ output, duration: 8, fps: 30, chapters, lines, choppyScrolls }))
  const { findings } = await reviewTake({ summary })
  assert.deepEqual(findings.filter(item => ['short-title-card', 'choppy-scroll', 'page-unchanged'].includes(item.kind)), [
    { kind: 'short-title-card', at: 0, end: 1, minimum: 2.5, scene: 'setup' },
    { kind: 'page-unchanged', at: 5.6, end: 6.6, line: 2, scene: 'reply' },
    { kind: 'choppy-scroll', at: 6, end: 6.8, motionFps: 27, longestFreezeMs: 50, scene: 'reply' },
  ])
})

test('review leaves title cards out of blank-picture and silence findings', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-review-cards-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'cards.mp4'), summary = join(dir, 'take.json')
  // A black card that the scene's first 0.3 seconds continue, red content, a white card, then blue content. The
  // sound is silent for 7 seconds, then plays 2 seconds of tone, then is silent for the last 4.
  const pictures = [['black', 2.8], ['red', 5.2], ['white', 2.5], ['blue', 2.5]]
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    pictures.map(([color, seconds], i) => `color=${color}:s=96x64:r=30:d=${seconds}[p${i}]`).join(';') + ';'
      + pictures.map((_, i) => `[p${i}]`).join('') + `concat=n=${pictures.length}:v=1:a=0`,
    '-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*440*t)*between(t\\,7\\,9):s=48000:d=13',
    '-c:v', 'libx264', '-c:a', 'aac', output])
  const chapters = [
    { id: 'one', title: 'One', start: 0, contentStart: 2.5, end: 8 },
    { id: 'two', title: 'Two', start: 8, contentStart: 10.5, end: 13 },
  ]
  const detected = async (chapters) => {
    await writeFile(summary, JSON.stringify({ output, duration: 13, fps: 30, chapters }))
    return (await reviewTake({ summary })).findings.map(({ kind, at, end }) => [kind, Math.round(at * 10) / 10, Math.round(end * 10) / 10])
  }
  // Without the cards in the summary, all four stretches are found.
  assert.deepEqual(await detected(chapters.map(({ contentStart, ...chapter }) => chapter)),
    [['black-screen', 0, 2.8], ['silence', 0, 7], ['white-screen', 8, 10.5], ['silence', 9, 13]])
  // With them, the white card and the silence over it are left out. The black picture and the silence that run on
  // past the first card are kept from its end, while they last long enough to report.
  assert.deepEqual(await detected(chapters), [['black-screen', 2.5, 2.8], ['silence', 2.5, 7]])
})

test('review measures a blank picture that lasts to the end of the movie to its end', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-review-end-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'end.mp4'), summary = join(dir, 'take.json')
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=96x64:r=30:d=1[a];color=black:s=96x64:r=30:d=0.3[b];[a][b]concat',
    '-c:v', 'libx264', output])
  await writeFile(summary, JSON.stringify({ output, duration: 1.3, fps: 30 }))
  const { findings } = await reviewTake({ summary })
  assert.deepEqual(findings.filter(({ kind }) => kind === 'black-screen').map(({ at, end }) => [at, end]), [[1, 1.3]])
})

test('a visible final caption gives reading time, and a later mark starts its own hold', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-review-hold-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'held.mp4'), summary = join(dir, 'take.json')
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=96x64:r=30:d=8', '-c:v', 'libx264', output])
  const take = { output, duration: 8, captions: [{ text: 'Saved', start: 4.5, end: 8 }] }
  await writeFile(summary, JSON.stringify(take))
  assert.deepEqual((await reviewTake({ summary })).findings, [])
  await writeFile(summary, JSON.stringify({ ...take, lines: [{ text: 'Done', start: 7 }],
    marks: [{ name: 'ready', at: 7.5 }] }))
  assert.deepEqual((await reviewTake({ summary })).findings, [{ kind: 'short-hold', at: 7.5, end: 8 }])
})
