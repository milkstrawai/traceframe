import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = fileURLToPath(new URL('..', import.meta.url))
// Invoke npm and the installed CLI through Node, including on Windows (.cmd shims).
const npm = process.env.npm_execpath
if (!npm) throw new Error('Run this check with npm run test:package.')
const directory = await mkdtemp(join(tmpdir(), 'traceframe package ü-'))
// A folder with no packages in or above it, to record from as npx and a global install do.
const elsewhere = await mkdtemp(join(tmpdir(), 'traceframe elsewhere-'))

try {
  const { stdout: packed } = await run(process.execPath, [npm, 'pack', '--json', '--pack-destination', directory], { cwd: root })
  const { filename } = Object.values(JSON.parse(packed))[0]
  await writeFile(join(directory, 'package.json'), '{ "private": true, "type": "module" }\n')
  // npm run exports the allow-scripts setting. npm accepts this policy in a project's
  // .npmrc, but rejects it as an environment override on a nested project install.
  const installEnv = { ...process.env }
  if (installEnv.npm_config_allow_scripts) {
    await writeFile(join(directory, '.npmrc'), `allow-scripts=${JSON.stringify(installEnv.npm_config_allow_scripts)}\n`)
    delete installEnv.npm_config_allow_scripts
  }
  const install = spec => run(process.execPath, [npm, 'install', '--no-audit', '--no-fund', spec], { cwd: directory, env: installEnv })
  await install(join(directory, filename))

  const installed = join(directory, 'node_modules', 'traceframe')
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))
  const bin = join(installed, manifest.bin.traceframe)
  const examples = join(installed, 'examples')
  const { version, devDependencies } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal((await run(process.execPath, [bin, '--version'])).stdout, `${version}\n`)
  const apiCheck = 'import * as api from "traceframe"; console.log(["record", "recordPage", "recordScenes", "reviewTake", "prepareVoice"].every(key => typeof api[key] === "function"))'
  assert.equal((await run(process.execPath, ['--input-type=module', '-e', apiCheck], { cwd: directory })).stdout, 'true\n')

  const audio = join(directory, 'sound.wav')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', audio])
  const { stdout } = await run(process.execPath, [bin,
    'record', '--preset', 'draft', '--app-build', 'demo-42',
    '--url', pathToFileURL(join(examples, 'recipes.html')).href,
    '--flow', join(examples, 'recipes-flow.mjs'),
    '--audio', audio, '--audio-offset', '0.5',
    '--adaptive-cursor', '--hide-idle-cursor', '--click-sound', '--click-volume', '0.8',
    '--capture-quality', '80', '--capture-diagnostics',
    '--run-dir', join(directory, 'capture ü'),
    '--out', join(directory, 'sample.mp4'),
  ], { cwd: directory })
  const summary = JSON.parse(stdout)
  assert.equal(summary.appBuild, 'demo-42')
  assert.equal(summary.clickCount, 5)
  assert.equal(summary.moveCount, 6)
  assert.equal(summary.audio, true)
  assert.ok(summary.captureStats.framesReceived > 0)
  assert.ok(summary.graphics.hardwareAccelerated === true || summary.graphics.fallbackReason)
  assert.ok(summary.captureStats.writeWaitMs >= summary.captureStats.maxWriteWaitMs)
  const audioStream = await run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', summary.output])
  assert.equal(audioStream.stdout.trim(), 'aac')
  await run('ffmpeg', ['-v', 'error', '-xerror', '-i', summary.output, '-f', 'null', '-'])
  const { stdout: pageOutput } = await run(process.execPath, [join(examples, 'existing-page.mjs'), join(directory, 'existing-page.mp4')], { cwd: directory })
  const pageSummary = JSON.parse(pageOutput)
  assert.equal(pageSummary.clickCount, 2)
  assert.equal(pageSummary.recorder, `traceframe@${version}`)
  assert.equal(pageSummary.width, 2560)
  assert.equal(pageSummary.height, 1600)
  assert.equal(pageSummary.fps, 60)
  await run('ffmpeg', ['-v', 'error', '-xerror', '-i', pageSummary.output, '-f', 'null', '-'])

  // Voice stops before recording until phonon-tts is installed beside Traceframe, and then narrates. Recording from
  // elsewhere, only Traceframe's own location can find it.
  const narrate = () => run(process.execPath, [bin,
    'record', '--preset', 'draft', '--auto-zoom', '--url', pathToFileURL(join(examples, 'recipes.html')).href,
    '--flow', join(examples, 'narrated-flow.mjs'), '--out', join(directory, 'narrated.mp4'),
  ], { cwd: elsewhere })
  await assert.rejects(narrate(), ({ stderr }) => stderr.includes('[VOICE_RUNTIME_MISSING]') && stderr.includes(`npx -p traceframe -p phonon-tts@${devDependencies['phonon-tts']} traceframe record`))
  await install(`phonon-tts@${devDependencies['phonon-tts']}`)
  const narratedSummary = JSON.parse((await narrate()).stdout)
  assert.equal(narratedSummary.lineCount, 3)
  assert.equal(narratedSummary.clickCount, 1)
  assert.ok(Array.isArray(narratedSummary.zooms))
  const [intro, send, reply] = narratedSummary.lines
  const visible = narratedSummary.marks.find(mark => mark.name === 'reply visible')
  assert.ok(intro.end <= send.start && send.end <= reply.start)
  assert.ok(narratedSummary.duration - reply.end >= 1.5)
  assert.equal(narratedSummary.audio, true)
  assert.equal(send.click.word, 'Send')
  assert.ok(send.start <= send.click.at && send.click.at <= send.end)
  assert.ok(send.click.at <= visible.at && visible.at <= reply.start, 'mark the reply after Send and before describing it')
  // The Send action can outlast its speech. Its overrun is rounded to milliseconds.
  assert.ok(visible.at <= send.end + send.overrun + 0.001, 'mark the reply while the Send action is observing it')
  const summaryPath = join(directory, 'walkthrough.json')
  await writeFile(summaryPath, JSON.stringify(narratedSummary))
  const review = (...args) => run(process.execPath, [join(examples, 'review-cue.mjs'), summaryPath, ...args], { cwd: elsewhere })
  assert.match((await review()).stdout, /click 2.*Send/)
  const { stdout: reviewPath } = await review('click', '2')
  for (const file of ['before.png', 'after.png', 'replay.mp4']) {
    await run('ffmpeg', ['-v', 'error', '-xerror', '-i', join(reviewPath.trim(), file), '-f', 'null', '-'])
  }
  const reviewAudio = await run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', join(reviewPath.trim(), 'replay.mp4')])
  assert.equal(reviewAudio.stdout.trim(), 'aac')
  const project = join(directory, 'scenes.json')
  await writeFile(project, JSON.stringify({ output: 'master.mp4', scenes: [{ id: 'reply', title: 'Review the reply', take: 'walkthrough.json' }] }))
  const assembly = await run(process.execPath, [bin, 'scenes', project, '--progress'], { cwd: elsewhere })
  assert.match(assembly.stderr, /reply assembly/)
  const master = JSON.parse(assembly.stdout)
  assert.equal(master.chapters[0].id, 'reply')
  assert.equal(master.lineCount, 3)
  const masterSummary = join(directory, 'master.json')
  await writeFile(masterSummary, assembly.stdout)
  const report = JSON.parse((await run(process.execPath, [bin, 'review', masterSummary], { cwd: elsewhere })).stdout)
  assert.ok(report.cues.some(cue => cue.kind === 'click' && cue.text === 'Send'))
  assert.ok(report.findings.every(finding => finding.kind !== 'decode-error'))
  console.log(JSON.stringify({ package: filename, duration: summary.duration, existingPageDuration: pageSummary.duration, narratedDuration: narratedSummary.duration }))
} finally {
  await rm(directory, { recursive: true, force: true })
  await rm(elsewhere, { recursive: true, force: true })
}
