import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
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
  scenes[1].record.url = join(dir, 'demo.html')
  scenes[1].record.audio = { path: 'tone.wav' }
  const project = { defaults: { preset: 'draft', viewportWidth: 240, viewportHeight: 160 }, scenes }
  const events = []
  const run = retake => recordScenes({ manifest, retake, onProgress: event => events.push(event) })
  await writeFile(manifest, JSON.stringify(project))
  const first = await run()
  assert.ok(events.some(e => e.scene === 'one' && e.phase === 'capture'))
  assert.ok(events.some(e => e.scene === 'two' && e.phase === 'export' && e.seconds > 0))
  assert.ok(events.some(e => e.scene === 'three' && e.phase === 'assembly' && e.seconds > 0))
  assert.ok(events.some(e => !e.scene && e.phase === 'export' && e.seconds > 0))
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
  scenes[1].record.url = join(dir, 'demo.html')
  await writeFile(manifest, JSON.stringify(project))
  const resumed = await run()
  assert.deepEqual(resumed.chapters.map(c => c.take), second.chapters.map(c => c.take))
})

test('retakes reload imported flow helpers and an aborted retake leaves the saved selection usable', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-retake-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const manifest = join(directory, 'project.json')
  const helper = join(directory, 'helper.mjs')
  await writeFile(join(directory, 'flow.mjs'), "import { label } from './helper.mjs'; export default async ({ mark, wait }) => { mark(label); await wait(0.1) }")
  await writeFile(manifest, JSON.stringify({ defaults: { viewportWidth: 160, viewportHeight: 120, preset: 'draft' },
    scenes: [{ id: 'demo', title: 'Demo', record: { flow: 'flow.mjs', url: 'data:text/html,Demo' } }] }))
  await writeFile(helper, "export const label = 'first'")
  assert.equal((await recordScenes({ manifest })).marks[0].name, 'first')
  await writeFile(helper, "export const label = 'second'")
  const reason = new Error('stop this retake')
  const controller = new AbortController()
  await assert.rejects(recordScenes({ manifest, retake: ['demo'], signal: controller.signal, onProgress(event) {
    if (event.phase === 'capture') controller.abort(reason)
  } }), error => error === reason)
  assert.equal((await recordScenes({ manifest })).marks[0].name, 'first')
  assert.equal((await recordScenes({ manifest, retake: ['demo'] })).marks[0].name, 'second')
})

test('cuts named waits on frame boundaries and holds the last kept picture', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-edit-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const input = join(dir, 'sample.mp4')
  const tones = 'aevalsrc=0.3*sin(2*PI*(440+440*gte(t\\,2))*t):d=3'
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=30:d=3',
    '-f', 'lavfi', '-i', tones, '-c:v', 'libx264', '-c:a', 'aac', input])
  const take = {
    output: input, width: 160, height: 120, duration: 3, fps: 30, audio: true,
    marks: [{ name: 'wait', at: 1 }, { name: 'ready', at: 2 }],
    lines: [{ text: 'Done', start: 2.1, end: 2.6, click: { word: 'Done', at: 2.2 } }],
    captions: [{ text: 'Result', start: 2.2, end: 2.8 }],
  }
  await writeFile(join(dir, 'take.json'), JSON.stringify(take))
  const scene = { id: 'demo', title: 'Demo', take: 'take.json', cuts: [['wait', 'ready']], endHold: 1 }
  const manifest = join(dir, 'project.json')
  await writeFile(manifest, JSON.stringify({ scenes: [scene] }))
  const result = await recordScenes({ manifest })
  assert.equal(result.duration, 3)
  assert.deepEqual(result.marks, [{ name: 'ready', at: 1, scene: 'demo' }])
  assert.ok(Math.abs(result.lines[0].click.at - 1.2) < 1e-6)
  assert.ok(Math.abs(result.captions[0].start - 1.2) < 1e-6)
  const { stderr } = await runCommand('ffmpeg', ['-hide_banner', '-i', result.output,
    '-vf', 'freezedetect=n=-45dB:d=0.8', '-an', '-f', 'null', '-'])
  const freeze = stderr.match(/freeze_start: ([\d.]+)/)
  assert.ok(freeze && Math.abs(Number(freeze[1]) - 2) < 0.1, 'the last second shows the held result')
  const { stdout: pcm } = await runCommand('ffmpeg', ['-v', 'error', '-i', result.output, '-map', '0:a:0',
    '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { encoding: 'buffer' })
  for (const [second, frequency] of [[0.25, 440], [1.25, 880], [2.25, 0]]) {
    let crossings = 0
    for (let i = second * 8000; i < (second + 0.5) * 8000; i++) {
      if (pcm.readInt16LE(2 * i) <= 0 && pcm.readInt16LE(2 * i + 2) > 0) crossings++
    }
    assert.ok(Math.abs(2 * crossings - frequency) <= 2, 'expected ' + frequency + ' Hz at ' + second + ' s')
  }
  const alias = join(dir, 'alias')
  await symlink(dir, alias, 'junction')
  const original = await readFile(input)
  await assert.rejects(recordScenes({ manifest, output: join(alias, 'sample.mp4') }), /different path from each source/)
  assert.deepEqual(await readFile(input), original)
  scene.cuts = [[2.2, 2.4]]
  await writeFile(manifest, JSON.stringify({ scenes: [scene] }))
  await assert.rejects(recordScenes({ manifest }), /splits a narration line/)
})
