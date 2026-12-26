import test from 'node:test'
import assert from 'node:assert/strict'
import { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { record } from '../src/index.mjs'
import { withTemporaryDirectory } from './helpers.mjs'

// How long a cancelled take may take to stop. A stop that missed the abort would instead wait 30 seconds or
// more for the timer each test below leaves running, or never finish waiting for a hook that never settles.
// The margin is for CI runners slowed by background work:
// on a Windows runner, a system service used more than one of four cores for a minute and slowed every test
// then running by up to 3.6 times.
const STOP_BUDGET_MS = 15_000

// Flow source that defines markStarted(), which writes a "started" file next to the flow.
const markStarted = `import { writeFileSync } from 'node:fs'\nconst markStarted = () => writeFileSync(new URL('./started', import.meta.url), '')\n`

async function withRecording(flowSource, run) {
  const fixtures = await mkdtemp(join(tmpdir(), 'traceframe-abort-fixtures-'))
  const temp = await mkdtemp(join(tmpdir(), 'traceframe-abort-tmp-'))
  const outputDirectory = await mkdtemp(join(tmpdir(), 'traceframe-abort-out-'))
  try {
    await writeFile(join(fixtures, 'page.html'), '<button style="margin:200px">Ready</button>')
    await writeFile(join(fixtures, 'flow.mjs'), flowSource)
    await withTemporaryDirectory(temp, () => run({
      options: { url: pathToFileURL(join(fixtures, 'page.html')).href, flow: join(fixtures, 'flow.mjs'), output: join(outputDirectory, 'video.mp4') },
      fixtures,
      temp,
      outputDirectory,
    }))
  } finally {
    await Promise.all([fixtures, temp, outputDirectory].map((directory) => rm(directory, { recursive: true, force: true })))
  }
}

// Aborts once the flow writes its "started" file, so each test stops in the step it is about.
function abortWhenStarted(fixtures, reason) {
  const controller = new AbortController()
  let abortedAt
  const watcher = setInterval(() => {
    if (!existsSync(join(fixtures, 'started'))) return
    clearInterval(watcher)
    abortedAt = performance.now()
    controller.abort(reason)
  }, 10).unref()
  return { signal: controller.signal, abortedAt: () => abortedAt }
}

test('an already aborted signal stops before the flow file is loaded', async () => {
  await withRecording(`${markStarted}markStarted()\nexport default async () => {}\n`, async ({ options, fixtures }) => {
    const reason = new Error('stop')
    await assert.rejects(record({ ...options, signal: AbortSignal.abort(reason) }), (error) => error === reason)
    assert.equal(existsSync(join(fixtures, 'started')), false)
  })
})

test('aborting during startup waits for every FFmpeg probe to exit and preserves the reason', {
  skip: process.platform === 'win32', timeout: 15_000,
}, async (t) => {
  await withRecording('export default () => {}', async ({ options, fixtures, temp, outputDirectory }) => {
    const fakeFfmpeg = `#!/bin/sh
case "$1:$2" in
  -version:) echo 'ffmpeg version 7.0'; exit 0 ;;
  -hide_banner:-encoders) echo libx264; exit 0 ;;
esac
echo "$$" > "\${0%/*}/$1$2.pid"
exec sleep 8
`
    // The fast probes exit first. Returning before this one closes would leave its PID alive.
    const fakeFfprobe = `#!/usr/bin/env node
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 400))
require('node:fs').writeFileSync(__dirname + '/-version.pid', String(process.pid))
setTimeout(() => {}, 8000)
`
    await writeFile(join(fixtures, 'ffmpeg'), fakeFfmpeg, { mode: 0o755 })
    await writeFile(join(fixtures, 'package.json'), '{"type":"commonjs"}')
    await writeFile(join(fixtures, 'ffprobe'), fakeFfprobe, { mode: 0o755 })
    const previousPath = process.env.PATH
    process.env.PATH = fixtures + delimiter + previousPath
    const controller = new AbortController()
    const reason = new Error('stop during startup')
    try {
      const recording = assert.rejects(record({ ...options, signal: controller.signal }), error => error === reason)
      const paths = ['-hide_banner-devices.pid', '-hide_banner-filters.pid', '-version.pid'].map(name => join(fixtures, name))
      while (!paths.every(path => existsSync(path))) await delay(10, undefined, { signal: t.signal })
      const cancelledAt = performance.now()
      controller.abort(reason)
      await recording
      assert.ok(performance.now() - cancelledAt < 3_000, 'startup waited for a slow probe')
      for (const path of paths) {
        const pid = Number(await readFile(path, 'utf8'))
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
      }
      assert.deepEqual(await readdir(temp), [])
      assert.deepEqual(await readdir(outputDirectory), [])
    } finally {
      controller.abort(reason)
      process.env.PATH = previousPath
    }
  })
})

test('flow-loading failures report available locations without creating recording artifacts', async () => {
  const source = `const settings = {}
settings.recording.enabled
export default () => {}`
  await withRecording(source, async ({ options, fixtures, temp, outputDirectory }) => {
    const runDirectory = join(fixtures, 'run')
    let error
    await assert.rejects(record({ ...options, runDirectory }), (caught) => { error = caught; return true })
    const cause = await import(pathToFileURL(options.flow).href).catch((caught) => caught)
    assert.equal(error.code, 'INVALID_FLOW')
    assert.equal(error.cause, cause)
    assert.match(error.message, /Could not load flow:/)
    assert.ok(error.diagnostics.flowLocations.some(({ file, line }) => file === options.flow && line === 2))
    assert.deepEqual(Object.keys(error.diagnostics), ['flowLocations'])
    assert.equal(existsSync(runDirectory), false)
    assert.deepEqual(await readdir(temp), [])
    assert.deepEqual(await readdir(outputDirectory), [])
  })
})

test('a failed take names the page\'s latest errors and saves its diagnostics as failure.json', { timeout: 60_000 }, async () => {
  // The first frame can be stamped later than it arrives, so wait before the first message.
  const source = `export default async ({ page, wait }) => {
  await wait(0.1)
  await page.evaluate(() => { console.error('Chart data is missing at https://api.example.test/chart?token=secret.'); document.body.append(Object.assign(new Image(), { src: 'missing.png' })) })
  await page.evaluate(() => setTimeout(() => { throw new Error('Cannot read the invoice total.') }))
  await wait(0.5)
  await page.getByRole('button', { name: 'Save' }).click({ timeout: 500 })
}`
  await withRecording(source, async ({ options, fixtures }) => {
    const runDirectory = join(fixtures, 'run')
    let error
    await assert.rejects(record({ ...options, runDirectory, viewportWidth: 320, viewportHeight: 200, scale: 1, fps: 30 }), (caught) => { error = caught; return true })
    assert.equal(error.code, 'FLOW_FAILED')
    const messages = error.diagnostics.pageMessages
    assert.deepEqual(messages.map(({ kind }) => kind).sort(), ['console', 'console', 'exception'])
    assert.ok(messages.some(({ kind, text }) => kind === 'console' && text === 'Chart data is missing at https://api.example.test/chart'))
    assert.ok(messages.some(({ kind, text }) => kind === 'exception' && text === 'Cannot read the invoice total.'))
    assert.ok(messages.some(({ kind, text }) => kind === 'console' && /^Failed to load resource: net::ERR_FILE_NOT_FOUND \(file:.*missing\.png\)$/.test(text)))
    // Each happened after the first frame.
    assert.ok(messages.every(({ at }) => at >= 0 && at < 5))
    assert.equal(error.diagnostics.failurePath, join(runDirectory, 'failure.json'))
    const saved = JSON.parse(await readFile(error.diagnostics.failurePath, 'utf8'))
    assert.equal(saved.code, 'FLOW_FAILED')
    assert.equal(saved.message, error.message)
    assert.deepEqual(saved.pageMessages, messages)
    assert.equal(saved.screenshotPath, join(runDirectory, 'failure.png'))
  })
})

test('the flow timeout stops a flow that ignores its signal and removes temporary files', { timeout: 60_000 }, async () => {
  await withRecording('export default async () => { await new Promise(() => {}) }', async ({ options, temp, outputDirectory }) => {
    // The caller's deadline covers startup and shutdown; without the flow timeout, the flow would never end.
    await assert.rejects(record({ ...options, preset: 'draft', flowTimeout: 0.2, signal: AbortSignal.timeout(30_000) }), {
      code: 'FLOW_TOO_LONG', message: /^Flow exceeded the 0\.2-second flow timeout\./,
    })
    assert.deepEqual(await readdir(temp), [])
    assert.deepEqual(await readdir(outputDirectory), [])
  })
})

test('the flow timeout excludes preparation and post-roll', { timeout: 30_000 }, async () => {
  const flow = `export async function ready() { await new Promise((resolve) => setTimeout(resolve, 700)) }
export default async ({ wait }) => { await wait(0.1) }`
  await withRecording(flow, async ({ options }) => {
    const summary = await record({ ...options, preset: 'draft', flowTimeout: 0.5, postRoll: 0.7 })
    assert.ok(summary.duration >= 0.8)
  })
})

test('a flow can open another tab and an undersized popup, and record both', { timeout: 60_000 }, async () => {
  const source = `export default async ({ page, switchPage, wait }) => {
  const tab = await page.context().newPage()
  await tab.goto(page.url())
  await switchPage(tab)
  const opened = tab.waitForEvent('popup')
  await tab.evaluate(() => { window.open('about:blank', '', 'width=300,height=200') })
  const popup = await opened
  await popup.setViewportSize(page.viewportSize())
  await switchPage(popup)
  await wait(0.1)
}`
  await withRecording(source, async ({ options }) => {
    assert.ok((await record({ ...options, preset: 'draft' })).duration > 0)
  })
})

test('aborting during the flow stops a pending wait and removes temporary files', { timeout: 60_000 }, async () => {
  const flow = `${markStarted}export default async ({ page }) => { markStarted(); await page.getByRole('button', { name: 'Never' }).waitFor() }\n`
  await withRecording(flow, async ({ options, fixtures, temp, outputDirectory }) => {
    const reason = new Error('stop')
    const { signal, abortedAt } = abortWhenStarted(fixtures, reason)

    await assert.rejects(record({ ...options, preset: 'draft', signal }), (error) => error === reason)

    // Otherwise the wait continues for Playwright's 30-second timeout.
    assert.ok(performance.now() - abortedAt() < STOP_BUDGET_MS)
    assert.deepEqual(await readdir(temp), [])
    assert.deepEqual(await readdir(outputDirectory), [])
  })
})

test('aborting during a ready hook that ignores the signal stops and removes temporary files', { timeout: 60_000 }, async () => {
  const flow = `${markStarted}export async function ready() { markStarted(); await new Promise(() => {}) }\nexport default async () => {}\n`
  await withRecording(flow, async ({ options, fixtures, temp, outputDirectory }) => {
    const reason = new Error('stop')
    const { signal, abortedAt } = abortWhenStarted(fixtures, reason)

    await assert.rejects(record({ ...options, preset: 'draft', signal }), (error) => error === reason)

    assert.ok(performance.now() - abortedAt() < STOP_BUDGET_MS)
    assert.deepEqual(await readdir(temp), [])
    assert.deepEqual(await readdir(outputDirectory), [])
  })
})

test('aborting during the render stops FFmpeg, removes temporary files and keeps the previous output', { timeout: 120_000 }, async (t) => {
  await withRecording(`export default async ({ page, hover, wait }) => { await hover(page.getByRole('button'), { duration: 0.5 }); await wait(4) }\n`, async ({ options, temp, outputDirectory }) => {
    await writeFile(options.output, 'previous output')
    const kill = t.mock.method(ChildProcess.prototype, 'kill')
    const controller = new AbortController()
    const reason = new Error('stop')
    const watcher = setInterval(async () => {
      const files = await readdir(outputDirectory)
      if (files.some((name) => name.endsWith('.tmp.mp4'))) controller.abort(reason)
    }, 10)
    try {
      await assert.rejects(record({ ...options, preset: 'standard', signal: controller.signal }), (error) => error === reason)
    } finally {
      clearInterval(watcher)
    }

    assert.ok(controller.signal.aborted)
    // On Windows, runCommand stops FFmpeg with taskkill instead; ffmpeg.test.mjs covers that path.
    if (process.platform !== 'win32') assert.ok(kill.mock.calls.some((call) => call.this.spawnargs[0] === 'ffmpeg'), 'FFmpeg kept running after the abort')
    assert.deepEqual(await readdir(temp), [])
    assert.deepEqual(await readdir(outputDirectory), ['video.mp4'])
    assert.equal(await readFile(options.output, 'utf8'), 'previous output')
  })
})

test('aborting during the post-roll stops at once and removes temporary files', { timeout: 60_000 }, async () => {
  await withRecording(`${markStarted}export default async () => { markStarted() }\n`, async ({ options, fixtures, temp, outputDirectory }) => {
    const reason = new Error('stop')
    const { signal, abortedAt } = abortWhenStarted(fixtures, reason)

    await assert.rejects(record({ ...options, preset: 'draft', postRoll: 30, signal }), (error) => error === reason)

    assert.ok(performance.now() - abortedAt() < STOP_BUDGET_MS)
    assert.deepEqual(await readdir(temp), [])
    assert.deepEqual(await readdir(outputDirectory), [])
  })
})

// An empty voice model cache for the rest of the test, so a voice that starts downloads the model.
async function emptyVoiceCache(t) {
  const cache = await mkdtemp(join(tmpdir(), 'traceframe-voice-cache-'))
  const previous = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = cache
  t.after(async () => {
    if (previous === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = previous
    await rm(cache, { recursive: true, force: true })
  })
}

test('a take that fails while the voice still loads stops loading it', { timeout: 30_000 }, async (t) => {
  // The voice model is still downloading, and would never finish, when the browser turns out to be missing.
  await emptyVoiceCache(t)
  t.mock.method(console, 'error', () => {})
  t.mock.method(process.stderr, 'write', () => true)
  let downloads = 0, stopped = 0
  t.mock.method(globalThis, 'fetch', (url, { signal }) => {
    downloads++
    return new Promise((resolve, reject) => {
      const stop = () => { stopped++; reject(signal.reason) }
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop)
    })
  })
  await withRecording(`export const voice = true\nexport default async ({ say }) => { await say('Hello.') }\n`, async ({ options, fixtures }) => {
    await assert.rejects(record({ ...options, browser: join(fixtures, 'missing-chromium') }), { code: 'PLAYWRIGHT_RUNTIME_MISSING' })
  })
  assert.equal(downloads, 1)
  assert.equal(stopped, 1)
})

test('a progress callback that throws stops the take before the voice starts', async (t) => {
  await emptyVoiceCache(t)
  let downloads = 0
  t.mock.method(globalThis, 'fetch', async () => { downloads++; throw new Error('offline') })
  const problem = new Error('progress failed')
  await withRecording(`export const voice = true\nexport default async ({ say }) => { await say('Hello.') }\n`, async ({ options }) => {
    await assert.rejects(record({ ...options, onProgress: ({ phase }) => { if (phase === 'prepare') throw problem } }), error => error === problem)
  })
  assert.equal(downloads, 0)
})
