import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { chromium } from 'playwright'

import { chromiumGpuArgs, recordPage } from '../src/index.mjs'
import { outputFrame } from '../src/page-changes.mjs'
import { assertDecodes } from './helpers.mjs'

const run = promisify(execFile)
const viewport = { width: 320, height: 240 }
const html = '<body style="background:#dcecf5"><button style="margin:60px" onclick="this.textContent = \'Saved\'">Save</button></body>'

async function withPage(check, { scale = 1, deviceScaleFactor = scale, persistent = false, isMobile = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-page-'))
  const launch = { args: [...chromiumGpuArgs('off'), ...(scale === 2 ? ['--force-device-scale-factor=2'] : [])] }
  const browser = persistent ? undefined : await chromium.launch(launch)
  const context = persistent
    ? await chromium.launchPersistentContext(join(directory, 'profile'), { ...launch, viewport, deviceScaleFactor })
    : await browser.newContext({ viewport, deviceScaleFactor, isMobile })
  const page = await context.newPage()
  try {
    await page.goto(`data:text/html,${encodeURIComponent(html)}`)
    await check({ page, context, directory, options: { page, scale, output: join(directory, 'video.mp4'), postRoll: 0 } })
  } finally {
    await (browser ?? context).close()
    // On Windows, Chromium can still hold the persistent profile's chrome_debug.log just after closing.
    await rm(directory, { recursive: true, force: true, maxRetries: 10 })
  }
}

async function checkVideo(path, width, height) {
  await assertDecodes(path)
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height,codec_type', '-of', 'json', path])
  assert.deepEqual(JSON.parse(stdout).streams, [{ codec_type: 'video', width, height }])
}

for (const scale of [1, 2]) {
  test(`records a caller page at scale ${scale} and supports another take without changing page settings`, { timeout: 30_000 }, async () => {
    await withPage(async ({ page, options }) => {
      page.setDefaultTimeout(1500)
      const url = page.url()
      const save = page.getByRole('button', { name: 'Save' })
      const result = await recordPage({ ...options, initialPointer: { x: 10, y: 10 }, flow: async ({ page: supplied, click, wait }) => {
        assert.equal(supplied, page)
        await click(save, { duration: 0.05, dwell: 0 })
        await wait(0.1)
      } })
      assert.equal(result.clickCount, 1)
      assert.equal(result.zooms, undefined)
      assert.equal(result.width, viewport.width * scale)
      assert.equal(result.height, viewport.height * scale)
      assert.equal(result.graphics.hardwareAccelerated, false)
      assert.equal(result.graphics.fallbackReason, 'software-rendering')
      assert.equal(page.isClosed(), false)
      assert.equal(page.url(), url)
      assert.deepEqual(page.viewportSize(), viewport)
      assert.equal(await page.getByRole('button').textContent(), 'Saved')
      // A reset to Playwright's 30s timeout would exceed this test's deadline.
      await assert.rejects(page.getByText('Never present').waitFor(), { name: 'TimeoutError' })
      await checkVideo(result.output, result.width, result.height)
      const second = await recordPage({ ...options, flow: async ({ wait }) => wait(0.1) })
      assert.equal(second.clickCount, 0)
    }, { scale })
  })
}

test('navigation hides white and black flashes in the export only, unless the caller keeps them', async () => {
  await withPage(async ({ page, options, directory }) => {
    const listeners = page.listenerCount('framenavigated')
    async function levels(path) {
      const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', path, '-vf', 'crop=8:8:0:0,scale=1:1,format=gray',
        '-f', 'rawvideo', '-'], { encoding: 'buffer' })
      return stdout
    }
    for (const keep of [false, true]) {
      const runDirectory = join(directory, String(keep))
      const result = await recordPage({ ...options, runDirectory, keepLoadingFlashes: keep, flow: async ({ wait, scroll }) => {
        await wait(0.2)
        for (const [blank, loaded] of [['white', '#aaa'], ['black', '#444']]) {
          await page.goto('data:text/html,<body style="background:' + blank + '">')
          await page.evaluate(color => {
            setTimeout(() => {
              document.body.style.background = color
              document.body.innerHTML = '<h1>Ready</h1>'
            }, 220)
          }, loaded)
          await scroll(page.getByRole('heading'))
          await wait(0.2)
        }
      } })
      assert.equal(page.listenerCount('framenavigated'), listeners)
      const raw = await levels(join(runDirectory, 'capture.mkv'))
      assert.ok(raw.some(v => v < 5) && raw.some(v => v > 250))
      const video = await levels(result.output)
      if (keep) {
        assert.equal(result.hiddenFlashes, undefined)
        assert.ok(video.some(v => v < 5) && video.some(v => v > 250))
      } else {
        assert.deepEqual(result.hiddenFlashes.map(f => f.color), ['white', 'black'])
        assert.ok(video.every(v => v > 5 && v < 250))
        for (const { start, end } of result.hiddenFlashes) {
          const first = outputFrame(start, result.fps), next = outputFrame(end, result.fps)
          assert.ok(video.subarray(first, next).every(v => Math.abs(v - video[first - 1]) < 5))
          assert.ok(Math.abs(video[next] - video[first - 1]) > 25)
        }
      }
    }
  })
})

