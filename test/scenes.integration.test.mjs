import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { recordScenes } from '../src/index.mjs'
import { runCommand } from '../src/ffmpeg.mjs'

test('retakes one chapter, preserves two recordings, and rebuilds title, audio and chapter times', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe scene-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'demo.html'), '<body style="background:coral">Example</body>')
  const flow = "export default async ({wait,mark}) => {mark('shown'); await wait(0.15)}"
  await writeFile(join(dir, 'flow.mjs'), flow)
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=700:duration=1', join(dir, 'tone.wav')])
  const manifest = join(dir, 'scenes.json')
  const scenes = ['one', 'two', 'three'].map(id => ({ id, title: 'Chapter #' + id, record: { url: 'demo.html', flow: 'flow.mjs' } }))
  scenes[1].record.audio = { path: 'tone.wav' }
  const project = { defaults: { preset: 'draft', viewportWidth: 240, viewportHeight: 160 }, scenes }
  const run = retake => recordScenes({ manifest, retake })
  await writeFile(manifest, JSON.stringify(project))
  const first = await run()
  const bytes = await Promise.all(first.chapters.map(c => readFile(c.take)))
  scenes[1].card = { duration: 1, background: 'white' }
  await writeFile(manifest, JSON.stringify(project))
  const second = await run(['two'])
  assert.equal(second.chapters[0].take, first.chapters[0].take)
  assert.equal(second.chapters[2].take, first.chapters[2].take)
  assert.notEqual(second.chapters[1].take, first.chapters[1].take)
  for (const i of [0, 2]) assert.deepEqual(await readFile(second.chapters[i].take), bytes[i])
  assert.ok(Math.abs(second.chapters[1].contentStart - second.chapters[1].start - 1) < 1e-6)
  assert.equal(second.chapters[2].start, second.chapters[1].end)
  assert.ok(second.marks.every((m, i) => m.scene === scenes[i].id && m.at >= second.chapters[i].contentStart))
  const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-show_chapters', '-show_streams', '-of', 'json', second.output])
  const probe = JSON.parse(stdout)
  assert.deepEqual(probe.chapters.map(c => c.tags.title), scenes.map(s => s.title))
  assert.ok(probe.streams.some(s => s.codec_type === 'audio'))
  for (const [i, chapter] of probe.chapters.entries()) assert.ok(Math.abs(Number(chapter.start_time) - second.chapters[i].start) < 0.0011)
  await runCommand('ffmpeg', ['-v', 'error', '-xerror', '-i', second.output, '-f', 'null', '-'])
  const master = await readFile(second.output)
  scenes[1].record.url = 'file:///missing-traceframe-scene.html'
  await writeFile(manifest, JSON.stringify(project))
  await assert.rejects(run(['two']))
  assert.deepEqual(await readFile(second.output), master)
  scenes[1].record.url = 'demo.html'
  await writeFile(manifest, JSON.stringify(project))
  const resumed = await run()
  assert.deepEqual(resumed.chapters.map(c => c.take), second.chapters.map(c => c.take))
})
