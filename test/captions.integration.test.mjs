import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright'

import { launchDrawingBrowser } from '../src/browser.mjs'
import { drawCaptions, silentOverlays } from '../src/captions.mjs'
import { runCommand } from '../src/ffmpeg.mjs'
import { record, recordPage } from '../src/index.mjs'

test('draws whole captions that fit the viewport at either edge, even long ones on a small viewport', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-captions-'))
  const browser = await chromium.launch()
  try {
    const small = { width: 320, height: 240 }
    const sentence = 'A very long line that would not fit. '
    const texts = ['Short line.', `${sentence.repeat(15)}${'W'.repeat(80)}`]
    const paths = texts.map((_, index) => join(directory, `${index}.png`))
    // Keep the caption page open afterwards, to check the last caption's text.
    let page
    const keepOpen = {
      async newContext(options) {
        const context = await browser.newContext(options)
        return { newPage: async () => (page = await context.newPage()), close: async () => {} }
      },
    }
    const drawn = await drawCaptions(keepOpen, { texts, viewport: small, scale: 2, paths })
    for (const [index, { box, image }] of drawn.entries()) {
      // 32 pixels from both edges, so the mirrored top position is 32 pixels from the top.
      assert.ok(box.y >= 32 && Math.abs(box.y + box.height - (small.height - 32)) < 0.5, `caption ${index} at ${box.y}, ${box.height} high`)
      assert.ok(image.x >= 0 && image.y >= 0)
      // The PNG is the box plus its shadow margin, at the video's scale, within rounding.
      const png = await readFile(paths[index])
      assert.ok(Math.abs(png.readUInt32BE(16) - (box.width + 2 * (box.x - image.x)) * 2) <= 2)
      assert.ok(Math.abs(png.readUInt32BE(20) - (box.height + 2 * (box.y - image.y)) * 2) <= 2)
    }
    // A short caption keeps the full-size type: one 29-pixel line plus its padding.
    assert.ok(Math.abs(drawn[0].box.height - 53) < 0.5, `short caption ${drawn[0].box.height} high`)
    // The long caption keeps all its text, an unbroken word included, in smaller type.
    const fit = await page.locator('#caption').evaluate((element) => ({
      whole: element.scrollHeight <= element.clientHeight && element.scrollWidth <= element.clientWidth,
      size: getComputedStyle(element).fontSize,
    }))
    assert.equal(fit.whole, true)
    assert.notEqual(fit.size, '20px')
    // A line too long even for the smallest type is refused rather than cut off.
    await assert.rejects(drawCaptions(browser, { texts: [sentence.repeat(40)], viewport: small, scale: 1, paths: [join(directory, 'long.png')] }), { code: 'INVALID_FLOW', message: /too long to caption/ })
  } finally {
    await browser.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('a silent flow exports a timed caption clear of the result and no audio stream', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-silent-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const flow = join(directory, 'flow.mjs')
  await writeFile(flow, `export default async function ({ caption, page, wait }) {
    // The result appears a moment after the action. Caption placement waits for it.
    await page.evaluate(() => {
      const footer = document.querySelector('footer')
      footer.remove()
      setTimeout(() => document.body.append(footer), 150)
    })
    await caption('Saved', { duration: 0.5, avoid: page.locator('footer') })
    await wait(0.2)
  }`)
  const result = await record({
    url: 'data:text/html,<footer style="position:fixed;inset:60%25 0 0;background:white">Balance</footer>',
    flow, output: join(directory, 'out.mp4'), preset: 'draft', viewportWidth: 320, viewportHeight: 240,
  })
  const [caption] = result.captions
  assert.equal(caption.text, 'Saved')
  assert.ok(caption.end > caption.start)
  assert.equal(result.audio, undefined)
  const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', result.output])
  assert.equal(stdout.trim(), 'video')
  async function shade(at) {
    const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', result.output, '-vf',
      'crop=4:4:144:40,scale=1:1', '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
    return stdout[0]
  }
  assert.ok(await shade(caption.start + 0.25) < 65, 'caption background appears at the top')
  assert.ok(await shade(caption.end + 0.12) > 235, 'the top of the picture clears after the cue')
})

test('a shortcut stays clear of an overlapping caption and clears without logging other keys', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-command-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 360, height: 260 } })
  const take = await recordPage({ page, output: join(directory, 'take.mp4'), flow: async ({ press, caption, wait }) => {
    await page.keyboard.press('Escape')
    await wait(0.3)
    await press('Control+k')
    await caption('The command menu', { position: 'bottom', duration: 1.7 })
  } })
  assert.equal(take.captions.length, 1)
  assert.equal(take.audio, undefined)
  const [{ start }] = take.captions
  async function ink(at) {
    const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-ss', String(at), '-i', take.output,
      '-vf', 'crop=200:80:80:16', '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
    return stdout.filter(pixel => pixel < 100).length
  }
  assert.equal(await ink(start - 0.15), 0)
  assert.ok(await ink(start + 0.4) > 500)
  assert.equal(await ink(start + 1.6), 0)
})

test('commands use press order, avoid the resting pointer and yield to captions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-badges-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const viewport = { width: 800, height: 600 }
  const trace = { initialPointer: { x: 400, y: 550 }, moves: [], targets: [], badges: [
    { at: 1.1, keys: ['Esc'] }, { at: 1, keys: ['Double-click'] }, { at: 1.5, keys: ['Esc'] }, { at: 3, keys: ['Ctrl', 'K'] },
  ] }
  const spoken = [{ start: 3, end: 4, box: { x: 0, y: 0, ...viewport } }]
  const focus = [{ start: 1.2, end: 2, box: { x: 450, y: 470, width: 350, height: 130 } }]
  const badges = await silentOverlays([], { directory, viewport, scale: 1, trace, spoken, focus, changes: async () => [] }, browser)
  assert.deepEqual(badges.map(b => [b.start, b.end]), [[1, 1.1], [1.1, 2.9]])
  for (const { box } of badges) assert.ok(box.y + box.height < 550 || box.x > 400 || box.x + box.width < 400)
  assert.ok(badges[1].box.x < 450 || badges[1].box.y < 470)
})

test('caller-owned captions use a fresh context in the connected browser', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-caller-caption-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 320, height: 240 } })
  const previous = process.env.CHROME_PATH
  process.env.CHROME_PATH = join(directory, 'missing-chromium')
  try {
    const take = await recordPage({ page, output: join(directory, 'take.mp4'), flow: async ({ caption }) => {
      await caption('Saved', { duration: 0.1, position: 'top', avoid: page.locator('missing') })
    } })
    assert.equal(take.captions[0].text, 'Saved')
    assert.deepEqual(browser.contexts(), [page.context()])
    assert.equal(page.isClosed(), false)
  } finally {
    if (previous === undefined) delete process.env.CHROME_PATH
    else process.env.CHROME_PATH = previous
  }
})

test('drawing browsers leave process signals with a caller that supplies cancellation', async () => {
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  const counts = () => signals.map(name => process.listenerCount(name))
  const before = counts()
  const browser = await launchDrawingBrowser(undefined, new AbortController().signal)
  try {
    assert.deepEqual(counts(), before)
  } finally {
    await browser.close()
  }
})