test('a navigation can hide a flash within a duplicate tab but never across a tab switch', async () => {
  await withPage(async ({ page, context, options }) => {
    const duplicate = await context.newPage()
    await duplicate.goto(page.url())
    const result = await recordPage({ ...options, flow: async ({ wait, switchPage }) => {
      await wait(0.2)
      await switchPage(duplicate)
      await wait(0.2)
      await duplicate.goto('data:text/html,<body style="background:white">')
      await wait(0.2)
      await duplicate.evaluate(() => { document.body.style.background = '#888' })
      await wait(0.2)
      await duplicate.goto('data:text/html,<body style="background:black">')
      await wait(0.2)
      await switchPage(page)
      await wait(0.2)
    } })
    assert.deepEqual(result.hiddenFlashes.map(f => f.color), ['white'])
  })
})

test('a helper click can zoom during export without changing the caller page', async () => {
  await withPage(async ({ page, options }) => {
    const result = await recordPage({ ...options, autoZoom: true, flow: async ({ click, wait }) => {
      await wait(0.75)
      await click(page.getByRole('button'))
    } })
    assert.equal(result.zooms.length, 1)
    const [{ start, end }] = result.zooms
    assert.ok(start >= 0 && start < end)
    assert.equal(end, result.duration)
    assert.equal(await page.getByRole('button').textContent(), 'Saved')
    assert.deepEqual(page.viewportSize(), viewport)
    await checkVideo(result.output, viewport.width, viewport.height)
  })
})

test('an unawaited helper failure survives a later step, and caught failures stay caught', async () => {
  await withPage(async ({ options }) => {
    await assert.rejects(recordPage({ ...options, flow: async ({ press, wait }) => {
      press('invalid')
      await wait(1)
      throw new Error('a later step hid the first error')
    } }), { code: 'INVALID_FLOW' })
    await recordPage({ ...options, flow: async ({ press }) => {
      await assert.rejects(press('invalid'), { code: 'INVALID_FLOW' })
    } })
  })
})

test('a failed flow cancels a forgotten click before returning the caller page', async () => {
  await withPage(async ({ page, options }) => {
    const button = page.getByRole('button')
    let pending
    await assert.rejects(recordPage({ ...options, flow: ({ click, wait }) => {
      pending = click(button, { duration: 0.4 })
      wait(-1)
    } }), { code: 'INVALID_FLOW' })
    await assert.rejects(pending)
    assert.equal(await button.textContent(), 'Save')
  })
})

test('a forgotten async function can finish its nested actions on the caller page', async () => {
  await withPage(async ({ page, options }) => {
    const button = page.getByRole('button')
    const result = await recordPage({ ...options, flow: ({ wait, click }) => {
      async function prepare() { await wait(0.1) }
      async function save() {
        await prepare()
        await click(button, { duration: 0.05, dwell: 0 })
      }
      save()
    } })
    assert.equal(result.clickCount, 1)
    assert.equal(await button.textContent(), 'Saved')
  })
})

test('a failed flow releases a press already sent before returning the caller page', async () => {
  await withPage(async ({ page, options }) => {
    const pressed = Promise.withResolvers()
    const down = page.mouse.down.bind(page.mouse)
    page.mouse.down = async options => {
      await down(options)
      pressed.resolve()
      await new Promise(resolve => setTimeout(resolve, 250))
    }
    const button = page.getByRole('button')
    await assert.rejects(recordPage({ ...options, flow: async ({ click }) => {
      click(button, { duration: 0.05, dwell: 0 })
      await pressed.promise
      throw new Error('failed during press')
    } }), /failed during press/)
    assert.equal(await button.textContent(), 'Saved')
  })
})

