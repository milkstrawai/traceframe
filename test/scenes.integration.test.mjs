import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { recordScenes } from '../src/index.mjs'
import { encoderOptions } from '../src/config.mjs'
import { runCommand, x264Args } from '../src/ffmpeg.mjs'
import { withTemporaryDirectory } from './helpers.mjs'

async function frameHashes(path) {
  const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:v:0', '-f', 'framehash', '-'])
  return stdout.trim().split('\n').filter(line => !line.startsWith('#')).map(line => line.split(',').at(-1).trim())
}

// Checks the pitch of a movie's sound for half a second from each given time. Silence counts as 0 Hz.
async function assertTones(path, tones) {
  const { stdout: pcm } = await runCommand('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:a:0',
    '-ac', '1', '-ar', '8000', '-f', 's16le', '-'], { encoding: 'buffer' })
  for (const [second, frequency] of tones) {
    let crossings = 0
    for (let i = second * 8000; i < (second + 0.5) * 8000; i++) {
      if (pcm.readInt16LE(2 * i) <= 0 && pcm.readInt16LE(2 * i + 2) > 0) crossings++
    }
    assert.ok(Math.abs(2 * crossings - frequency) <= 2, 'expected ' + frequency + ' Hz at ' + second + ' s')
  }
}

test('checks option names across the manifest before opening the first take', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-options-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const manifest = join(dir, 'scenes.json')
  await assert.rejects(recordScenes({ manifest, retkae: [] }), { code: 'INVALID_SCENE', message: /retkae.*recordScenes/ })
  const signal = AbortSignal.abort(new Error('cancelled'))
  await assert.rejects(recordScenes({ manifest, retkae: [], signal }), error => error === signal.reason)
  const first = { id: 'one', title: 'One', take: 'never-opened.json' }
  const second = { id: 'two', title: 'Two', record: { url: 'index.html', flow: 'flow.mjs' } }
  for (const [root, scene, problem] of [
    [{ default: {} }, {}, /"default"/],
    [{ defaults: { viewportWidht: 300 } }, {}, /"viewportWidht".*defaults/],
    [{}, { endHlod: 2 }, /"endHlod".*scene two/],
    [{}, { endHold: -1 }, /scene two endHold/],
    [{}, { cuts: [1, 2] }, /scene two cuts/],
    [{}, { title: '' }, /scene two.*title/],
    [{}, { record: { flow: 'flow.mjs' } }, /scene two.*URL/],
    [{}, { card: { durration: 2 } }, /"durration".*scene two card/],
    [{}, { record: { autozoom: true } }, /"autozoom".*scene two record/],
    [{}, { record: { audio: { path: 'sound.wav', ofset: 1 } } }, /"ofset".*scene two record.audio/],
  ]) {
    await writeFile(manifest, JSON.stringify({ ...root, scenes: [first, { ...second, ...scene }] }))
    await assert.rejects(recordScenes({ manifest }), error => {
      assert.equal(error.code, 'INVALID_SCENE')
      assert.ok(error.message.includes(manifest))
      assert.match(error.message, problem)
      return true
    })
  }
})

test('retakes one chapter, preserves two recordings, and rebuilds title, audio and chapter times', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe scene-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'demo.html'), '<body style="background:coral">Example</body>')
  const flow = "export default async ({wait,mark}) => {mark('shown'); await wait(0.15)}"
  await writeFile(join(dir, 'flow.mjs'), flow)
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=700:duration=1', join(dir, 'tone.wav')])
  const manifest = join(dir, 'scenes.json')
  // FFmpeg's chapter metadata needs a backslash before these characters.
  const scenes = ['one', 'two', 'three'].map(id => ({ id, title: 'Chapter #' + id + ' \\ a;b=c', record: { url: 'demo.html', flow: 'flow.mjs' } }))
  scenes[0].record.gpu = 'off'
  scenes[1].record.url = join(dir, 'demo.html')
  scenes[1].record.audio = { path: 'tone.wav' }
  const project = { defaults: { preset: 'draft', viewportWidth: 240, viewportHeight: 160 }, scenes }
  const events = []
  const run = retake => recordScenes({ manifest, retake, onProgress: event => events.push(event) })
  await writeFile(manifest, JSON.stringify(project))
  const first = await run()
  assert.deepEqual(first.chapters[0].graphics, { hardwareAccelerated: false })
  assert.ok(events.some(e => e.scene === 'one' && e.phase === 'capture'))
  assert.ok(events.some(e => e.scene === 'two' && e.phase === 'export' && e.seconds > 0))
  assert.ok(events.some(e => e.scene === 'three' && e.phase === 'assembly' && e.seconds > 0))
  assert.ok(events.some(e => !e.scene && e.phase === 'export' && e.seconds > 0))
  const bytes = await Promise.all(first.chapters.map(c => readFile(c.take)))
  scenes[1].card = { duration: 1, background: 'white' }
  await writeFile(manifest, JSON.stringify(project))
  const second = await run(['two'])
  assert.deepEqual(second.chapters[0].graphics, first.chapters[0].graphics)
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
  for (const card of [{ duration: 0 }, 2, 'white', [1]]) {
    scenes[2].card = card
    await writeFile(manifest, JSON.stringify(project))
    await assert.rejects(run(), { code: 'INVALID_SCENE', message: /scene three card/ }, JSON.stringify(card))
  }
  scenes[2].card = { background: 'black' }
  await writeFile(manifest, JSON.stringify(project))
  const resumed = await run()
  assert.deepEqual(resumed.chapters.map(c => c.take), second.chapters.map(c => c.take))
  assert.ok(Math.abs(resumed.chapters[2].contentStart - resumed.chapters[2].start - 2.5) < 1e-6)
})

