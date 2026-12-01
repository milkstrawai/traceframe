import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
