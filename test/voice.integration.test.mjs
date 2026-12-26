import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from 'playwright'

import { record, recordPage } from '../src/index.mjs'
import { runCommand } from '../src/ffmpeg.mjs'

const viewport = { width: 640, height: 360 }
const PAGE = '<body style="margin: 0; background: #fff"><button style="position: absolute; left: 280px; top: 120px; width: 80px; height: 40px">Save</button>'
const flowSource = (voice) => `export const voice = ${voice}
export default async function ({ page, say, mark }) {
  mark('intro')
  await say('This page has one button.')
  mark('save')
  await say('Now press Save to finish.', { click: page.getByRole('button', { name: 'Save' }), on: 'Save' })
}
`

let directory
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'traceframe-voice-'))
  await writeFile(join(directory, 'page.html'), PAGE)
})
after(() => rm(directory, { recursive: true, force: true }))

async function narratedTake(name, voice, options) {
  const flow = join(directory, `${name}.mjs`)
  await writeFile(flow, flowSource(voice))
  const runDirectory = join(directory, `${name}-run`)
  const summary = await record({
    url: pathToFileURL(join(directory, 'page.html')).href, flow, output: join(directory, `${name}.mp4`),
    preset: 'draft', viewportWidth: viewport.width, viewportHeight: viewport.height, runDirectory, ...options,
  })
  return { summary, runDirectory, filter: await readFile(join(runDirectory, 'render.filter'), 'utf8') }
}

// The gray level at a point of the frame shown at `time`.
async function grayAt(video, time, { x, y }) {
  const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-ss', String(time), '-i', video, '-frames:v', '1', '-vf', `crop=2:2:${x}:${y}`, '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
  return stdout[0]
}

test('narrates a take, presses as the word is said, and captions each line', async () => {
  const { summary, runDirectory, filter } = await narratedTake('captions', true)
  assert.equal(summary.lineCount, 2)
  assert.equal(summary.clickCount, 1)
  assert.equal(summary.audio, true)
  const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', summary.output])
  assert.equal(stdout.trim(), 'aac')

  // The press lands while the line is being spoken, not in the quiet around it.
  const press = Number(filter.match(/\[click0\]overlay=[^;]*between\(t,([\d.]+),/)[1])
  assert.equal(summary.lines[0].click, undefined)
  assert.equal(summary.lines[1].click.word, 'Save')
  assert.ok(Math.abs(summary.lines[1].click.at - press) < 0.001)
  const pcm = join(directory, 'narration.pcm')
  await runCommand('ffmpeg', ['-v', 'error', '-i', join(runDirectory, 'narration.wav'), '-ac', '1', '-ar', '8000', '-f', 's16le', pcm])
  const samples = new Int16Array((await readFile(pcm)).buffer)
  const loudest = (from, to) => Math.max(...samples.subarray(Math.round(from * 8000), Math.round(to * 8000)).map(Math.abs))
  assert.ok(loudest(press - 0.05, press + 0.25) > 3000, `quiet at the press (${press} s)`)

  // Both captions are drawn at the bottom, out of the button's way, while their lines are spoken.
  const windows = [...filter.matchAll(/\[caption\d\]overlay=[^;]*between\(t,([\d.]+),([\d.]+)\)/g)].map((match) => [Number(match[1]), Number(match[2])])
  assert.equal(windows.length, 2)
  assert.deepEqual(summary.lines.map(line => line.text), ['This page has one button.', 'Now press Save to finish.'])
  assert.deepEqual(summary.marks.map(mark => mark.name), ['intro', 'save'])
  for (const [i, line] of summary.lines.entries()) {
    assert.ok(Math.abs(line.start - windows[i][0]) < 0.001 && Math.abs(line.end - windows[i][1]) < 0.001)
    assert.equal(line.overrun, 0)
    assert.ok(summary.marks[i].at <= line.start + 0.002 && line.end <= summary.duration)
  }
  const bottom = { x: viewport.width / 2, y: viewport.height - 40 }
  assert.ok(await grayAt(summary.output, (windows[0][0] + windows[0][1]) / 2, bottom) < 60)
  assert.ok(await grayAt(summary.output, windows[1][1] + 0.2, bottom) > 200)
})

test('narrates without captions', async () => {
  const { summary, runDirectory, filter } = await narratedTake('silent-captions', '{ captions: false }')
  assert.equal(summary.lineCount, 2)
  assert.equal(summary.audio, true)
  assert.doesNotMatch(filter, /caption/)
  await assert.rejects(access(join(runDirectory, 'caption-0.png')))
  assert.ok(await grayAt(summary.output, 1, { x: viewport.width / 2, y: viewport.height - 40 }) > 200)
})

test('narration can frame a subject on an open page without automatic zoom or captions', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport })
    await page.setContent(PAGE)
    const summary = await recordPage({ page, output: join(directory, 'page.mp4'), voice: { captions: false },
      flow: ({ say }) => say('This button saves the changes on this page.', { focus: page.getByRole('button') }) })
    assert.equal(summary.lineCount, 1)
    assert.equal(summary.zooms.length, 1)
    assert.equal(summary.zooms[0].start, summary.lines[0].start)
    assert.ok(summary.zooms[0].end >= summary.lines[0].end)
    assert.equal(summary.audio, true)
    assert.ok(summary.duration > 1.5)
  } finally {
    await browser.close()
  }
})

