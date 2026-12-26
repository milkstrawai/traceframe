import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { chromium } from 'playwright'

import { record, recordPage } from '../src/index.mjs'
import { probeFfmpeg, runCommand } from '../src/ffmpeg.mjs'
import { renderVideo } from '../src/render.mjs'
import { assertDecodes } from './helpers.mjs'

const exec = promisify(execFile)
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const viewport = { width: 320, height: 240 }

let media
before(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-audio-media-'))
  media = {
    directory,
    path: join(directory, 'stereo tones.wav'),
    rawPath: join(directory, 'capture.webm'),
    late: join(directory, 'late.mkv'),
    shifted: join(directory, 'shifted.webm'),
    live: join(directory, 'live.webm'),
    gapped: join(directory, 'gapped.mka'),
    jittered: join(directory, 'jittered.webm'),
  }
  // Different, separated tones in each channel expose both timing and routing mistakes.
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', "aevalsrc=exprs='if(between(t,0.25,0.35),0.5*sin(2*PI*880*t),0)|if(between(t,0.6,0.7),0.5*sin(2*PI*440*t),0)':s=44100:d=1", media.path])
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=320x240:r=60:d=1', '-c:v', 'libvpx-vp9', media.rawPath])
  await runCommand('ffmpeg', ['-v', 'error', '-i', media.rawPath, '-itsoffset', '0.7', '-i', media.path, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'pcm_s16le', media.late])
  await runCommand('ffmpeg', ['-v', 'error', '-i', media.path, '-c:a', 'libopus', '-avoid_negative_ts', 'disabled', '-output_ts_offset', '-0.5', media.shifted])
  await runCommand('ffmpeg', ['-v', 'error', '-i', media.path, '-c:a', 'libopus', '-live', '1', media.live])
  await runCommand('ffmpeg', ['-v', 'error', '-i', media.path, '-af', "aselect='not(between(t,0.4,0.5))'", '-c:a', 'pcm_s16le', media.gapped])
  // Real recorders jitter packet timestamps without losing audio samples.
  const steady = join(directory, 'steady.webm')
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', '-c:a', 'libopus', '-frame_duration', '20', steady])
  await runCommand('ffmpeg', ['-v', 'error', '-i', steady, '-c', 'copy', '-bsf:a', 'setts=pts=PTS+mod(N\\,2)*0.005/TB:dts=DTS+mod(N\\,2)*0.005/TB', media.jittered])
})
after(async () => { if (media) await rm(media.directory, { recursive: true, force: true }) })