test('keeps each imported graphics report and gives each distinct warning once in the movie summary', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-graphics-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const manifest = join(directory, 'project.json')
  const take = { output: 'sample.mp4', width: 160, height: 120, duration: 1, fps: 30 }
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=30:d=1', '-c:v', 'libx264', join(directory, take.output)])
  const fallback = { hardwareAccelerated: false, fallbackReason: 'software-rendering', adapter: 'Test GPU', advice: 'Check GPU access.' }
  const unknown = { hardwareAccelerated: false, fallbackReason: 'graphics-check-unavailable', advice: 'Check the renderer.' }
  const reports = [
    { hardwareAccelerated: true, renderer: 'Test GPU' }, { hardwareAccelerated: false }, undefined,
    fallback, unknown, { ...fallback, advice: fallback.advice + '\r\n' },
  ]
  const scenes = []
  for (const [i, graphics] of reports.entries()) {
    const file = `take-${i}.json`
    await writeFile(join(directory, file), JSON.stringify({ ...take, graphics }))
    scenes.push({ id: `scene-${i}`, title: `Scene ${i}`, take: file })
  }
  await writeFile(manifest, JSON.stringify({ scenes: scenes.slice(0, 3) }))
  const clean = await recordScenes({ manifest })
  assert.equal(clean.graphics, undefined)
  assert.ok(!('graphics' in clean.chapters[2]))

  await writeFile(manifest, JSON.stringify({ scenes }))
  const movie = await recordScenes({ manifest })
  assert.deepEqual(movie.chapters.map(chapter => chapter.graphics), reports)
  assert.deepEqual(movie.graphics, { advice: `${fallback.advice}\n${unknown.advice}` })

  // A saved movie can bring back several of the same warnings together.
  await writeFile(join(directory, 'movie.json'), JSON.stringify(movie))
  const saved = { id: 'movie', title: 'Movie', take: 'movie.json' }
  await writeFile(manifest, JSON.stringify({ output: 'extended.mp4', scenes: [saved, scenes.at(-1)] }))
  const extended = await recordScenes({ manifest })
  assert.deepEqual(extended.graphics, movie.graphics)

  // Keep only the clean chapters, then only one of the two warnings from the saved movie.
  await writeFile(manifest, JSON.stringify({ output: 'clean.mp4', scenes: [{ ...saved, cuts: [[3, 6]] }] }))
  const trimmed = await recordScenes({ manifest })
  assert.equal(trimmed.graphics, undefined)
  assert.equal(trimmed.chapters[0].graphics, undefined)

  await writeFile(manifest, JSON.stringify({ output: 'partial.mp4', scenes: [{ ...saved, cuts: [[3, 4], [5, 6]] }] }))
  const partial = await recordScenes({ manifest })
  assert.deepEqual(partial.graphics, { advice: unknown.advice })
  assert.deepEqual(partial.chapters[0].graphics, partial.graphics)
})