test('a failed flow releases shortcut modifiers before returning the caller page', async () => {
  await withPage(async ({ page, options }) => {
    const releasing = Promise.withResolvers()
    const up = page.keyboard.up.bind(page.keyboard)
    page.keyboard.up = async key => {
      releasing.resolve()
      await new Promise(resolve => setTimeout(resolve, 250))
      await up(key)
    }
    await assert.rejects(recordPage({ ...options, flow: async ({ press }) => {
      press('Control+k')
      await releasing.promise
      throw new Error('failed during shortcut')
    } }), /failed during shortcut/)
    await page.evaluate(() => { document.onkeydown = event => { document.title = String(event.ctrlKey) } })
    await page.keyboard.press('x')
    assert.equal(await page.title(), 'false')
  })
})

test('later activity on the caller page leaves the finished take’s marks intact', async () => {
  await withPage(async ({ page, options }) => {
    const controller = new AbortController()
    const result = await recordPage({ ...options, signal: controller.signal, flow: ({ mark, wait }) => {
      mark('ready')
      wait(0.1)
      queueMicrotask(() => mark('after return'))
      page.once('framenavigated', () => mark('navigation'))
    } })
    controller.abort()
    await page.goto('about:blank')
    assert.deepEqual(result.marks.map(({ name }) => name), ['ready'])

    let lateMark
    await assert.rejects(recordPage({ ...options, flow: ({ mark }) => {
      lateMark = mark
      throw new Error('failed take')
    } }), { code: 'FLOW_FAILED' })
    assert.doesNotThrow(() => lateMark())
  })
})

test('records from a persistent context and leaves it usable', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, context, options }) => {
    const result = await recordPage({ ...options, flow: async ({ click }) => click(page.getByRole('button'), { duration: 0.01, dwell: 0 }) })
    assert.equal(result.graphics.fallbackReason, 'software-rendering')
    assert.equal(await page.getByRole('button').textContent(), 'Saved')
    assert.ok(context.pages().includes(page))
    const next = await context.newPage()
    await next.close()
  }, { persistent: true })
})

test('cancelling the graphics check detaches the session and leaves the caller page usable', async (t) => {
  await withPage(async ({ page, context, options }) => {
    const controller = new AbortController()
    const reason = new Error('cancel graphics check')
    let detached = false
    t.mock.method(context.browser(), 'newBrowserCDPSession', async () => ({
      send() { controller.abort(reason); return new Promise(() => {}) },
      async detach() { detached = true },
    }))
    await assert.rejects(recordPage({ ...options, signal: controller.signal, flow: () => assert.fail('flow started') }), error => error === reason)
    assert.equal(detached, true)
    assert.equal(await page.getByRole('button').textContent(), 'Save')
  })
})

test('capture quality reaches Chromium and diagnostics describe delivered frames', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, options }) => {
    const start = page.screencast.start.bind(page.screencast)
    const frames = []
    page.screencast.start = (settings) => {
      assert.equal(settings.quality, 80)
      return start({ ...settings, onFrame(frame) {
        frames.push(frame.timestamp)
        return settings.onFrame(frame)
      } })
    }
    const result = await recordPage({ ...options, captureQuality: 80, captureDiagnostics: true, flow: async ({ click, wait }) => {
      await click(page.getByRole('button'), { duration: 0.05, dwell: 0 })
      await wait(0.2)
    } })
    assert.ok(frames.length > 1)
    assert.equal(result.captureStats.framesReceived, frames.length)
    assert.equal(result.captureStats.sourceSpanSeconds, (Math.max(...frames) - Math.min(...frames)) / 1000)
    assert.ok(result.captureStats.receivedFps > 0)
    await checkVideo(result.output, viewport.width, viewport.height)
  })
})

async function cornerColors(output) {
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', output, '-vf', 'crop=8:8:0:0,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
  return stdout
}

