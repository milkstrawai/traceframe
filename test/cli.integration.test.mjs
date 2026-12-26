import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { assertDecodes, withTemporaryDirectory } from './helpers.mjs'

const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const exec = promisify(execFile)

async function withFixture(source, check, env = process.env) {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe CLI ü-'))
  try {
    const flow = join(directory, 'flow.mjs')
    const page = join(directory, 'page.html')
    const runDirectory = join(directory, 'run')
    await writeFile(flow, source)
    await writeFile(page, '<h1>Example workspace</h1><button>Save</button>')
    const run = async (...extra) => {
      try {
        const result = await exec(process.execPath, [cli, 'record', '--url', pathToFileURL(page).href, '--flow', flow,
          '--preset', 'draft', '--viewport-width', '640', '--viewport-height', '480', '--post-roll', '0', '--out', join(directory, 'video.mp4'), ...extra],
        { timeout: 15_000, env })
        return { code: 0, ...result }
      } catch (error) {
        return { code: error.code, stdout: error.stdout, stderr: error.stderr }
      }
    }
    await check({ run, flow, directory, runDirectory })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

test('CLI reports the locator error, flow location, recording time and actual saved artifacts on stderr', { timeout: 30_000 }, async () => {
  const source = `export default async ({ page }) => {
  await page.getByRole('status', { name: 'Saved' }).waitFor({ timeout: 200 })
}`
  await withFixture(source, async ({ run, flow, runDirectory }) => {
    const result = await run('--run-dir', runDirectory)
    assert.equal(result.code, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /^traceframe: \[FLOW_FAILED\] locator.waitFor: Timeout 200ms exceeded/)
    assert.match(result.stderr, /Call log:[\s\S]*getByRole\('status'/)
    assert.ok(result.stderr.includes(`  Flow: ${flow}:2:`))
    assert.match(result.stderr, /  Recording time: \d+\.\d{2} s\n/)
    for (const [label, filename] of [['Capture', 'capture.mkv'], ['Screenshot', 'failure.png']]) {
      const path = join(runDirectory, filename)
      assert.ok(result.stderr.includes(`  ${label}: ${path}\n`))
      assert.ok((await stat(path)).size > 0)
    }
    assert.doesNotMatch(result.stderr, /node_modules|src\/capture\.mjs|src\/record\.mjs/)
  })
})

test('CLI keeps form values, request credentials and response bodies out of stderr and failure.json', { timeout: 45_000 }, async t => {
  const server = createServer((request, response) => {
    if (request.url === '/login') response.writeHead(200, { 'Set-Cookie': 'session=secret' }).end()
    else response.writeHead(403).end('secret response')
  }).listen(0, '127.0.0.1')
  t.after(() => server.close())
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const typing = `export default async ({ page }) => {
  await page.setContent('<input disabled value="secret">')
  await page.locator('input').fill('secret")\\nsecret', { timeout: 500 })
}`
  const request = `export async function ready({ page }) {
  await page.goto('${origin}/login')
  await page.request.post('${origin}/reset?key=secret', { failOnStatusCode: true, headers: { authorization: 'Bearer secret' } })
}
export default () => {}`
  const json = `export default async ({ page }) => {
  const response = await page.request.get('${origin}/data')
  await response.json()
}`
  for (const [source, expected] of [
    [typing, /FLOW_FAILED.*locator.fill: Timeout/],
    [request, /READY_FAILED.*apiRequestContext.post: 403/],
    [json, /FLOW_FAILED.*valid JSON/],
  ]) {
    await withFixture(source, async ({ run, runDirectory }) => {
      const result = await run('--run-dir', runDirectory)
      assert.equal(result.code, 1)
      assert.match(result.stderr, expected)
      assert.doesNotMatch(result.stderr, /secret/)
      assert.doesNotMatch(await readFile(join(runDirectory, 'failure.json'), 'utf8'), /secret/)
    }, { ...process.env, FORCE_COLOR: '1', NO_COLOR: undefined })
  }
})

test('CLI still reports flow context without --run-dir and does not claim saved artifacts', { timeout: 30_000 }, async () => {
  await withFixture("export default () => { throw new Error('flow problem') }", async ({ run, flow, directory }) => {
    const result = await run()
    assert.equal(result.code, 1)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /^traceframe: \[FLOW_FAILED\] flow problem/)
    assert.ok(result.stderr.includes(`  Flow: ${flow}:1:`))
    assert.match(result.stderr, /Recording time:/)
    assert.doesNotMatch(result.stderr, /Capture:|Screenshot:|capture\.mkv|failure\.png/)
    assert.deepEqual((await readdir(directory)).sort(), ['flow.mjs', 'page.html'])
  })
})

test('CLI cleans up after a stop that arrives twice at once, as from the timeout command', { timeout: 30_000, skip: process.platform === 'win32' }, async () => {
  // Two different signals always arrive separately. The same one sent twice can be merged by the system.
  const source = `export default async ({ wait }) => {
  await wait(0.2)
  process.kill(process.pid, 'SIGTERM')
  process.kill(process.pid, 'SIGHUP')
  await new Promise(() => {})
}`
  await withFixture(source, async ({ run, directory }) => {
    const temp = join(directory, 'temp')
    await mkdir(temp)
    const result = await withTemporaryDirectory(temp, () => run())
    assert.ok([129, 143].includes(result.code), String(result.code))
    assert.match(result.stderr, /Recording was interrupted/)
    assert.deepEqual(await readdir(temp), [])
  })
})

test('CLI Ctrl-C keeps exit 130, interruption messages and partial capture without a failure screenshot', { timeout: 30_000, skip: process.platform === 'win32' }, async () => {
  const source = `export default async ({ wait }) => {
  await wait(0.2)
  process.kill(process.pid, 'SIGINT')
  await new Promise(() => {})
}`
  await withFixture(source, async ({ run, runDirectory }) => {
    const result = await run('--run-dir', runDirectory)
    assert.equal(result.code, 130)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /Stopping and cleaning up/)
    assert.match(result.stderr, /Recording was interrupted/)
    assert.doesNotMatch(result.stderr, /FLOW_FAILED|Recording time:|Screenshot:/)
    assert.deepEqual(await readdir(runDirectory), ['capture.mkv'])
    await assertDecodes(join(runDirectory, 'capture.mkv'))
  })
})

test('CLI cleans up after an unhandled rejection during a flow or browser shutdown', { timeout: 60_000 }, async () => {
  for (const [forgotten, message] of [
    ["page.locator('nav').click({ timeout: 100 })", 'locator.click: Timeout 100ms exceeded'],
    ["page.waitForEvent('download')", 'page.waitForEvent: Target page'],
  ]) {
    await withFixture(`export default async ({ page, wait }) => {\n  ${forgotten}\n  await wait(0.5)\n}`, async ({ run, flow, directory }) => {
      const temp = join(directory, 'temp')
      await mkdir(temp)
      const result = await withTemporaryDirectory(temp, () => run())
      assert.equal(result.code, 1)
      assert.equal(result.stdout, '')
      assert.ok(result.stderr.startsWith(`traceframe: [FLOW_FAILED] Unhandled rejection in the flow. Check for a missing await: ${message}`), result.stderr)
      assert.ok(result.stderr.includes(`  Flow: ${flow}:2:`))
      assert.deepEqual(await readdir(temp), [])
      assert.deepEqual((await readdir(directory)).sort(), ['flow.mjs', 'page.html', 'temp'])
    })
  }
})

test('CLI keeps diagnostics for an unhandled rejection and exits even with a running timer', { timeout: 30_000 }, async () => {
  const source = `export default async ({ page, wait }) => {
  setInterval(() => {}, 100)
  page.locator('input').fill('secret', { timeout: 100 })
  await wait(10)
}`
  await withFixture(source, async ({ run, runDirectory }) => {
    const { code, stderr } = await run('--run-dir', runDirectory)
    assert.equal(code, 1)
    assert.match(stderr, /Check for a missing await/)
    const saved = await readFile(join(runDirectory, 'failure.json'), 'utf8')
    assert.doesNotMatch(stderr + saved, /secret/)
    const failure = JSON.parse(saved)
    assert.equal(failure.code, 'FLOW_FAILED')
    assert.equal(failure.flowLocations[0].line, 3)
    await assertDecodes(failure.capturePath)
  })
})

test('CLI reports a failed step rather than the promise that step left waiting', { timeout: 30_000 }, async () => {
  // As in the popup recipe: the click fails, so nothing awaits the event any more and closing the browser fails it.
  const source = `export default async ({ page, click }) => {
  await page.evaluate(() => { document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0"></div>') })
  const opened = page.waitForEvent('popup')
  await click(page.getByRole('button'), { duration: 0.05, dwell: 0 })
  await opened
}`
  await withFixture(source, async ({ run, flow, runDirectory }) => {
    const { code, stderr } = await run('--run-dir', runDirectory)
    assert.equal(code, 1)
    assert.match(stderr, /^traceframe: \[FLOW_TARGET_OBSCURED\]/)
    assert.ok(stderr.includes(`  Flow: ${flow}:4:`))
    assert.equal(JSON.parse(await readFile(join(runDirectory, 'failure.json'), 'utf8')).code, 'FLOW_TARGET_OBSCURED')
  })
})

test('CLI success remains a single JSON summary with empty stderr', { timeout: 30_000 }, async () => {
  await withFixture('export default async ({ wait }) => { await wait(0.1) }', async ({ run, directory }) => {
    const result = await run()
    assert.equal(result.code, 0)
    assert.equal(result.stderr, '')
    assert.equal(result.stdout.trim().split('\n').length, 1)
    const summary = JSON.parse(result.stdout)
    assert.equal(summary.output, join(directory, 'video.mp4'))
    assert.equal(summary.width, 640)
    assert.equal(summary.height, 480)
    assert.equal(summary.fps, 30)
    assert.equal(summary.moveCount, 0)
    assert.equal(summary.clickCount, 0)
    assert.equal(summary.diagnostics, undefined)
    assert.equal(summary.runDirectory, undefined)
    assert.ok(summary.graphics.hardwareAccelerated === true || summary.graphics.fallbackReason)
    // The summary names the x264 settings, which x264 also records in the video.
    assert.deepEqual([summary.crf, summary.encoderPreset], [16, 'veryfast'])
    assert.match((await readFile(summary.output)).toString('latin1'), / crf=16\.0 /)
  })
})