test('scene workers inherit preloads, reload helpers on retake and preserve the selection on abort', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-retake-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const manifest = join(directory, 'project.json')
  const helper = join(directory, 'helper.mjs')
  await writeFile(join(directory, 'flow.mjs'), "import { label } from './helper.mjs'; export default async ({ mark, wait }) => { mark(label); await wait(0.1) }")
  await writeFile(manifest, JSON.stringify({ defaults: { viewportWidth: 160, viewportHeight: 120, preset: 'draft' },
    scenes: [{ id: 'demo', title: 'Demo', record: { flow: 'flow.mjs', url: 'data:text/html,Demo' } }] }))
  const preload = join(directory, 'bootstrap.mjs')
  await writeFile(preload, "globalThis.sceneLabel = 'first'")
  await writeFile(helper, 'export const label = globalThis.sceneLabel')
  const api = new URL('../src/index.mjs', import.meta.url).href
  const script = `import { recordScenes } from ${JSON.stringify(api)}
    const result = await recordScenes({ manifest: process.argv[1] })
    console.log(result.marks[0].name)`
  const { stdout } = await runCommand(process.execPath, ['--import', pathToFileURL(preload).href, '--input-type=module', '-e', script, manifest])
  assert.equal(stdout.trim(), 'first')
  await writeFile(helper, "export const label = 'second'")
  const reason = new Error('stop this retake')
  const controller = new AbortController()
  await assert.rejects(recordScenes({ manifest, retake: ['demo'], signal: controller.signal, onProgress(event) {
    if (event.phase === 'capture') controller.abort(reason)
  } }), error => error === reason)
  assert.equal((await recordScenes({ manifest })).marks[0].name, 'first')
  assert.equal((await recordScenes({ manifest, retake: ['demo'] })).marks[0].name, 'second')
})

test('a recorded scene names itself in its warnings on stderr', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-scene-warning-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, 'flow.mjs'), `export default async () => {
    process.stderr.write('Step 1\\rStep 2\\r')
    console.error('traceframe: A warning.')
    process.stderr.write(Buffer.from('caf\\xe9 ', 'latin1'))
    process.stderr.write('Other output')
  }`)
  const manifest = join(dir, 'scenes.json')
  await writeFile(manifest, JSON.stringify({ defaults: { preset: 'draft', viewportWidth: 160, viewportHeight: 120 },
    scenes: [{ id: 'warned', title: 'Warned', record: { url: 'data:text/html,Page', flow: 'flow.mjs' } }] }))
  const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
  const { stderr } = await runCommand(process.execPath, [cli, 'scenes', manifest], { encoding: 'latin1' })
  // Only Traceframe's lines change. Other output keeps its bytes, including carriage returns, text that is not UTF-8
  // and a missing final newline.
  assert.match(stderr, /Step 1\rStep 2\rtraceframe: warned: A warning\.\ncaf\xe9 Other output$/)
})

test('a scene reports a promise its flow did not await and removes its temporary files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-scene-promise-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const temp = join(dir, 'temp'), flow = join(dir, 'flow.mjs'), manifest = join(dir, 'scenes.json')
  await mkdir(temp)
  await writeFile(flow, "export default async ({ page, wait }) => { page.waitForEvent('download'); await wait(0.1) }")
  await writeFile(manifest, JSON.stringify({ defaults: { preset: 'draft', viewportWidth: 160, viewportHeight: 120 },
    scenes: [{ id: 'one', title: 'One', record: { url: 'data:text/html,Page', flow: 'flow.mjs' } }] }))
  await withTemporaryDirectory(temp, () => assert.rejects(recordScenes({ manifest }), error => {
    assert.equal(error.code, 'FLOW_FAILED')
    assert.match(error.message, /^Scene "one": .*missing await: page\.waitForEvent/)
    assert.equal(error.diagnostics.flowLocations[0].file, flow)
    return true
  }))
  assert.deepEqual(await readdir(temp), [])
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
  await assertTones(result.output, [[0.25, 440], [1.25, 880], [2.25, 0]])
  const alias = join(dir, 'alias')
  await symlink(dir, alias, 'junction')
  const original = await readFile(input)
  await assert.rejects(recordScenes({ manifest, output: join(alias, 'sample.mp4') }), /different path from each source/)
  assert.deepEqual(await readFile(input), original)
  scene.cuts = [[2.2, 2.4]]
  await writeFile(manifest, JSON.stringify({ scenes: [scene] }))
  await assert.rejects(recordScenes({ manifest }), /Scene "demo".*splits a narration line/)
})