test('recovers dropped pictures during a pause, at flow end and during post-roll', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, options }) => {
    await page.setContent('<body style="background:red">')
    // After a pause, deliver one stale frame and simulate Chromium dropping every subsequent update.
    const start = page.screencast.start.bind(page.screencast)
    let first, deliver
    page.screencast.start = ({ onFrame, ...settings }) => {
      deliver = onFrame
      return start({ ...settings, onFrame(frame) {
        if (first) return
        first = frame
        return onFrame(frame)
      } })
    }
    const { output } = await recordPage({ ...options, postRoll: 1.8, flow: async ({ wait }) => {
      await wait(0.4)
      await deliver({ ...first, timestamp: Date.now() })
      await page.evaluate(() => { document.body.style.background = 'lime' })
      await wait(1.5)
      await page.evaluate(() => {
        document.body.style.background = 'blue'
        setTimeout(() => { document.body.style.background = 'gray' }, 400)
        setTimeout(() => { document.body.style.background = 'black' }, 800)
        setTimeout(() => { document.body.style.background = 'red' }, 1400)
      })
      // The first check after this stale frame catches gray. Keep checking until the page settles on black.
      setTimeout(() => deliver({ ...first, timestamp: Date.now() }), 400)
    } })
    const colors = await cornerColors(output)
    assert.ok(colors[0] > 220, 'starts red')
    assert.ok(colors.some((level, index) => index % 3 === 1 && level > 220), 'shows green during the pause')
    assert.ok(colors.some((level, index) => index % 3 === 2 && level > 220), 'shows blue at flow end')
    assert.ok(colors.some((level, index) => index % 3 === 0 && level < 30 && colors[index + 1] < 30 && colors[index + 2] < 30),
      'shows black during post-roll')
    assert.ok(colors.at(-3) > 220, 'returns to red at shutdown')
  })
})

test('a final paint delivered during shutdown is visible without post-roll', async () => {
  await withPage(async ({ page, options }) => {
    await page.setContent('<body style="background:red">')
    const { output } = await recordPage({ ...options, flow: async ({ wait }) => {
      await wait(0.2)
      await page.evaluate(() => { document.body.style.background = 'blue' })
    } })
    const colors = await cornerColors(output)
    assert.ok(colors.at(-1) > 220, 'ends blue')
  })
})

test('DPR alone cannot silently create a padded, misaligned scale-2 recording', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, options }) => {
    assert.equal(await page.evaluate(() => devicePixelRatio), 2)
    let called = false
    await assert.rejects(recordPage({ ...options, scale: 2, flow: () => { called = true } }), { code: 'CAPTURE_SIZE_MISMATCH' })
    assert.equal(called, false)
    assert.equal(page.isClosed(), false)
    // Geometry rejection stopped our screencast, so the page can immediately be reused at its actual scale.
    await recordPage({ ...options, flow: async ({ wait }) => wait(0.1) })
  }, { deviceScaleFactor: 2 })
})

for (const mobile of [true, false]) {
  test(`rejects ${mobile ? 'mobile layout scaling' : 'pinch zoom'} before recording or moving the caller pointer`, { timeout: 30_000 }, async (t) => {
    await withPage(async ({ page, context, options }) => {
      const cdp = await context.newCDPSession(page)
      if (!mobile) await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1.5 })
      const geometry = () => page.evaluate(() => [innerWidth, innerHeight, visualViewport.scale, visualViewport.offsetLeft, visualViewport.offsetTop])
      const before = await geometry()
      assert.notEqual(before[2], 1)
      if (!mobile) assert.deepEqual(before.slice(0, 2), [viewport.width, viewport.height])
      const move = t.mock.method(page.mouse, 'move')
      const start = t.mock.method(page.screencast, 'start')
      let called = false
      await assert.rejects(recordPage({ ...options, flow: () => { called = true } }), { code: 'CAPTURE_SIZE_MISMATCH' })
      assert.equal(called, false)
      assert.equal(move.mock.callCount(), 0)
      assert.equal(start.mock.callCount(), 0)
      assert.deepEqual(await geometry(), before)
      // The caller can restore supported geometry and record again on the same page.
      await page.setContent(`<meta name="viewport" content="width=device-width">${html}`)
      if (!mobile) await cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 })
      await recordPage({ ...options, flow: async ({ click }) => click(page.getByRole('button'), { duration: 0.01, dwell: 0 }) })
      assert.equal(await page.getByRole('button').textContent(), 'Saved')
    }, { isMobile: mobile })
  })
}