async function withMedia(check) {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-audio-'))
  try {
    await check({ ...media, directory })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function inspect(path) {
  await assertDecodes(path)
  const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', path])
  const media = JSON.parse(stdout)
  const audio = media.streams.filter((stream) => stream.codec_type === 'audio')
  assert.equal(audio.length, 1)
  assert.equal(audio[0].codec_name, 'aac')
  assert.equal(audio[0].channels, 2)
  assert.equal(audio[0].sample_rate, '48000')
  const pcm = await exec('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:a:0', '-f', 'f32le', '-acodec', 'pcm_f32le', 'pipe:1'], { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024 })
  return { ...media, samples: pcm.stdout }
}

function rms(samples, channel, start, end) {
  const first = Math.max(0, Math.round(start * 48000))
  const last = Math.min(samples.length / 8, Math.round(end * 48000))
  assert.ok(last > first, `Missing samples at ${start}–${end}`)
  let sum = 0
  for (let index = first; index < last; index++) sum += samples.readFloatLE(index * 8 + channel * 4) ** 2
  return Math.sqrt(sum / (last - first))
}

for (const [offset, end, clicks, fps] of [[0, 1.4, false, 30], [0.375, 1.4, true, 60], [-0.2, 1.4, false, 60], [-0.5, 0.6, true, 30]]) {
  test(`audio offset ${offset}s aligns both channels and preserves a ${end}s video at ${fps} FPS`, { timeout: 30_000 }, async () => {
    await withMedia(async ({ directory, path, rawPath, late }) => {
      const output = join(directory, 'result.mp4')
      const { duration } = await renderVideo({
        rawPath,
        directory,
        trace: { initialPointer: { x: 10, y: 20 }, moves: [], clicks: clicks ? [{ at: 0.1, point: { x: 100, y: 100 } }] : [], end },
        config: { video: { ...viewport, fps }, scale: 1, postRoll: 0, output },
        ffmpeg: await probeFfmpeg({ audio: true }),
        audio: { path: offset === -0.2 ? late : path, offset },
      })
      const media = await inspect(output)
      assert.ok(Math.abs(duration - end) <= 1.5 / fps)
      assert.ok(Math.abs(media.samples.length / 8 / 48000 - end) < 0.04)
      for (const [channel, at] of [[0, 0.25], [1, 0.6]]) {
        const start = at + offset
        if (start < 0) {
          assert.ok(rms(media.samples, channel, 0, 0.05) < 0.003)
        } else {
          assert.ok(rms(media.samples, channel, start + 0.02, start + 0.08) > 0.25)
          if (start > 0.06) assert.ok(rms(media.samples, channel, start - 0.05, start - 0.02) < 0.003)
          assert.ok(rms(media.samples, 1 - channel, start + 0.02, start + 0.08) < 0.003)
        }
      }
      assert.ok(rms(media.samples, 0, end - 0.08, end - 0.02) < 0.003)
      assert.ok(rms(media.samples, 1, end - 0.08, end - 0.02) < 0.003)
    })
  })
}

test('audio timestamp gaps remain silent without pulling later sounds forward', { timeout: 30_000 }, async () => {
  await withMedia(async ({ directory, rawPath, gapped }) => {
    const output = join(directory, 'gapped.mp4')
    await renderVideo({
      rawPath, directory,
      trace: { initialPointer: { x: 10, y: 20 }, moves: [], clicks: [], end: 1.2 },
      config: { video: { ...viewport, fps: 30 }, scale: 1, postRoll: 0, output },
      ffmpeg: await probeFfmpeg({ audio: true }), audio: { path: gapped, offset: 0 },
    })
    const { samples } = await inspect(output)
    assert.ok(rms(samples, 0, 0.27, 0.33) > 0.25)
    assert.ok(rms(samples, 1, 0.47, 0.53) < 0.003)
    assert.ok(rms(samples, 1, 0.62, 0.68) > 0.25)
    assert.ok(Math.abs(samples.length / 8 / 48000 - 1.2) < 0.04)
  })
})

test('ordinary recorder timestamp jitter does not insert silence or discontinuities', { timeout: 30_000 }, async () => {
  await withMedia(async ({ directory, rawPath, jittered }) => {
    const output = join(directory, 'jittered.mp4')
    await renderVideo({
      rawPath, directory,
      trace: { initialPointer: { x: 10, y: 20 }, moves: [], clicks: [], end: 1 },
      config: { video: { ...viewport, fps: 30 }, scale: 1, postRoll: 0, output },
      ffmpeg: await probeFfmpeg({ audio: true }), audio: { path: jittered, offset: 0 },
    })
    const { samples } = await inspect(output)
    let peak = 0, quiet = 0
    for (let index = 4800; index < 43200; index++) peak = Math.max(peak, Math.abs(samples.readFloatLE(index * 8)))
    assert.ok(peak > 0.04, 'The continuous tone is missing.')
    for (let index = 4800; index < 43200; index++) {
      const current = samples.readFloatLE(index * 8)
      const next = samples.readFloatLE((index + 1) * 8)
      assert.ok(Math.abs(next - current) < peak * 0.12, `Audio discontinuity at sample ${index}.`)
      quiet = Math.abs(current) < peak * 0.02 ? quiet + 1 : 0
      assert.ok(quiet < 48, `Inserted silence at sample ${index}.`)
    }
  })
})

test('static audio errors reject before a caller-page flow and preserve the previous output', { timeout: 30_000 }, async () => {
  await withMedia(async ({ directory, path, rawPath }) => {
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport })
      const output = join(directory, 'video.mp4')
      await writeFile(output, 'previous output')
      let called = false
      for (const input of [join(directory, 'missing.wav'), directory, rawPath]) {
        await assert.rejects(recordPage({ page, output, audio: { path: input }, flow: () => { called = true } }), { code: 'AUDIO_INVALID' })
      }
      for (const name of ['capture.mkv', 'capture.webm', 'render.filter', 'audio.filter', 'failure.png', 'failure.json', 'narration.wav', 'clicks.pcm']) {
        const input = join(directory, name)
        await copyFile(path, input)
        await assert.rejects(recordPage({ page, output, runDirectory: directory, audio: { path: input }, flow: () => { called = true } }), { code: 'INVALID_CONFIG' })
        assert.deepEqual(await readFile(input), await readFile(path))
      }
      assert.equal(called, false)
      assert.equal(page.isClosed(), false)
      assert.equal(await readFile(output, 'utf8'), 'previous output')
      // Failed preflight leaves neither a page lock nor a running screencast.
      const result = await recordPage({ page, output, audio: { path }, flow: async ({ wait }) => wait(0.8) })
      assert.equal(result.audio, true)
      await inspect(output)
    } finally {
      await browser.close()
    }
  })
})