test('a cut copies whole groups of pictures from the take and encodes only the frames next to it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-copy-cut-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // A take from this release records its x264 settings. One from 0.12 does not, and used fast at CRF 18.
  for (const [name, encoder, summary] of [['current', encoderOptions({}), true], ['earlier', { crf: 18, encoderPreset: 'fast', encoderThreads: 0 }, false]]) {
    // Encoded as Traceframe exports, with a keyframe every second and chroma sited as in Chromium's JPEG frames,
    // which takes keep on FFmpeg 5 to 7. The tone is 440 Hz, 880 Hz through the cut and 660 Hz after it.
    const input = join(dir, name + '.mp4')
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=30:d=6',
      '-f', 'lavfi', '-i', 'aevalsrc=0.3*sin(2*PI*if(lt(t\\,1.5)\\,440\\,if(lt(t\\,2)\\,880\\,660))*t):s=48000:d=6',
      ...x264Args(encoder), '-x264-params', 'chromaloc=1', '-g', '30', '-sc_threshold', '0', '-pix_fmt', 'yuv420p',
      '-vf', 'setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709', '-c:a', 'aac', input])
    await writeFile(join(dir, name + '.json'), JSON.stringify({ output: input, width: 160, height: 120, fps: 30, duration: 6, audio: true,
      ...(summary && { crf: encoder.crf, encoderPreset: encoder.encoderPreset }) }))
    const manifest = join(dir, name + '-project.json')
    await writeFile(manifest, JSON.stringify({ output: name + '-movie.mp4',
      scenes: [{ id: 'demo', title: 'Demo', card: { duration: 1 }, take: name + '.json', cuts: [[1.5, 2]] }] }))
    const result = await recordScenes({ manifest })
    assert.equal(result.duration, 6.5)
    const source = await frameHashes(input), output = (await frameHashes(result.output)).slice(30)
    assert.equal(output.length, 165)
    // After the title card, frames 0–29 and 60–179 of the take are its own pictures, copied. Only 30–44, from the
    // last keyframe to the cut, were encoded again, with the take's settings like the card.
    const copied = output.map((hash, frame) => hash === source[frame < 45 ? frame : frame + 15])
    assert.deepEqual([copied.indexOf(false), copied.lastIndexOf(false), copied.filter(Boolean).length], [30, 44, 150], name)
    await assertTones(result.output, [[0.25, 0], [1.9, 440], [2.6, 660], [5.9, 660]])
    await runCommand('ffmpeg', ['-v', 'error', '-xerror', '-i', result.output, '-f', 'null', '-'])
    // The movie's summary gives the settings its take declared, so a movie made from it with a hold copies its pictures
    // too. The earlier take's are only assumed, so the movie gives none, and the next assembly assumes them again.
    assert.deepEqual([result.crf, result.encoderPreset], summary ? [encoder.crf, encoder.encoderPreset] : [undefined, undefined])
    await writeFile(join(dir, name + '-movie.json'), JSON.stringify(result))
    await writeFile(manifest, JSON.stringify({ output: name + '-held.mp4', scenes: [{ id: 'again', title: 'Again', take: name + '-movie.json', endHold: 1 }] }))
    const held = await recordScenes({ manifest })
    const movie = await frameHashes(result.output)
    assert.deepEqual((await frameHashes(held.output)).slice(0, movie.length), movie, name)
  }
})

test("places a take's sound by its timestamps, with silence where it has none", async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-short-sound-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // Six seconds of pictures with sound from 1 to 3 seconds, as an MP4 from elsewhere can have.
  const input = join(dir, 'take.mp4')
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=30:d=6',
    '-itsoffset', '1', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2', '-c:v', 'libx264', '-c:a', 'aac', input])
  await writeFile(join(dir, 'take.json'), JSON.stringify({ output: input, width: 160, height: 120, fps: 30, duration: 6, audio: true }))
  const manifest = join(dir, 'project.json')
  await writeFile(manifest, JSON.stringify({ scenes: [{ id: 'cut', title: 'Cut', take: 'take.json', cuts: [[3, 4]] },
    { id: 'whole', title: 'Whole', take: 'take.json' }] }))
  const result = await recordScenes({ manifest })
  assert.equal(result.duration, 11)
  const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration',
    '-of', 'csv=p=0', result.output])
  assert.ok(Math.abs(Number(stdout) - 11) < 0.05, 'sound lasts ' + stdout.trim() + ' s')
  await assertTones(result.output, [[0.25, 0], [1.5, 440], [4, 0], [5.25, 0], [6.5, 440], [9, 0]])
})