for (const cancel of [false, true]) {
  test(`an unresponsive geometry read ${cancel ? 'can be cancelled' : 'has a startup deadline'}`, { timeout: 30_000 }, async (t) => {
    await withPage(async ({ page, options }) => {
      const entered = Promise.withResolvers()
      const release = Promise.withResolvers()
      t.after(() => release.resolve())
      const controller = new AbortController()
      const reason = new Error('cancel geometry check')
      const evaluate = page.evaluate.bind(page)
      let evaluation
      const read = t.mock.method(page, 'evaluate', (...args) => {
        evaluation = release.promise.then(() => evaluate(...args))
        entered.resolve()
        return evaluation
      })
      const move = t.mock.method(page.mouse, 'move')
      const start = t.mock.method(page.screencast, 'start')
      const flow = t.mock.fn()
      try {
        const rejected = assert.rejects(recordPage({ ...options, signal: controller.signal, flow }), cancel
          ? error => error === reason
          : { code: 'CAPTURE_SIZE_MISMATCH', message: /verify page geometry within 10 seconds/ })
        await Promise.race([entered.promise, rejected])
        if (cancel) controller.abort(reason)
        await rejected
      } finally {
        release.resolve()
        await evaluation
        read.mock.restore()
      }
      assert.equal(flow.mock.callCount(), 0)
      assert.equal(move.mock.callCount(), 0)
      assert.equal(start.mock.callCount(), 0)
      await recordPage({ ...options, flow: async ({ wait }) => wait(0.1) })
    })
  })
}

test('successive takes release detached targets while preserving caller-owned handles', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, context, options }) => {
    const cdp = await context.newCDPSession(page)
    const callerHandle = await page.locator('body').elementHandle()
    try {
      for (let take = 0; take < 3; take++) {
        await page.evaluate(() => {
          const button = document.createElement('button')
          button.textContent = 'Remove'
          button.onclick = () => button.remove()
          document.body.replaceChildren(button)
          window.targets ??= []
          window.targets.push(new WeakRef(button))
        })
        await recordPage({ ...options, flow: async ({ click }) => click(page.getByRole('button'), { duration: 0.01, dwell: 0 }) })
        await cdp.send('HeapProfiler.collectGarbage')
        assert.deepEqual(await page.evaluate(() => targets.map(ref => Boolean(ref.deref()))), Array(take + 1).fill(false))
        assert.equal(await callerHandle.evaluate(body => body.isConnected), true)
      }
    } finally {
      await callerHandle.dispose()
    }
  })
})

test('a helper releases a handle that arrives after the recording was cancelled', { timeout: 30_000 }, async (t) => {
  await withPage(async ({ page, context, options }) => {
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    t.after(() => release.resolve())
    const controller = new AbortController()
    const reason = new Error('cancel before handle arrives')
    const button = page.getByRole('button')
    const getHandle = button.elementHandle.bind(button)
    button.elementHandle = async (options) => {
      const element = await getHandle(options)
      entered.resolve()
      await release.promise
      return element
    }
    let helper
    try {
      const rejected = assert.rejects(recordPage({ ...options, signal: controller.signal, flow: ({ hover }) => {
        helper = hover(button, { duration: 0.01 })
        return helper
      } }), error => error === reason)
      await Promise.race([entered.promise, rejected])
      controller.abort(reason)
      await rejected
      await page.evaluate(() => {
        const button = document.querySelector('button')
        window.target = new WeakRef(button)
        button.remove()
      })
    } finally {
      release.resolve()
      await assert.rejects(helper)
    }
    // A detached node can remain in Chromium's rendering state until the next frame.
    await page.evaluate(() => new Promise(requestAnimationFrame))
    const cdp = await context.newCDPSession(page)
    await cdp.send('HeapProfiler.collectGarbage')
    assert.equal(await page.evaluate(() => Boolean(target.deref())), false)
  })
})

test('downscaled frames cannot hide a changed page viewport', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, options }) => {
    const start = page.screencast.start.bind(page.screencast)
    page.screencast.start = async (settings) => {
      await page.setViewportSize({ width: 640, height: 480 })
      return start(settings)
    }
    let called = false
    await assert.rejects(recordPage({ ...options, flow: () => { called = true } }), error => {
      assert.equal(error.code, 'CAPTURE_SIZE_MISMATCH')
      assert.match(error.message, /320×240 for a 640×480 viewport; expected 320×240 for a 320×240 viewport/)
      assert.doesNotMatch(error.message, /force-device-scale-factor/)
      return true
    })
    assert.equal(called, false)
    assert.equal(page.isClosed(), false)
  })
})

