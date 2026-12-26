import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { runEncoder, filterComplexFileOption, parseFfmpegMajor, probeAudio, runCommand, verifyVideo } from '../src/ffmpeg.mjs'

const banner = (version, libavutil) => `ffmpeg version ${version} Copyright (c) 2000-2025 the FFmpeg developers\nbuilt with gcc 14\nlibavutil      ${libavutil} / ${libavutil}\n`

test('checks the encoded dimensions, FPS and requested audio before accepting a video', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-verify-'))
  try {
    const path = join(directory, 'video.mp4')
    const video = { width: 80, height: 60, fps: 30 }
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=80x60:r=30', '-frames:v', '2', '-c:v', 'libx264', path])
    assert.ok(await verifyVideo(path, video, false) > 0)
    for (const change of [{ width: 160 }, { height: 120 }, { fps: 60 }]) {
      await assert.rejects(verifyVideo(path, { ...video, ...change }, false), { code: 'OUTPUT_MISMATCH' })
    }
    await assert.rejects(verifyVideo(path, video, true), { code: 'OUTPUT_MISMATCH', message: /audio stream/ })
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('reads the major version from the ffmpeg banner', () => {
  assert.equal(parseFfmpegMajor(banner('9.0.1', '61.  1.101')), 9)
  assert.equal(parseFfmpegMajor(banner('n7.1', '59. 39.100')), 7)
  assert.equal(parseFfmpegMajor(banner('6.1.1-3ubuntu5', '58. 29.100')), 6)
  assert.equal(parseFfmpegMajor(banner('7.1-full_build-www.gyan.dev', '59. 39.100')), 7)
  assert.equal(parseFfmpegMajor(banner('4.4.2-0ubuntu0.22.04.1', '56. 70.100')), 4)
})

test('reads snapshot builds from the libavutil version', () => {
  assert.equal(parseFfmpegMajor(banner('N-121000-g0123abcd-20250901', '60.  3.100')), 8)
  assert.equal(parseFfmpegMajor(banner('git-2023-06-07-abcdef1', '58. 12.100')), 6)
  assert.equal(parseFfmpegMajor(banner('2025-01-01-git-abc1234-full_build-www.gyan.dev', '59. 54.100')), 7)
  assert.equal(parseFfmpegMajor('ffmpeg version custom\n'), undefined)
})

test('selects the filter-file option supported by the FFmpeg major version', () => {
  assert.equal(filterComplexFileOption(5), '-filter_complex_script')
  assert.equal(filterComplexFileOption(6), '-filter_complex_script')
  assert.equal(filterComplexFileOption(7), '-/filter_complex')
  assert.equal(filterComplexFileOption(9), '-/filter_complex')
})

test('explains how to install FFmpeg when the command is missing', async () => {
  await assert.rejects(runCommand('traceframe-missing-ffmpeg', ['-version']), {
    code: 'FFMPEG_MISSING',
    message: /traceframe-missing-ffmpeg was not found\. Install FFmpeg 5 or newer/,
  })
})

test('rejects FIFO audio before ffprobe can wait for a writer', { timeout: 10_000, skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-audio-fifo-'))
  try {
    const input = join(directory, 'audio.pipe')
    const signal = AbortSignal.timeout(2_000)
    await runCommand('mkfifo', [input], { signal })
    await assert.rejects(probeAudio(input, signal), {
      code: 'AUDIO_INVALID',
      message: /not a regular file/,
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('cancellation waits for a command to exit even if it ignores SIGTERM', { skip: process.platform === 'win32', timeout: 10_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-command-exit-'))
  try {
    const ready = join(directory, 'ready')
    const controller = new AbortController()
    const slowToExit = "process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 20_000)"
    const rejected = assert.rejects(runCommand(process.execPath, ['-e', slowToExit, ready], { signal: controller.signal }))
    let pid
    while (!pid) {
      pid = Number(await readFile(ready, 'utf8').catch(() => ''))
      if (!pid) await delay(10, undefined, { signal: t.signal })
    }
    controller.abort()
    await rejected
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'rejected before the command exited')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('cancellation closes progress pipes left open by an exited wrapper', { skip: process.platform === 'win32', timeout: 10_000 }, async t => {
  const controller = new AbortController()
  // The background process announces itself only after the wrapper is gone.
  const wrapper = '(while kill -0 $$ 2>/dev/null; do sleep 0.01; done; echo ready; exec sleep 20) & echo $!'
  await assert.rejects(runCommand('/bin/sh', ['-c', wrapper], {
    signal: controller.signal,
    onLine(line) {
      if (line === 'ready') controller.abort()
      else t.after(() => process.kill(Number(line), 'SIGKILL'))
    },
  }), { code: 'COMMAND_FAILED' })
})

test('Windows cancellation stops a launcher and its child before rejecting', { skip: process.platform !== 'win32', timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-command-'))
  const pidFile = join(directory, 'child.pid')
  const controller = new AbortController()
  const worker = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)"
  const launcher = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(worker)}, process.argv[1]], { stdio: 'ignore' }); setInterval(() => {}, 1000)`
  const rejected = assert.rejects(runCommand(process.execPath, ['-e', launcher, pidFile], { signal: controller.signal }), { code: 'COMMAND_FAILED' })
  let childPid
  try {
    while (!childPid) {
      childPid = Number(await readFile(pidFile, 'utf8').catch(() => ''))
      if (!childPid) await delay(20, undefined, { signal: t.signal })
    }
    controller.abort()
    await rejected
    assert.throws(() => process.kill(childPid, 0), { code: 'ESRCH' })
  } finally {
    controller.abort()
    await rejected.catch(() => {})
    if (childPid) { try { process.kill(childPid, 'SIGKILL') } catch {} }
    await rm(directory, { recursive: true, force: true })
  }
})

test('export progress reaches the planned duration only on success', async () => {
  const progress = []
  const onProgress = seconds => progress.push(seconds)
  await runEncoder(['-v', 'error', '-f', 'lavfi', '-i', 'color=s=32x32:r=30:d=1', '-c:v', 'libx264', '-f', 'null', '-'],
    { duration: 1, onProgress })
  assert.equal(progress[0], 0)
  assert.equal(progress.at(-1), 1)
  progress.length = 0
  await assert.rejects(runEncoder(['-invalid-traceframe-option'], { duration: 1, onProgress }))
  assert.ok(!progress.includes(1))
  progress.length = 0
  await assert.rejects(runEncoder([], { duration: 1, onProgress, signal: AbortSignal.abort() }))
  assert.deepEqual(progress, [])
})

test('a failed command read as a buffer still reports FFmpeg\'s message', async () => {
  await assert.rejects(runCommand('ffmpeg', ['-v', 'error', '-i', 'missing-input.mkv', '-f', 'null', '-'], { encoding: 'buffer' }),
    { code: 'COMMAND_FAILED', message: /missing-input\.mkv/ })
})