test('negative audio offsets use samples rather than container duration and can trim all audio', { timeout: 30_000 }, async () => {
  await withMedia(async ({ directory, path, shifted, live }) => {
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport })
      for (const [index, [input, offset]] of [[shifted, -0.6], [path, -2], [live, -2]].entries()) {
        const result = await recordPage({ page, output: join(directory, `${index}.mp4`), postRoll: 0, audio: { path: input, offset }, flow: async ({ wait }) => wait(0.3) })
        assert.equal(result.audio, true)
        const { samples } = await inspect(result.output)
        if (offset === -0.6) {
          assert.ok(rms(samples, 1, 0.02, 0.08) > 0.25)
          assert.ok(rms(samples, 0, 0.02, 0.08) < 0.003)
        } else {
          // Older AAC decoders can emit negative zero for silent samples.
          for (let byte = 0; byte < samples.length; byte += 4) assert.ok(samples.readFloatLE(byte) === 0)
        }
      }
    } finally {
      await browser.close()
    }
  })
})

test('an audio supplier cannot overwrite its input through the retained filter file', { timeout: 30_000 }, async () => {
  await withMedia(async ({ directory, path }) => {
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport })
      const output = join(directory, 'video.mp4')
      const input = join(directory, 'render.filter')
      await writeFile(output, 'previous output')
      await assert.rejects(recordPage({
        page, output, runDirectory: directory, postRoll: 0, flow: async ({ wait }) => wait(0.1),
        audio: async () => { await copyFile(path, input); return { path: input } },
      }), { code: 'INVALID_CONFIG' })
      assert.deepEqual(await readFile(input), await readFile(path))
      assert.equal(await readFile(output, 'utf8'), 'previous output')
      assert.equal(page.isClosed(), false)
    } finally {
      await browser.close()
    }
  })
})

test('an audio supplier uses the first-frame clock, runs after capture, and preserves caller ownership', { timeout: 30_000 }, async () => {
  await withMedia(async ({ directory, path }) => {
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport })
      await page.setContent('<button onclick="this.textContent=\'Done\'">Save</button>')
      let eventAt
      let completed = false
      let supplied = false
      const requestedAt = Date.now()
      const result = await recordPage({
        page, output: join(directory, 'video.mp4'), postRoll: 0,
        flow: async ({ click, wait }) => {
          eventAt = Date.now()
          await click(page.getByRole('button'), { duration: 0.05, dwell: 0 })
          await wait(0.8)
          completed = true
        },
        audio: async ({ startedAt, signal }) => {
          assert.equal(completed, true)
          assert.equal(signal, undefined)
          // startedAt is the first frame's time from Chromium, which stamps a frame up to about 18 ms later than Node's
          // clock reads when the frame arrives, so a flow that starts right away can begin "before" the first frame.
          // 50 ms leaves about three times that.
          const lead = 50
          assert.ok(startedAt >= requestedAt && startedAt <= eventAt + lead, `startedAt ${startedAt} should be from ${requestedAt} to ${eventAt} + ${lead} ms`)
          const generated = join(directory, 'recorded.wav')
          await writeFile(generated, await readFile(path))
          supplied = true
          // A supplier can include metadata from its own recorder alongside the file and offset.
          return { path: generated, offset: (eventAt - startedAt) / 1000, startedAt }
        },
      })
      assert.equal(supplied, true)
      assert.equal(result.audio, true)
      assert.equal(page.isClosed(), false)
      assert.equal(await page.getByRole('button').textContent(), 'Done')
      await inspect(result.output)
    } finally {
      await browser.close()
    }
  })
})