test('a first picture in the size from before a resize does not fail the recording', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, options }) => {
    const start = page.screencast.start.bind(page.screencast)
    page.screencast.start = async (settings) => {
      const first = Promise.withResolvers()
      await start({ ...settings, size: { width: 160, height: 120 }, onFrame(frame) { first.resolve(); return settings.onFrame(frame) } })
      await first.promise
      await page.screencast.stop()
      return start(settings)
    }
    await recordPage({ ...options, flow: ({ wait }) => wait(0.1) })
    await checkVideo(options.output, viewport.width, viewport.height)
  })
})

test('callback failures retain diagnostic artifacts without a flow filename and allow reuse', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, directory, options }) => {
    const problem = new Error('expected Saved')
    const runDirectory = join(directory, 'run')
    await assert.rejects(recordPage({ ...options, runDirectory, flow: async ({ wait }) => { await wait(0.1); throw problem } }), error => {
      assert.equal(error.code, 'FLOW_FAILED')
      assert.equal(error.cause, problem)
      assert.deepEqual(error.diagnostics.flowLocations, [])
      assert.ok(Number.isFinite(error.diagnostics.recordingTime))
      assert.equal(error.diagnostics.capturePath, join(runDirectory, 'capture.mkv'))
      assert.equal(error.diagnostics.screenshotPath, join(runDirectory, 'failure.png'))
      return true
    })
    assert.ok((await readFile(join(runDirectory, 'failure.png'))).length > 0)
    await checkVideo(join(runDirectory, 'capture.mkv'), viewport.width, viewport.height)
    assert.equal(page.isClosed(), false)
    await recordPage({ ...options, flow: async ({ wait }) => wait(0.1) })
  })
})

test('cancellation preserves the caller reason and leaves the page reusable', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, options }) => {
    const controller = new AbortController()
    const reason = new Error('caller cancelled')
    await assert.rejects(recordPage({ ...options, signal: controller.signal, flow: async ({ click }) => {
      controller.abort(reason)
      await click(page.getByRole('button'))
    } }), error => error === reason)
    assert.equal(reason.diagnostics, undefined)
    assert.equal(await page.getByRole('button').textContent(), 'Save')
    await recordPage({ ...options, flow: async ({ wait }) => wait(0.1) })
  })
})

test('a timed-out callback cannot click after its target becomes enabled', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, options }) => {
    const button = page.getByRole('button')
    await button.evaluate(node => { node.disabled = true })
    await assert.rejects(recordPage({ ...options, flowTimeout: 0.2, flow: ({ click }) => click(button, { duration: 0.01, dwell: 0 }) }), { code: 'FLOW_TOO_LONG' })
    await button.evaluate(node => { node.disabled = false })
    await recordPage({ ...options, flow: async ({ wait }) => wait(0.2) })
    assert.equal(await button.textContent(), 'Save')
  })
})

test('overlapping calls reject without disturbing the first take', { timeout: 30_000 }, async () => {
  await withPage(async ({ options }) => {
    const entered = Promise.withResolvers()
    const finish = Promise.withResolvers()
    const first = recordPage({ ...options, flow: async () => { entered.resolve(); await finish.promise } })
    try {
      await Promise.race([entered.promise, first])
      await assert.rejects(recordPage({ ...options, flow: () => {} }), { code: 'PAGE_RECORDING_ACTIVE' })
    } finally {
      finish.resolve()
      await first
    }
  })
})

test('an existing caller screencast survives a rejected recording attempt', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, directory, options }) => {
    const path = join(directory, 'caller.webm')
    await page.screencast.start({ path, size: viewport, fps: 30 })
    await assert.rejects(recordPage({ ...options, flow: () => {} }), /already started/)
    await assert.rejects(page.screencast.start(), /already started/)
    await page.screencast.stop()
    await checkVideo(path, viewport.width, viewport.height)
  })
})

test('page closure during a take reports the independently saved partial capture', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, context, directory, options }) => {
    const runDirectory = join(directory, 'run')
    await assert.rejects(recordPage({ ...options, runDirectory, flow: () => page.close() }), error => {
      assert.equal(error.code, 'PAGE_CLOSED')
      assert.equal(error.diagnostics?.capturePath, join(runDirectory, 'capture.mkv'))
      assert.equal(error.diagnostics?.failurePath, join(runDirectory, 'failure.json'))
      return true
    })
    assert.deepEqual(await readdir(runDirectory), ['capture.mkv', 'failure.json'])
    await checkVideo(join(runDirectory, 'capture.mkv'), viewport.width, viewport.height)
    const other = await context.newPage()
    await other.close()
  })
})

