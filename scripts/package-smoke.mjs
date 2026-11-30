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
  await run(process.execPath, [npm, 'install', '--no-audit', '--no-fund', join(directory, filename)], { cwd: directory })

  const installed = join(directory, 'node_modules', 'traceframe')
  const manifest = JSON.parse(await readFile(join(installed, 'package.json'), 'utf8'))
  const bin = join(installed, manifest.bin.traceframe)
  const examples = join(installed, 'examples')
  const { version, devDependencies } = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.equal((await run(process.execPath, [bin, '--version'])).stdout, `${version}\n`)
  assert.equal((await run(process.execPath, ['--input-type=module', '-e', 'const { record, recordPage } = await import("traceframe"); console.log(typeof record, typeof recordPage)'], { cwd: directory })).stdout, 'function function\n')

  const audio = join(directory, 'sound.wav')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', audio])
  const { stdout } = await run(process.execPath, [bin,
    'record', '--preset', 'draft', '--app-build', 'demo-42',
    '--url', pathToFileURL(join(examples, 'recipes.html')).href,
    '--flow', join(examples, 'recipes-flow.mjs'),
    '--audio', audio, '--audio-offset', '0.5',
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
  const narrated = join(directory, 'narrated.mjs')
  await writeFile(narrated, "export const voice = true\nexport default async ({ say }) => { await say('Traceframe speaks.') }\n")
  const narrate = () => run(process.execPath, [bin, 'record', '--preset', 'draft', '--url', 'data:text/html,<h1>Voice</h1>', '--flow', narrated, '--out', join(directory, 'narrated.mp4')], { cwd: elsewhere })
  await assert.rejects(narrate(), ({ stderr }) => stderr.includes('[VOICE_RUNTIME_MISSING]') && stderr.includes(`npx -p traceframe -p phonon-tts@${devDependencies['phonon-tts']} traceframe record`))
  await run(process.execPath, [npm, 'install', '--no-audit', '--no-fund', `phonon-tts@${devDependencies['phonon-tts']}`], { cwd: directory })
  const narratedSummary = JSON.parse((await narrate()).stdout)
  assert.equal(narratedSummary.lineCount, 1)
  assert.equal(narratedSummary.audio, true)
  console.log(JSON.stringify({ package: filename, duration: summary.duration, existingPageDuration: pageSummary.duration, narratedDuration: narratedSummary.duration }))
} finally {
  await rm(directory, { recursive: true, force: true })
  await rm(elsewhere, { recursive: true, force: true })
}
