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
  // A black card that the scene's first 0.3 seconds continue, red content, a gray card that the scene's first 2.5
  // seconds continue, then blue content. The sound is silent for 7 seconds, then plays 2 seconds of tone, then is
  // silent for the last 6. Silence counts only while the picture stays still: from 2.8 seconds, and from 8 to 13.
  const pictures = [['black', 2.8], ['red', 5.2], ['gray', 5], ['blue', 2]]
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    pictures.map(([color, seconds], i) => `color=${color}:s=96x64:r=30:d=${seconds}[p${i}]`).join(';') + ';'
      + pictures.map((_, i) => `[p${i}]`).join('') + `concat=n=${pictures.length}:v=1:a=0`,
    '-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*440*t)*between(t\\,7\\,9):s=48000:d=15',
    '-c:v', 'libx264', '-c:a', 'aac', output])
  const chapters = [
    { id: 'one', title: 'One', start: 0, contentStart: 2.5, end: 8 },
    { id: 'two', title: 'Two', start: 8, contentStart: 10.5, end: 15 },
  ]
  const detected = async (chapters) => {
    await writeFile(summary, JSON.stringify({ output, duration: 15, fps: 30, chapters }))
    return (await reviewTake({ summary })).findings.map(({ kind, at, end }) => [kind, Math.round(at * 10) / 10, Math.round(end * 10) / 10])
  }
  // Without the cards in the summary, all three stretches are found.
  assert.deepEqual(await detected(chapters.map(({ contentStart, ...chapter }) => chapter)),
    [['black-screen', 0, 2.8], ['silence', 2.8, 7], ['silence', 9, 13]])
  // With them, what runs on past a card is kept from its end, while it lasts long enough to report: the black picture,
  // but not the 2.5 seconds of silence after the gray card.
  assert.deepEqual(await detected(chapters), [['black-screen', 2.5, 2.8], ['silence', 2.8, 7]])
})

test('review reports flashes, not sparse pages, and silence only while the picture stays still', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-review-flash-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'flash.mp4'), summary = join(dir, 'take.json')
  // A dark page shows an unstyled white page for 0.3 seconds, as a dev server's pages can between pages. Then, all
  // silent, a box moves across a white page for 5 seconds and rests on it for 5: a page about 96% white.
  const parts = [
    'color=0x202020:s=160x96:r=30:d=1',
    'color=white:s=160x96:r=30:d=0.3,drawbox=y=0:w=160:h=8:color=black:t=fill',
    'color=0x202020:s=160x96:r=30:d=1',
    "color=white:s=160x96:r=30:d=5[white];color=black:s=24x24:r=30:d=5[box];[white][box]overlay=x='t*24':y=36",
    'color=white:s=160x96:r=30:d=5,drawbox=x=120:y=36:w=24:h=24:color=black:t=fill',
  ]
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', parts.map((part, i) => `${part}[p${i}]`).join(';') + ';'
    + parts.map((_, i) => `[p${i}]`).join('') + `concat=n=${parts.length}:v=1:a=0`,
  '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '12.3', '-c:v', 'libx264', '-c:a', 'aac', output])
  await writeFile(summary, JSON.stringify({ output, duration: 12.3, fps: 30 }))
  const { findings } = await reviewTake({ summary })
  assert.deepEqual(findings.map(({ kind, at, end }) => [kind, Math.round(at * 10) / 10, Math.round(end * 10) / 10]),
    [['white-flash', 1, 1.3], ['silence', 7.3, 12.3]])
})

test('review sees thin lines, does not let a blinking caret hide silence, and leaves out its own last frame', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-review-thin-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const review = async (name, filter, seconds = 6) => {
    const output = join(dir, name + '.mp4'), summary = join(dir, name + '.json')
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', filter, '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo',
      '-t', String(seconds), '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', output])
    await writeFile(summary, JSON.stringify({ output, duration: seconds, fps: 30 }))
    return (await reviewTake({ summary })).findings.map(({ kind }) => kind)
  }
  // A white page with two 1-pixel rules, at scale 1, is not blank. Both pages are silent and still.
  assert.deepEqual(await review('rules', 'color=white:s=1280x800:r=30,drawbox=y=200:w=1280:h=1:color=black:t=fill,drawbox=y=600:w=1280:h=1:color=black:t=fill'), ['silence'])
  // A 2-pixel caret blinking in a text field, at scale 2, on a wide page and on a phone.
  assert.deepEqual(await review('caret', "color=white:s=2560x1600:r=30,drawbox=y=0:w=1280:h=800:color=0xdddddd:t=fill,drawbox=x=1280:y=800:w=4:h=40:color=black:t=fill:enable='lt(mod(t,1),0.5)'"), ['silence'])
  assert.deepEqual(await review('phone', "color=white:s=780x1688:r=30,drawbox=y=0:w=780:h=400:color=0xdddddd:t=fill,drawbox=x=380:y=800:w=4:h=40:color=black:t=fill:enable='lt(mod(t,1),0.5)'"), ['silence'])
  // A dark page that turns mostly white for its last half second, at 301 frames: FFmpeg 5 and 6 print the gray frame
  // review adds after the last as 10.0333, a moment before the movie's end, which made the change look like a flash.
  assert.deepEqual(await review('end', "color=0x202020:s=640x400:r=30,drawbox=y=40:w=640:h=360:color=white:t=fill:enable='gte(t,9.5)'", 301 / 30), ['silence'])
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