test('a Playwright action on the closed recording page identifies the closure', async () => {
  await withPage(async ({ page, options }) => {
    await assert.rejects(recordPage({ ...options, flow: async () => {
      await page.close()
      await page.locator('button').click()
    } }), { code: 'PAGE_CLOSED' })
  })
})

test('a page that crashes stops the take even if the flow never touches it again', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, directory, options }) => {
    const runDirectory = join(directory, 'run')
    await assert.rejects(recordPage({ ...options, runDirectory, flow: async ({ wait }) => {
      page.goto('chrome://crash').catch(() => {})
      await wait(20)
    } }), error => {
      assert.equal(error.code, 'PAGE_CRASHED')
      assert.ok(error.diagnostics.recordingTime < 10)
      return true
    })
    await checkVideo(join(runDirectory, 'capture.mkv'), viewport.width, viewport.height)
  })
})

test('a capture write failure rejects promptly, preserves the old output and releases the caller page', { timeout: 30_000 }, async () => {
  await withPage(async ({ page, directory, options }) => {
    const runDirectory = join(directory, 'run')
    await mkdir(join(runDirectory, 'capture.mkv'), { recursive: true })
    await writeFile(options.output, 'previous output')
    await assert.rejects(recordPage({ ...options, runDirectory, flow: ({ wait }) => wait(60) }), { code: 'CAPTURE_FAILED' })
    assert.equal(await readFile(options.output, 'utf8'), 'previous output')
    assert.equal(page.isClosed(), false)
    await recordPage({ ...options, flow: ({ wait }) => wait(0.1) })
    await checkVideo(options.output, viewport.width, viewport.height)
  })
})