test('joins mixed encoder delays and single-frame edits on the frame clock', async t => {
  const dir = await mkdtemp(join(tmpdir(), "traceframe-join-'%20docs-"))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const scenes = []
  for (const [id, color] of [['fast', 'red'], ['ultrafast', 'blue']]) {
    const output = join(dir, id + '.mp4')
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=' + color + ':s=160x120:r=30',
      '-frames:v', '23', '-c:v', 'libx264', '-preset', id, output])
    await writeFile(join(dir, id + '.json'), JSON.stringify({ output, width: 160, height: 120, fps: 30, duration: 23 / 30 }))
    scenes.push({ id, title: id, take: id + '.json' })
  }
  const manifest = join(dir, 'project.json')
  async function assemble(sequence) {
    await writeFile(manifest, JSON.stringify({ scenes: sequence }))
    return recordScenes({ manifest })
  }
  for (const sequence of [scenes, [...scenes].reverse()]) {
    const result = await assemble(sequence)
    const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-i', result.output, '-vf', 'scale=1:1',
      '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
    assert.equal(stdout.length, 46 * 3)
    for (let frame = 0; frame < 46; frame++) {
      const red = sequence[frame < 23 ? 0 : 1].id === 'fast'
      assert.ok(stdout[3 * frame + (red ? 0 : 2)] > 200)
    }
  }
  const result = await assemble([{ ...scenes[0], card: { duration: 1 / 30 }, cuts: [[0, 22 / 30]], endHold: 1 }])
  assert.equal(Math.round(result.duration * 30), 32)
  const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'stream=sample_aspect_ratio,color_primaries,color_transfer', '-of', 'json', result.output])
  assert.deepEqual(JSON.parse(stdout).streams[0], { sample_aspect_ratio: '1:1', color_primaries: 'bt709', color_transfer: 'bt709' })
})

test('reuses a take after moving a project and reordering its recording options', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-portable-'))
  const moved = dir + '-moved'
  t.after(() => Promise.all([dir, moved].map(path => rm(path, { recursive: true, force: true }))))
  await writeFile(join(dir, 'flow.mjs'), 'export default async ({ wait }) => wait(0.1)')
  const record = { flow: 'flow.mjs', url: 'data:text/html,Sample', preset: 'draft', viewportWidth: 160, viewportHeight: 120 }
  const project = { scenes: [{ id: 'one', title: 'One', record }] }
  await writeFile(join(dir, 'project.json'), JSON.stringify(project))
  await recordScenes({ manifest: join(dir, 'project.json') })
  await rename(dir, moved)
  project.scenes[0].record = Object.fromEntries(Object.entries(record).reverse())
  await writeFile(join(moved, 'project.json'), JSON.stringify(project))
  const phases = []
  const master = await recordScenes({ manifest: join(moved, 'project.json'), onProgress: event => phases.push(event.phase) })
  assert.ok(phases.includes('reuse') && !phases.includes('record'))
  // A saved-take-only manifest needs no cache. A regular file is an unusable cache even as root.
  await writeFile(join(moved, 'no-cache'), '')
  await writeFile(join(moved, 'saved.json'), JSON.stringify({ directory: 'no-cache',
    scenes: [{ id: 'one', title: 'One', take: join(master.chapters[0].take, '..', 'summary.json') }] }))
  await recordScenes({ manifest: join(moved, 'saved.json') })
})

test('stream copy stays on the frame clock across many fractional chapter durations', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'traceframe-many-scenes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'sample.mp4')
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x120:r=60',
    '-frames:v', '20', '-c:v', 'libx264', '-video_track_timescale', '60000', output])
  const take = { output, width: 160, height: 120, fps: 60, duration: 20 / 60 }
  await writeFile(join(dir, 'take.json'), JSON.stringify(take))
  const scenes = Array.from({ length: 30 }, (_, index) => ({ id: 's' + index, title: 'Part ' + index, take: 'take.json' }))
  const manifest = join(dir, 'project.json')
  await writeFile(manifest, JSON.stringify({ scenes }))
  const result = await recordScenes({ manifest })
  assert.equal(result.duration, 10)
  const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=nb_frames,avg_frame_rate', '-of', 'json', result.output])
  assert.deepEqual(JSON.parse(stdout).streams[0], { nb_frames: '600', avg_frame_rate: '60/1' })
  const source = await frameHashes(output)
  assert.deepEqual(await frameHashes(result.output), scenes.flatMap(() => source))
  // Two summaries can make different promises about one cached movie.
  await writeFile(join(dir, 'other.json'), JSON.stringify({ ...take, audio: true }))
  await writeFile(manifest, JSON.stringify({ scenes: [scenes[0], { ...scenes[1], take: 'other.json' }] }))
  await assert.rejects(recordScenes({ manifest }), /audio stream/)
})