test('managed record and CLI both add audio, including a negative CLI offset', { timeout: 30_000 }, async () => {
  await withMedia(async ({ directory, path }) => {
    const flow = join(directory, 'flow.mjs')
    await writeFile(flow, 'export default async ({ wait }) => { await wait(0.8) }')
    const options = { url: 'data:text/html,<h1>Audio demo</h1>', flow, preset: 'draft', viewportWidth: 320, viewportHeight: 240, postRoll: 0 }
    const summary = await record({ ...options, output: join(directory, 'api.mp4'), audio: { path } })
    assert.equal(summary.audio, true)
    await inspect(summary.output)
    const { stdout, stderr } = await exec(process.execPath, [cli, 'record', '--url', options.url, '--flow', flow, '--preset', 'draft', '--viewport-width', '320', '--viewport-height', '240', '--post-roll', '0', '--audio', path, '--audio-offset=-0.2', '--out', join(directory, 'cli.mp4')])
    assert.equal(stderr, '')
    const cliSummary = JSON.parse(stdout)
    assert.equal(cliSummary.audio, true)
    const media = await inspect(cliSummary.output)
    assert.ok(rms(media.samples, 0, 0.07, 0.13) > 0.25)
  })
})

test('audio outside the video and a failed audio supplier preserve output and retain the capture', { timeout: 30_000 }, async () => {
  await withMedia(async ({ directory, path }) => {
    const flow = join(directory, 'flow.mjs')
    await writeFile(flow, 'export default async ({ wait }) => { await wait(0.1) }')
    const output = join(directory, 'video.mp4')
    await writeFile(output, 'previous output')
    const cases = [
      [{ path, offset: 10 }, { code: 'AUDIO_OUTSIDE_VIDEO' }],
      [() => undefined, { code: 'INVALID_CONFIG' }],
      [() => { throw new Error('recorder failed') }, { message: 'recorder failed' }],
    ]
    for (const [index, [audio, expected]] of cases.entries()) {
      const runDirectory = join(directory, `run-${index}`)
      await assert.rejects(record({ url: 'data:text/html,<p>Demo</p>', flow, output, preset: 'draft', viewportWidth: 320, viewportHeight: 240, postRoll: 0, runDirectory, audio }), (error) => {
        for (const [key, value] of Object.entries(expected)) assert.equal(error[key], value)
        assert.equal(error.diagnostics.capturePath, join(runDirectory, 'capture.mkv'))
        return true
      })
      assert.equal(await readFile(output, 'utf8'), 'previous output')
      assert.ok((await readdir(runDirectory)).includes('capture.mkv'))
    }
  })
})

test('flow failure skips audio collection, and cooperative audio cancellation leaves the page reusable', { timeout: 30_000 }, async () => {
  await withMedia(async ({ directory, path }) => {
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport })
      const output = join(directory, 'video.mp4')
      let collected = false
      await assert.rejects(recordPage({ page, output, flow: () => { throw new Error('flow failed') }, audio: () => { collected = true; return { path } } }), /flow failed/)
      assert.equal(collected, false)
      const controller = new AbortController()
      const reason = new Error('cancel audio collection')
      await assert.rejects(recordPage({
        page, output, signal: controller.signal, postRoll: 0,
        flow: async ({ wait }) => wait(0.1),
        audio: async ({ signal }) => {
          assert.equal(signal, controller.signal)
          controller.abort(reason)
          await delay(1000, undefined, { signal })
          return { path }
        },
      }), (error) => error === reason)
      assert.equal(page.isClosed(), false)
      assert.equal((await readdir(directory)).some((file) => file.endsWith('.tmp.mp4') || file === 'video.mp4'), false)
      await recordPage({ page, output, flow: async ({ wait }) => wait(0.1) })
    } finally {
      await browser.close()
    }
  })
})