test('records the opener, a popup, and the opener again on one timeline', { timeout: 30_000 }, async () => {
  await withPage(async ({ options, page }) => {
    await page.setContent('<body style="background:red"><button onclick="window.open()">Open</button></body>')
    const result = await recordPage({ ...options, flow: async ({ click, switchPage, wait, mark }) => {
      await wait(0.15)
      mark('opener')
      const opened = page.waitForEvent('popup')
      await click(page.locator('button'), { duration: 0.02, dwell: 0 })
      const popup = await opened
      await popup.setContent('<body style="background:blue"><button onclick="this.textContent=1">Save</button></body>')
      assert.equal(await switchPage(popup), popup)
      await assert.rejects(recordPage({ ...options, page: popup, flow() {} }), { code: 'PAGE_RECORDING_ACTIVE' })
      await assert.rejects(click(page.locator('button')), { code: 'INVALID_FLOW' })
      await click(popup.locator('button'), { duration: 0.02, dwell: 0 })
      assert.equal(await popup.locator('button').textContent(), '1')
      mark('popup')
      await wait(0.15)
      await popup.close()
      await switchPage(page)
      await wait(0.15)
      mark('returned')
      await wait(0.1)
    } })
    assert.equal(result.clickCount, 2)
    for (const { at, name } of result.marks) {
      const { stdout } = await run('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', result.output, '-vf', 'crop=2:2:200:150', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
      assert.ok(name === 'popup' ? stdout[2] > 220 && stdout[0] < 30 : stdout[0] > 220 && stdout[2] < 30, name)
    }
  })
})

test('a rejected popup preflight leaves it available while the opener is still recording', async () => {
  await withPage(async ({ options, context, directory }) => {
    const popup = await context.newPage()
    await popup.setViewportSize({ width: 240, height: 160 })
    await recordPage({ ...options, flow: async ({ switchPage, mark }) => {
      await assert.rejects(switchPage(popup), { code: 'CAPTURE_SIZE_MISMATCH' })
      await recordPage({ page: popup, output: join(directory, 'popup.mp4'), postRoll: 0, flow: ({ wait }) => wait(0.1) })
      mark('still recording opener')
    } })
  })
})

test('a switch to a page with a caller screencast leaves that subscription running', async () => {
  await withPage(async ({ options, context }) => {
    const other = await context.newPage()
    await other.screencast.start({ onFrame() {} })
    await assert.rejects(recordPage({ ...options, flow: ({ switchPage }) => switchPage(other) }), /already started/)
    await assert.rejects(other.screencast.start(), /already started/)
    await other.screencast.stop()
    await recordPage({ ...options, page: other, flow: ({ wait }) => wait(0.05) })
  })
})

test('cancelling a page switch stops its subscription and releases both pages', async () => {
  await withPage(async ({ options, context, page }) => {
    const other = await context.newPage()
    const controller = new AbortController()
    const reason = new Error('cancel switch')
    const original = other.screencast.start.bind(other.screencast)
    other.screencast.start = async settings => {
      await original(settings)
      controller.abort(reason)
    }
    await assert.rejects(recordPage({ ...options, signal: controller.signal, flow: ({ switchPage }) => switchPage(other) }), error => error === reason)
    other.screencast.start = original
    for (const target of [other, page]) {
      await recordPage({ ...options, page: target, flow: ({ wait }) => wait(0.05) })
    }
  })
})

test('scroll diagnostics distinguish moving source pictures from a stationary target', async () => {
  await withPage(async ({ page, options }) => {
    await page.setContent('<body style="height:2000px;background:repeating-linear-gradient(red, blue 19px)"><button style="margin-top:1000px">Result</button></body>')
    const result = await recordPage({ ...options, captureDiagnostics: true, flow: async ({ scroll, wait }) => {
      const target = page.getByRole('button')
      await scroll(target, { duration: 0.6 })
      await wait(0.1)
      await scroll(target, { duration: 0.6 })
    } })
    const [moving, still] = result.captureStats.scrolls
    // A slow runner can deliver too few pictures to measure much of the movement's time.
    assert.ok(moving.end - moving.start >= 0.6 && moving.changedFrames > 1 && moving.changedFps > 0, JSON.stringify(moving))
    assert.ok(moving.distance > 500 && moving.motionSeconds > 0 && moving.motionFps > 0, JSON.stringify(moving))
    assert.equal(still.changedFrames, 0)
    assert.equal(still.distance, 0)
    assert.equal(still.motionFps, 0)
  })
})

test('scroll measurement starts once the target exists and does not judge an instant jump', async () => {
  await withPage(async ({ page, options }) => {
    await page.setContent('<body style="height:4000px"><p id="status">Loading</p></body>')
    const result = await recordPage({ ...options, captureDiagnostics: true, flow: async ({ scroll }) => {
      // The label changes while scroll() waits for its target, which appears after 0.6 seconds.
      await page.evaluate(() => {
        let count = 0
        const tick = setInterval(() => { document.getElementById('status').textContent = `Loading ${++count}` }, 100)
        setTimeout(() => {
          clearInterval(tick)
          document.body.insertAdjacentHTML('beforeend', '<h1 style="margin-top:3000px">Result</h1>')
        }, 600)
      })
      await scroll(page.getByRole('heading'))
      await scroll(page.locator('#status'), { duration: 0 })
    } })
    const [found, jump] = result.captureStats.scrolls
    assert.ok(found.start >= 0.6 && found.distance > 1000, JSON.stringify(found))
    assert.equal(jump.distance, undefined)
  })
})

test('a scroll the page cannot paint at the output rate is reported as choppy', async (t) => {
  const warnings = t.mock.method(console, 'error', () => {})
  await withPage(async ({ page, options }) => {
    // The page keeps its main thread busy for 50 ms of every frame, so the timed scroll moves at most about 20 times
    // a second. Stripes make every step a new picture: behind a fixed background, nothing visibly moved on macOS.
    await page.setContent(`<body style="height:6000px;background:repeating-linear-gradient(red, blue 19px)">
      <h1 style="margin-top:5000px">Result</h1>
      <script>requestAnimationFrame(function busy() { const until = performance.now() + 50; while (performance.now() < until); requestAnimationFrame(busy) })</script></body>`)
    const result = await recordPage({ ...options, fps: 60, flow: async ({ scroll }) => scroll(page.getByRole('heading'), { duration: 1.5 }) })
    assert.equal(result.choppyScrolls.length, 1)
    assert.ok(result.choppyScrolls[0].motionFps < 45)
    assert.equal(result.captureStats, undefined)
    assert.match(warnings.mock.calls.at(-1).arguments[0], /received \d+ frames per second while moving(, with a pause of up to [\d.]+ s)?, against 60 FPS output/)
  })
})