test('a failed click inside say() points to the click in the flow', async () => {
  const flow = join(directory, 'covered-click.mjs')
  await writeFile(flow, `export const voice = true
export default async ({ page, say, click }) => {
  await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0"></div>'))
  await say('Save it now.', async () => {
    await click(page.getByRole('button'), { duration: 0.05, dwell: 0 })
  })
}`)
  await assert.rejects(record({ flow, url: pathToFileURL(join(directory, 'page.html')).href,
    output: join(directory, 'covered-click.mp4'), preset: 'draft', viewportWidth: viewport.width, viewportHeight: viewport.height }), error => {
    assert.equal(error.code, 'FLOW_TARGET_OBSCURED')
    assert.equal(error.diagnostics.flowLocations[0].line, 5)
    return true
  })
})

test('a final say() without await finishes its page switch and speech before the camera stops', async () => {
  const flow = join(directory, 'last-line.mjs')
  await writeFile(flow, `export const voice = { captions: false }
export default async ({ page, say, switchPage }) => {
  const next = await page.context().newPage()
  await next.setContent('<body style="background:black">Done</body>')
  say('All done.', { during: () => switchPage(next) })
}`)
  const summary = await record({ flow, url: pathToFileURL(join(directory, 'page.html')).href,
    output: join(directory, 'last-line.mp4'), preset: 'draft', viewportWidth: 320, viewportHeight: 240, postRoll: 0 })
  assert.equal(summary.audio, true)
  assert.equal(summary.lineCount, 1)
  assert.ok(summary.lines[0].end <= summary.duration)
})

test('mixes the narration over audio, which is turned down while a line is spoken', async () => {
  // A low hum, below the voice, so its level can be read under the speech, and loud enough to be turned down under
  // every line. Like a recorder running alongside the take, it lasts as long as the take, however slow the machine.
  const hum = join(directory, 'hum.wav')
  let startedAt
  const audio = async (clock) => {
    startedAt = clock.startedAt
    const seconds = (Date.now() - startedAt) / 1000 + 1
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=60:sample_rate=48000:duration=${seconds}`, '-af', 'volume=2', hum])
    return { path: hum, offset: 0 }
  }
  const { summary, filter } = await narratedTake('with-audio', true, { audio, postRoll: 1 })
  assert.equal(summary.lineCount, 2)
  assert.equal(summary.audio, true)
  assert.ok(startedAt > 0)
  assert.equal(summary.startedAt, startedAt)

  const lines = [...filter.matchAll(/\[caption\d\]overlay=[^;]*between\(t,([\d.]+),([\d.]+)\)/g)].map((match) => [Number(match[1]), Number(match[2])])
  const pcm = join(directory, 'hum.pcm')
  await runCommand('ffmpeg', ['-v', 'error', '-i', summary.output, '-af', 'bandpass=f=60:width_type=h:width=20,bandpass=f=60:width_type=h:width=20', '-ac', '1', '-ar', '8000', '-f', 's16le', pcm])
  const samples = new Int16Array((await readFile(pcm)).buffer)
  const level = (from, to) => Math.sqrt(samples.subarray(Math.round(from * 8000), Math.round(to * 8000)).reduce((sum, value) => sum + value * value, 0) / ((to - from) * 8000))
  const during = level(lines[0][0] + 0.3, lines[0][1] - 0.1)
  const after = level(lines[1][1] + 0.3, summary.duration - 0.1)
  assert.ok(after > 1000, `hum at ${after} after the last line, which ends at ${lines[1][1]} s of ${summary.duration} s`)
  assert.ok(during / after < 0.4, `hum at ${during / after} of full during the first line`)
})

test('refuses audio at the narration\'s path before writing the narration over it', async () => {
  const path = join(directory, 'reserved-run', 'narration.wav')
  await mkdir(join(directory, 'reserved-run'))
  await writeFile(path, 'the caller\'s recording')
  await assert.rejects(narratedTake('reserved', true, { audio: async () => ({ path }) }), { code: 'INVALID_CONFIG', message: /reserved recording file/ })
  assert.equal(await readFile(path, 'utf8'), 'the caller\'s recording')
})

test('the voice starts when Traceframe itself already runs at a low priority', { skip: process.platform === 'win32' }, async () => {
  const voice = spawn('nice', ['-n', '15', process.execPath, fileURLToPath(new URL('../src/voice-process.mjs', import.meta.url))], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const exited = once(voice, 'exit')
  try {
    const [message] = await Promise.race([once(voice, 'message'), exited])
    assert.ok(message?.wsEndpoint, message?.error ?? 'the voice process stopped')
  } finally {
    if (voice.connected) voice.disconnect()
    await exited
  }
})