test('aborting an audio render removes its temporary output and preserves the previous file', { timeout: 30_000 }, async () => {
  await withMedia(async ({ directory, path }) => {
    const browser = await chromium.launch()
    const controller = new AbortController()
    const reason = new Error('cancel audio render')
    let watcher
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
      const output = join(directory, 'video.mp4')
      await writeFile(output, 'previous output')
      watcher = setInterval(async () => {
        if ((await readdir(directory)).some((name) => name.endsWith('.tmp.mp4'))) controller.abort(reason)
      }, 10)
      await assert.rejects(recordPage({ page, output, fps: 60, audio: { path }, signal: controller.signal, flow: async ({ wait }) => wait(2) }), (error) => error === reason)
      assert.equal(await readFile(output, 'utf8'), 'previous output')
      assert.equal((await readdir(directory)).some((name) => name.endsWith('.tmp.mp4')), false)
      assert.equal(page.isClosed(), false)
    } finally {
      clearInterval(watcher)
      await browser.close()
    }
  })
})

test('padded audio cannot hide a truncated video or replace the previous output', { timeout: 30_000 }, async () => {
  await withMedia(async ({ directory, path, rawPath }) => {
    const output = join(directory, 'video.mp4')
    await writeFile(output, 'previous output')
    await assert.rejects(renderVideo({
      rawPath, directory,
      trace: { initialPointer: { x: 10, y: 20 }, moves: [], clicks: [], end: 3 },
      config: { video: { ...viewport, fps: 30 }, scale: 1, postRoll: 0, output },
      // Force early video EOF; FFmpeg 7's repeat mode can extend the video.
      ffmpeg: { ...await probeFfmpeg({ audio: true }), overlayEofAction: 'endall' },
      audio: { path, offset: 0 },
    }), { code: 'OUTPUT_MISMATCH' })
    assert.equal(await readFile(output, 'utf8'), 'previous output')
    assert.equal((await readdir(directory)).some((name) => name.endsWith('.tmp.mp4')), false)
  })
})

test('click sound alone adds an AAC track only for helper presses', async () => {
  await withMedia(async ({ directory }) => {
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport })
      await page.setContent('<button>Save</button>')
      const target = page.getByRole('button')
      const options = { page, output: join(directory, 'out.mp4'), clickSound: true, postRoll: 0.1 }
      const quiet = await recordPage({ ...options, runDirectory: join(directory, 'quiet'), flow: async ({ hover }) => {
        await hover(target)
        await page.keyboard.type('demo')
        await page.keyboard.press('Escape')
      } })
      assert.equal(quiet.audio, undefined)
      assert.equal((await readdir(quiet.runDirectory)).includes('audio.filter'), false)
      const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv', quiet.output])
      assert.equal(stdout, '')
      const take = await recordPage({ ...options, flow: async ({ click }) => click(target) })
      assert.equal(take.audio, true)
      const { samples } = await inspect(take.output)
      assert.ok(rms(samples, 0, 0, take.duration) > 0.001)

      // This take reproduced the FFmpeg 9 freeze. Abort the encoder if it stalls again.
      const keys = await recordPage({ ...options, runDirectory: directory, postRoll: 0, signal: AbortSignal.timeout(30_000), flow: async ({ press, wait }) => {
        await wait(0.2)
        await press('Control+k')
        await wait(0.4)
        await press('Escape')
      } })
      assert.equal(keys.audio, true)
      assert.equal(keys.clickCount, 0)
      assert.match(await readFile(join(directory, 'audio.filter'), 'utf8'), /\[finalAudio\]/)
      // The final key sound extends the take. Keep its badge visible too.
      const last = await runCommand('ffmpeg', ['-v', 'error', '-ss', String(keys.duration - 0.08), '-i', keys.output,
        '-vf', 'crop=320:100:0:140', '-frames:v', '1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
      assert.ok(last.stdout.filter(pixel => pixel < 100).length > 900)
      const track = await readFile(join(directory, 'clicks.pcm'))
      const { samples: keyboard } = await inspect(keys.output)
      for (const name of ['shortcut', 'key']) {
        const clip = await readFile(new URL(`../src/assets/${name}.pcm`, import.meta.url))
        const offset = track.indexOf(clip)
        assert.ok(offset >= 0, `missing ${name}`)
        const at = offset / 2 / 48000 + 0.018
        assert.ok(rms(keyboard, 0, at - 0.1, at - 0.03) < 0.001)
        assert.ok(rms(keyboard, 0, at - 0.02, at + 0.05) > 0.005, 'key contact')
        assert.ok(rms(keyboard, 0, at + 0.05, at + 0.12) > 0.002, 'key return')
      }
    } finally {
      await browser.close()
    }
  })
})

test('typing alone plays varied taps through the last character, while passwords stay silent', async () => {
  await withMedia(async ({ directory }) => {
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport })
      await page.setContent(`<input type="password"><textarea
        oninput="if (this.value.endsWith('!')) document.body.style.background = 'black'"></textarea>`)
      const options = { page, output: join(directory, 'out.mp4'), clickSound: true, postRoll: 0 }
      const quiet = await recordPage({ ...options, flow: ({ type }) => type(page.locator('input'), 'demo') })
      assert.equal(quiet.audio, undefined)

      const take = await recordPage({ ...options, runDirectory: directory, flow: async ({ type, wait }) => {
        await wait(0.15)
        await type(page.locator('textarea'), 'hello!', { delay: 120 })
      } })
      assert.equal(take.audio, true)
      assert.equal(take.clickCount, 0)
      assert.ok(!JSON.stringify(take).includes('hello!'))
      const { stdout: frames } = await runCommand('ffmpeg', ['-v', 'error', '-i', take.output,
        '-vf', 'crop=16:16:280:200,scale=2:2', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
      assert.ok(frames[0] > 200 && frames.at(-1) < 40, 'the final character must appear even without post-roll')
      const track = await readFile(join(directory, 'clicks.pcm'))
      const { samples } = await inspect(take.output)
      for (let i = 1; i <= 6; i++) {
        const clip = await readFile(new URL(`../src/assets/type-${i}.pcm`, import.meta.url))
        const offset = track.indexOf(clip)
        assert.ok(offset >= 0, `missing typing sound ${i}`)
        const start = offset / 2 / 48000
        assert.ok(rms(samples, 0, start, start + 0.05) > 0.001)
      }
    } finally {
      await browser.close()
    }
  })
})

test('a Shift-click can overlap a command and typing stays on the same clock', async () => {
  await withMedia(async ({ directory, rawPath }) => {
    const point = { x: 50, y: 50 }
    const trace = { initialPointer: point, moves: [], drags: [], end: 0.6,
      clicks: [{ at: 0.1, releasedAt: 0.2, point }],
      badges: [{ at: 0.1, keys: ['Shift', 'Click'] }, { at: 0.218, keys: ['Esc'], keyboard: true }], typing: [0.46] }
    await renderVideo({ rawPath, directory, trace, ffmpeg: await probeFfmpeg({ audio: true }),
      config: { video: { ...viewport, fps: 30 }, scale: 1, postRoll: 0, clickVolume: 1, output: join(directory, 'mixed.mp4') } })
    const track = await readFile(join(directory, 'clicks.pcm'))
    const [click, release, key] = await Promise.all(['click', 'release', 'key'].map(name => readFile(new URL(`../src/assets/${name}.pcm`, import.meta.url))))
    assert.equal(track.indexOf(click), 0.1 * 48000 * 2)
    // The keyboard recording starts 18 ms before contact, exactly at mouse-up.
    const mixed = track.subarray(0.2 * 48000 * 2)
    for (let i = 0; i < release.length; i += 2) assert.equal(mixed.readInt16LE(i), release.readInt16LE(i) + key.readInt16LE(i))
    const tap = await readFile(new URL('../src/assets/type-1.pcm', import.meta.url))
    assert.equal(track.indexOf(tap), Math.round((trace.typing[0] - 0.012) * 48000) * 2)
  })
})

test('a drag alone plays both sounds, including a final drop with no post-roll', async () => {
  await withMedia(async ({ directory }) => {
    const browser = await chromium.launch()
    try {
      const page = await browser.newPage({ viewport })
      await page.setContent(`<button onpointerdown="window.pressed = Date.now()">Drag</button>
        <script>window.onpointerup = () => {
          window.released = Date.now()
          requestAnimationFrame(() => document.body.style.background = 'black')
        }</script>`)
      const take = await recordPage({
        page, output: join(directory, 'drag.mp4'), clickSound: true, autoZoom: true, hideIdleCursor: true, postRoll: 0,
        flow: ({ drag }) => drag(page.getByRole('button'), { x: 200, y: 160 }, { duration: 0.4 }),
      })
      assert.equal(take.audio, true)
      assert.equal(take.dragCount, 1)
      assert.equal(take.clickCount, 0)
      assert.deepEqual(take.zooms, [])
      const [down, up] = (await page.evaluate(() => [window.pressed, window.released])).map(t => (t - take.startedAt) / 1000)
      assert.ok(up - down >= 0.55)
      const { samples } = await inspect(take.output)
      assert.ok(rms(samples, 0, down - 0.06, down + 0.06) > 0.01)
      assert.ok(rms(samples, 0, down + 0.1, up - 0.1) < 0.001)
      assert.ok(rms(samples, 0, up - 0.06, Math.min(up + 0.04, take.duration)) > 0.008)
      const { stdout: frames } = await runCommand('ffmpeg', ['-v', 'error', '-i', take.output, '-vf', 'scale=2:2',
        '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
      assert.ok(frames[0] > 200 && frames.at(-1) < 40, 'the drop must be visible on the last frame')
    } finally {
      await browser.close()
    }
  })
})

test('press and release sounds scale together and keep stereo and narration in sync', async () => {
  await withMedia(async ({ directory, path, rawPath }) => {
    const point = { x: 50, y: 50 }, output = join(directory, 'taps.mp4')
    // A slow mousedown handler can delay the last release until after its pulse has ended.
    const trace = { initialPointer: point, moves: [], drags: [], clicks: [{ at: 0.093, releasedAt: 0.197, point }, { at: 0.802, releasedAt: 1.2, point }], end: 1.2 }
    const ffmpeg = await probeFfmpeg({ audio: true })
    const config = { video: { ...viewport, fps: 30 }, scale: 1, postRoll: 0, output }
    // The external file has a left tone at 0.25 s and a right tone at 0.6 s.
    const narration = { path: join(directory, 'speech.wav'), spoken: [{ start: 0.95, end: 1.05 }] }
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', "aevalsrc=exprs='0.2*sin(2*PI*440*t)*between(t,0.95,1.05)':s=48000:d=1.2", narration.path])
    for (const clickVolume of [1, 0.5, 2]) {
      await renderVideo({ rawPath, directory, ffmpeg, trace, config: { ...config, clickVolume },
        ...(clickVolume === 0.5 && { audio: { path, offset: 0 }, narration }) })
      const { samples } = await inspect(output)
      for (const channel of [0, 1]) {
        for (const { at, releasedAt } of trace.clicks) {
          assert.ok(rms(samples, channel, at - 0.03, at - 0.002) < 0.001)
          const tap = rms(samples, channel, at, at + 0.03)
          assert.ok(Math.abs(tap / clickVolume - 0.031) < 0.003, `click RMS ${tap} at ${at}`)
          assert.ok(rms(samples, channel, at + 0.05, at + 0.09) < 0.001)
          const release = rms(samples, channel, releasedAt, releasedAt + 0.03)
          assert.ok(Math.abs(release / clickVolume - 0.020) < 0.003, `release RMS ${release} at ${releasedAt}`)
        }
        if (clickVolume === 0.5) {
          const start = channel ? 0.6 : 0.25
          assert.ok(rms(samples, channel, start + 0.01, start + 0.09) > 0.3)
          assert.ok(Math.abs(rms(samples, channel, 0.96, 1.04) - 0.1) < 0.01)
        }
      }
    }
  })
})
