import test from 'node:test'
import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { alignDrags } from '../src/cursor.mjs'
import { probeFfmpeg, runCommand } from '../src/ffmpeg.mjs'
import { createJpegCapture } from '../src/jpeg-capture.mjs'
import { buildRenderFilters, duckUnderVoice, renderVideo } from '../src/render.mjs'

test('a drag follows the last sample painted on a shared frame and ignores a delayed drop', () => {
  const move = { at: 1, duration: 1, drag: true, samples: [{ at: 1.49, progress: 0.5 }, { at: 1.51, progress: 0.52 }] }
  const pictures = [{ at: 1.493 }, { at: 1.514 }]
  const [at30, at60, late] = [{ ...move }, { ...move }, { ...move }]
  alignDrags([at30], pictures, 30)
  alignDrags([at60], pictures, 60)
  alignDrags([late], [{ at: 2 }], 30)
  assert.equal(at30.at, 0.98)
  assert.ok(Math.abs(at60.at - 1) < 0.004)
  assert.equal(late.at, 1)
})

test('draws one cursor segment per move and one pulse per click', () => {
  const trace = { initialPointer: { x: 10, y: 20 }, moves: [], clicks: [] }
  let from = trace.initialPointer
  for (let index = 0; index < 3; index += 1) {
    const to = { x: 100 + index * 10, y: 120 }
    trace.moves.push({ at: index, duration: 0.5, from, to })
    trace.clicks.push({ at: index + 0.75, point: to })
    from = to
  }
  const { script } = buildRenderFilters({ rawPath: 'capture.mkv', trace, scale: 1, fps: 60, overlayEofAction: 'pass' })
  assert.match(script, /split=4\[cursor0\]\[cursor1\]\[cursor2\]\[cursor3\]/)
  assert.match(script, /\[2:v\]format=rgba,split=3\[pulse0\]\[pulse1\]\[pulse2\]/)
  assert.deepEqual(script.match(/\[click\d+\]overlay/g), ['[click0]overlay', '[click1]overlay', '[click2]overlay'])
  assert.match(script, /enable='between\(t,0\.75,0\.99\)'/)
  assert.match(script, /enable='gte\(t,0\)\*lt\(t,1\)'/)
  assert.equal(script.match(/:format=yuv420(?!p)/g).length, script.match(/overlay=/g).length)
  // In 4:2:0, overlays start on even pixels: the moving cursor and the pulses are rounded to the nearest one.
  assert.equal(script.match(/overlay=x='2\*round\(\([^']*\)\/2\)':y='2\*round\(\(/g).length, 6)
  assert.match(script, /\[cursor0\]overlay=x=4:y=18:/)
  assert.match(script, /\[final\]$/)
})

test('a cancelled move stops partway along its original easing curve', () => {
  const from = { x: 0, y: 0 }, to = { x: 600, y: 120 }
  const trace = { initialPointer: from, moves: [{ at: 1, duration: 0.5, from, to, progress: 0.25 }], clicks: [] }
  const { script } = buildRenderFilters({ rawPath: 'capture.mkv', trace, scale: 1, fps: 60, overlayEofAction: 'pass' })
  assert.ok(script.includes('clip((t-1)/0.5,0,0.25)'))
})

test('draws captions over the page and under the click pulses and cursor', () => {
  const trace = { initialPointer: { x: 10, y: 20 }, moves: [{ at: 0, duration: 0.5, from: { x: 10, y: 20 }, to: { x: 50, y: 60 } }], clicks: [{ at: 1, point: { x: 50, y: 60 } }] }
  const captions = [{ path: 'one.png', start: 0.5, end: 1.5, x: 10, y: 20 }, { path: 'two.png', start: 2, end: 3.25, x: 30, y: 40 }]
  const { captureGraph, script, audioScript } = buildRenderFilters({ rawPath: 'capture.mkv', trace, scale: 1, fps: 60, audio: { offset: 0 }, captions, overlayEofAction: 'pass' })
  assert.match(captureGraph, /fps=60$/)
  assert.match(captureGraph, /,colorspace=[^,]*:range=tv:format=yuv420p,tpad=/)
  assert.match(script, /^\[0:v\]null\[page0\];\[4:v\]scale=out_color_matrix=bt709:out_range=tv,format=yuva420p,setpts=PTS-STARTPTS\+0\.5\/TB\[caption0\];/)
  assert.match(script, /\[page0\]\[caption0\]overlay=x=10:y=20:eof_action=pass:format=yuv420:enable='between\(t,0\.5,1\.5\)'\[page1\]/)
  assert.match(script, /\[5:v\][^;]*\+2\/TB\[caption1\];\[page1\]\[caption1\]overlay=x=30:y=40:[^;]*'between\(t,2,3\.25\)'\[video0\]/)
  assert.ok(script.indexOf('[video0]') < script.indexOf('[click0]'))
  // Looping overlays and audio in one graph can stall FFmpeg 9.
  assert.doesNotMatch(script, /\[finalAudio\]/)
  assert.match(audioScript, /\[3:a:0\]/)
})

test('shows a caption only while its line is spoken, at the nearest even pixel', async () => {
  // These path characters also have meaning in an FFmpeg filter graph.
  const directory = await mkdtemp(join(tmpdir(), "traceframe-caption's [clip],part;-"))
  try {
    const width = 160, height = 120, fps = 30
    const rawPath = join(directory, 'capture.mkv'), image = join(directory, 'caption.png'), white = join(directory, 'white.jpg')
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=white:s=${width}x${height}`, '-frames:v', '1', white])
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=40x20', '-frames:v', '1', image])
    // FFmpeg can take a % and digits before a d for a frame number.
    const encoded = join(directory, 'my%20docs')
    await mkdir(encoded)
    await copyFile(image, join(encoded, 'caption.png'))
    const capture = createJpegCapture(rawPath, { width, height, fps, onError: assert.fail })
    await capture.append({ data: await readFile(white), timestamp: 1000 })
    await capture.stop(1900)
    const output = join(directory, 'output.mp4')
    await renderVideo({ rawPath, directory, ffmpeg: await probeFfmpeg(),
      trace: { initialPointer: { x: 150, y: 110 }, moves: [], clicks: [], end: 0.9 },
      config: { video: { width, height, fps }, scale: 1, postRoll: 0, output },
      captions: [{ path: join(encoded, 'caption.png'), start: 0.3, end: 0.6, x: 31, y: 41 },
        { path: image, start: 0.1, end: 0.3, x: 10, y: 10, command: true },
        { path: image, start: 0.3, end: 0.6, x: 70, y: 10, command: true }],
    })
    const pixels = join(directory, 'pixels.gray')
    await runCommand('ffmpeg', ['-v', 'error', '-i', output, '-pix_fmt', 'gray', '-f', 'rawvideo', pixels])
    const frames = await readFile(pixels)
    const inside = (frame) => frames[frame * width * height + 50 * width + 50]
    const shown = Array.from({ length: frames.length / (width * height) }, (_, frame) => inside(frame) < 30)
    assert.deepEqual(shown.map((dark, frame) => dark ? frame : -1).filter((frame) => frame >= 0), [9, 10, 11, 12, 13, 14, 15, 16, 17, 18])
    // At exactly 0.3 seconds only the new command should be visible.
    const badge = (frame, x) => frames[frame * width * height + 20 * width + x] < 30
    assert.ok(badge(8, 20) && !badge(8, 80))
    assert.ok(!badge(9, 20) && badge(9, 80))
    // Asked for at (31, 41), the 40×20 caption covers 32–71 across and 42–61 down.
    const pixel = (x, y) => frames[12 * width * height + y * width + x]
    for (const [x, y] of [[32, 42], [71, 42], [32, 61], [71, 61]]) assert.ok(pixel(x, y) < 30, `inside at ${x}, ${y}`)
    for (const [x, y] of [[31, 50], [72, 50], [50, 41], [50, 62]]) assert.ok(pixel(x, y) > 225, `outside at ${x}, ${y}`)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('gives the page and the overlays drawn over it the same BT.709 colours', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-colours-'))
  try {
    const width = 160, height = 120, fps = 30
    const rawPath = join(directory, 'capture.mkv'), page = join(directory, 'page.jpg'), image = join(directory, 'caption.png')
    // A red page, as Chromium's JPEGs encode it, under a red caption image.
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=red:s=${width}x${height}`, '-frames:v', '1', '-pix_fmt', 'yuvj420p', page])
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=40x40', '-frames:v', '1', image])
    const capture = createJpegCapture(rawPath, { width, height, fps, onError: assert.fail })
    await capture.append({ data: await readFile(page), timestamp: 1000 })
    await capture.stop(1500)
    const output = join(directory, 'output.mp4')
    await renderVideo({ rawPath, directory, ffmpeg: await probeFfmpeg(),
      trace: { initialPointer: { x: 150, y: 110 }, moves: [], clicks: [], end: 0.5 },
      config: { video: { width, height, fps }, scale: 1, postRoll: 0, output },
      captions: [{ path: image, start: 0, end: 0.5, x: 20, y: 20 }],
    })
    const pixels = join(directory, 'pixels.yuv')
    await runCommand('ffmpeg', ['-v', 'error', '-i', output, '-frames:v', '1', '-pix_fmt', 'yuv444p', '-f', 'rawvideo', pixels])
    const frame = await readFile(pixels)
    const yuv = (x, y) => [0, 1, 2].map(plane => frame[plane * width * height + y * width + x])
    // Red in BT.709 at video range is Y 63, U 102, V 240; the BT.601 matrix would give Y 81, U 90.
    for (const [x, y] of [[40, 40], [100, 80]]) {
      yuv(x, y).forEach((value, plane) => assert.ok(Math.abs(value - [63, 102, 240][plane]) <= 2, `${['Y', 'U', 'V'][plane]} ${value} at ${x}, ${y}`))
    }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('turns the audio down under the narration just enough to sit 18 dB below the voice', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-duck-'))
  try {
    const width = 160, height = 120, fps = 30, rate = 8000
    const rawPath = join(directory, 'capture.mkv'), white = join(directory, 'white.jpg')
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=c=white:s=${width}x${height}`, '-frames:v', '1', white])
    const capture = createJpegCapture(rawPath, { width, height, fps, onError: assert.fail })
    await capture.append({ data: await readFile(white), timestamp: 1000 })
    await capture.stop(8000)
    // A 440 Hz tone that starts half a second in and steps from quiet to loud to very quiet, under a 1 kHz voice: two
    // lines half a second apart, then a louder line, then the loudest over the very quiet tone.
    const tone = join(directory, 'tone.wav'), narration = join(directory, 'narration.wav')
    const toneLevels = [0.0625, 0.25, 0.02]
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `aevalsrc=exprs='sin(2*PI*440*t)*if(lt(t,2.4),${toneLevels[0]},if(lt(t,4.2),${toneLevels[1]},${toneLevels[2]}))':s=48000:d=7`, tone])
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', "aevalsrc=exprs='sin(2*PI*1000*t)*(0.125*(between(t,1,1.5)+between(t,2,2.4))+between(t,3.4,4.2)+between(t,5.4,6))':s=48000:d=7", narration])
    const output = join(directory, 'output.mp4')
    await renderVideo({ rawPath, directory, ffmpeg: await probeFfmpeg({ audio: true }),
      trace: { initialPointer: { x: 150, y: 110 }, moves: [], clicks: [], end: 7 },
      config: { video: { width, height, fps }, scale: 1, postRoll: 0, output },
      audio: { path: tone, offset: 0.5 },
      narration: { path: narration, spoken: [{ start: 1, end: 1.5 }, { start: 2, end: 2.4 }, { start: 3.4, end: 4.2 }, { start: 5.4, end: 6 }] },
    })
    // The cut each dip needs, from FFmpeg's own loudness of each input over it.
    const loudnessOver = async (path, from, to) => {
      const { stderr } = await runCommand('ffmpeg', ['-nostats', '-ss', String(from), '-t', String(to - from), '-i', path, '-af', 'aformat=channel_layouts=stereo,ebur128', '-f', 'null', '-'])
      return Number(stderr.match(/I:\s+(-?[\d.]+) LUFS/g).at(-1).match(/-?[\d.]+/)[0])
    }
    const neededCut = async (from, to) => Math.max(0, await loudnessOver(tone, from - 0.5, to - 0.5) - (await loudnessOver(narration, from, to) - 18))
    const cuts = [await neededCut(1, 2.4), await neededCut(3.4, 4.2), await neededCut(5.4, 6)]
    assert.ok(cuts[0] > 8 && cuts[1] > 3 && cuts[0] - cuts[1] > 3, `cuts ${cuts}`)
    assert.equal(cuts[2], 0)

    // Only the tone, read through a narrow band around it.
    const pcm = join(directory, 'output.pcm')
    await runCommand('ffmpeg', ['-v', 'error', '-i', output, '-af', 'bandpass=f=440:width_type=h:width=20,bandpass=f=440:width_type=h:width=20', '-ac', '1', '-ar', String(rate), '-f', 's16le', pcm])
    const samples = new Int16Array((await readFile(pcm)).buffer)
    const level = (from, to) => Math.sqrt(samples.subarray(from * rate, to * rate).reduce((sum, value) => sum + value * value, 0) / ((to - from) * rate))
    const full = level(0.55, 0.75) / toneLevels[0]
    assert.ok(full > 1000, `tone at ${full}`)
    assert.ok(level(0.1, 0.4) < 10)
    const expect = (from, to, toneLevel, cut) => {
      const gain = level(from, to) / (full * toneLevel)
      assert.ok(Math.abs(20 * Math.log10(gain) + cut) < 0.5, `${(20 * Math.log10(gain)).toFixed(2)} dB from ${from} to ${to} s, expected ${-cut.toFixed(2)}`)
    }
    // Down by the first cut through both lines and the short gap between them, back up after, down by the smaller
    // cut for the louder line, and left as it is under the loudest line, where the tone is already quiet enough.
    for (const [from, to] of [[1.05, 1.45], [1.55, 1.95], [2.05, 2.35]]) expect(from, to, toneLevels[0], cuts[0])
    expect(2.95, 3.15, toneLevels[1], 0)
    expect(3.45, 4.15, toneLevels[1], cuts[1])
    expect(4.45, 4.65, toneLevels[1], 0)
    expect(5.45, 5.95, toneLevels[2], 0)
    expect(6.25, 6.5, toneLevels[2], 0)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('FFmpeg lowers and restores the background through more than 100 separate narration lines', async () => {
  const trace = { initialPointer: { x: 0, y: 0 }, moves: [], clicks: [] }
  const duck = Array.from({ length: 120 }, (_, i) => ({ start: i * 2, end: i * 2 + 0.5, cut: 20 }))
  const { audioScript } = buildRenderFilters({ trace, scale: 1, fps: 30, audio: { offset: 0 }, narration: {}, duck })
  // Replace the background file (input 2) with a constant and the voice (input 3) with silence
  // so we can measure the gain directly from the mixed samples.
  const graph = `aevalsrc=0.5|0.5:s=48000[2:a:0];anullsrc=r=48000[3:a:0];${audioScript}`
  const rate = 200 // Keep four minutes of stereo samples below runCommand's 1 MiB buffer limit.
  const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-filter_complex', graph, '-map', '[finalAudio]',
    '-t', String(duck.length * 2), '-ar', String(rate), '-f', 'f32le', '-'], { encoding: 'buffer' })
  const sample = time => stdout.readFloatLE(time * rate * 8)
  for (const { start } of duck) {
    assert.ok(Math.abs(sample(start + 0.25) - 0.05) < 0.001, `lowered at ${start}s`)
    assert.ok(Math.abs(sample(start + 1) - 0.5) < 0.001, `restored after ${start}s`)
  }
})

test('turns the audio down under a short last line and under audio that overlaps the edge of a line', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-duck-edges-'))
  try {
    // A 440 Hz tone 6 dB louder than a 1 kHz voice, whose track ends with its last line, as the narration's does.
    const file = async (name, expression, seconds) => {
      const path = join(directory, `${name}.wav`)
      await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `aevalsrc=exprs='${expression}':s=48000:d=${seconds}`, path])
      return path
    }
    const cut = async (name, audio, start, end) => {
      const voice = await file(`${name}-voice`, `sin(2*PI*1000*t)*0.125*gte(t,${start})`, end)
      return (await duckUnderVoice(audio, { path: voice, spoken: [{ start, end }] })).map((dip) => dip.cut)
    }
    const [tone, shortTone] = await Promise.all([file('tone', 'sin(2*PI*440*t)*0.25', 3), file('short-tone', 'sin(2*PI*440*t)*0.25', 1.1)])
    const [short, starting, ending, after] = await Promise.all([
      // A 0.3 second last line.
      cut('short', { path: tone, offset: 0 }, 1, 1.3),
      // Audio that starts 50 ms before the last line ends, or ends 50 ms after a line starts, off the 100 ms blocks.
      cut('starting', { path: tone, offset: 2 }, 1, 2.05),
      cut('ending', { path: shortTone, offset: 0 }, 1.05, 2),
      // Audio that starts after the last line.
      cut('after', { path: tone, offset: 2.5 }, 1, 2),
    ])
    for (const cuts of [short, starting, ending]) assert.ok(cuts[0] > 12, `cut ${cuts}`)
    assert.deepEqual(after, [0])
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('full-range Chrome JPEGs retain gray levels and match limited-range input under overlays', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-levels-'))
  try {
    const width = 320, height = 200, fps = 30
    const levels = [0, 16, 32, 64, 128, 192, 235, 255]
    const rgb = Buffer.alloc(width * height * 3, 255)
    for (let y = 0; y < 80; y++) for (let x = 0; x < width; x++) {
      rgb.fill(levels[Math.floor(x / 40)], (y * width + x) * 3, (y * width + x) * 3 + 3)
    }
    const ppm = join(directory, 'levels.ppm'), jpg = join(directory, 'levels.jpg')
    await writeFile(ppm, Buffer.concat([Buffer.from(`P6\n${width} ${height}\n255\n`), rgb]))
    await runCommand('ffmpeg', ['-v', 'error', '-i', ppm, '-pix_fmt', 'yuvj420p', '-q:v', '1', jpg])
    const rawPath = join(directory, 'capture.mkv')
    const capture = createJpegCapture(rawPath, { width, height, fps, onError: assert.fail })
    await capture.append({ data: await readFile(jpg), timestamp: 1000 })
    await capture.stop(1300)
    const limited = join(directory, 'limited.webm')
    await runCommand('ffmpeg', ['-v', 'error', '-loop', '1', '-i', ppm, '-t', '0.3', '-r', String(fps), '-pix_fmt', 'yuv420p', '-c:v', 'libvpx-vp9', '-lossless', '1', limited])
    const ffmpeg = await probeFfmpeg(), decoded = []
    for (const [index, input] of [rawPath, limited].entries()) {
      const output = join(directory, `output-${index}.mp4`)
      await renderVideo({ rawPath: input, directory, ffmpeg,
        trace: { initialPointer: { x: 70, y: 120 }, moves: [], clicks: [{ at: 0.05, point: { x: 240, y: 140 } }], end: 0.2 },
        config: { video: { width, height, fps }, scale: 1, postRoll: 0.1, output },
      })
      const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt,color_range,chroma_location', '-of', 'json', output])
      const { pix_fmt, color_range, chroma_location } = JSON.parse(stdout).streams[0]
      assert.equal(pix_fmt, 'yuv420p')
      assert.equal(color_range, 'tv')
      assert.equal(chroma_location, 'center', 'name the JPEG chroma siting')
      const pixelsPath = join(directory, `pixels-${index}.rgb`)
      await runCommand('ffmpeg', ['-v', 'error', '-i', output, '-ss', '0.1', '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', pixelsPath])
      const pixels = await readFile(pixelsPath)
      for (const [i, level] of levels.entries()) for (let channel = 0; channel < 3; channel++) {
        const actual = pixels[(20 * width + i * 40 + 20) * 3 + channel]
        assert.ok(Math.abs(actual - level) <= 3, `input ${index}, gray ${level} became ${actual}`)
      }
      let darkest = 255
      for (let y = 115; y < 155; y++) for (let x = 60; x < 100; x++) darkest = Math.min(darkest, pixels[(y * width + x) * 3])
      assert.ok(darkest <= 3, `black cursor became ${darkest}`)
      decoded.push(pixels)
    }
    // Compare cursor and click pixels with the established limited-range path.
    let error = 0, samples = 0
    for (let y = 100; y < height; y++) for (let x = 0; x < width * 3; x++) {
      error += Math.abs(decoded[0][y * width * 3 + x] - decoded[1][y * width * 3 + x]); samples++
    }
    assert.ok(error / samples < 2, `overlay mean RGB error ${error / samples}`)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('a zoom leaves unrelated captions under the cursor and pulse', () => {
  const point = { x: 100, y: 100 }
  const trace = { initialPointer: point, moves: [], clicks: [{ at: 1, point }, { at: 5, point }] }
  const captions = [{ start: 0, end: 2, x: 10, y: 10 }, { start: 4, end: 6, x: 20, y: 20 }]
  const zooms = [{ x: 0, y: 0, fraction: 0.7, start: 0.25, settle: 0.9, leave: 2.25, end: 3 }]
  const { script } = buildRenderFilters({ rawPath: 'capture.mkv', trace, scale: 1, width: 320, height: 180, fps: 30,
    captions, zooms, zoomBatchSize: 16, overlayEofAction: 'pass' })
  assert.match(script, /\[caption1\]overlay=.*\[click1\]overlay=.*\[cursor0\]overlay=.*scale@camera=.*\[fixed0\]overlay=/)
})

test('zoom enlarges the page at the click, holds, then restores it without moving the caption', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-zoom-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const width = 320, height = 180, fps = 30
  const rawPath = join(directory, 'capture.mkv'), image = join(directory, 'caption.png'), output = join(directory, 'zoom.mp4')
  // The stripe starts at x=160. A crop of the rightmost 75% moves it to x=107.
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=320x180,drawbox=160:0:12:180:black:fill', '-frames:v', '12', '-c:v', 'mjpeg', rawPath])
  // A translucent caption reveals a missing or doubled layer at either end of the zoom.
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black@0.5:s=40x20,format=rgba', '-frames:v', '1', image])
  const point = { x: 220, y: 90 }
  const next = { x: 24, y: 14 }
  await renderVideo({ rawPath, directory, ffmpeg: await probeFfmpeg({ autoZoom: true }),
    trace: { initialPointer: point, moves: [{ at: 0.82, duration: 0.08, from: point, to: next }],
      clicks: [{ at: 0.6, point }, { at: 0.95, point: next }], end: 1.2 },
    config: { video: { width, height, fps }, scale: 1, postRoll: 0, output },
    captions: [{ path: image, start: 0.07, end: 0.42, x: 12, y: 10 },
      { path: image, start: 0.58, end: 1.2, x: 12, y: 10 }],
    zooms: [{ x: 0.25, y: 0, fraction: 0.75, start: 0.1, settle: 0.5, leave: 0.7, end: 0.9 }],
  })
  const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-i', output, '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { encoding: 'buffer', maxBuffer: Infinity })
  assert.equal(stdout.length, 36 * width * height)
  const row = (frame, y) => stdout.subarray((frame * height + y) * width, (frame * height + y + 1) * width)
  // Cover most of the distance early, then glide to a stop on both ramps.
  const positions = [[0, 160], [3, 160], [6, 129], [9, 112], [12, 108], [15, 107],
    [18, 107], [21, 107], [24, 155], [27, 160], [31, 160]]
  for (const [frame, stripe] of positions) {
    assert.ok(Math.abs(row(frame, 50).findIndex(value => value < 100) - stripe) <= 1, `stripe on frame ${frame}`)
  }
  for (let frame = 3; frame < 36; frame++) {
    const caption = row(frame, 20)
    if (frame >= 13 && frame < 18) {
      assert.ok(caption[44] > 235, `gap between captions on frame ${frame}`)
      continue
    }
    assert.equal(caption.findIndex(value => value < 180), 12, `caption on frame ${frame}`)
    assert.ok(Math.abs(caption[44] - 128) < 20, `one caption layer on frame ${frame}`)
  }
  // The cursor's white outline returns above the caption on the first wide frame.
  for (const frame of [27, 31]) assert.ok(Math.max(...row(frame, 20).subarray(16, 40)) > 185)
})

test('a pan moves continuously between crops and keeps the caption fixed', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-pan-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const rawPath = join(directory, 'capture.mkv'), image = join(directory, 'label.png'), output = join(directory, 'pan.mp4')
  const width = 320, height = 180, fps = 30
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=320x180,drawbox=160:0:12:180:black:fill',
    '-frames:v', '50', '-c:v', 'mjpeg', rawPath])
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=40x20', '-frames:v', '1', image])
  await renderVideo({ rawPath, directory, ffmpeg: await probeFfmpeg({ autoZoom: true }),
    trace: { initialPointer: { x: 40, y: 120 }, moves: [], clicks: [], end: 1.8 },
    config: { video: { width, height, fps }, scale: 1, postRoll: 0, output },
    captions: [{ path: image, start: 0, end: 1.8, x: 12, y: 10 }],
    zooms: [{ x: 0, y: 0, fraction: 0.625, start: 0, settle: 0.3, leave: 1.3, end: 1.7,
      pans: [{ x: 0.25, y: 0, fraction: 0.75, start: 0.4, settle: 1.2 }] }],
  })
  const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-i', output, '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { encoding: 'buffer', maxBuffer: Infinity })
  const firstDark = (frame, y) => {
    const start = (frame * height + y) * width
    return stdout.subarray(start, start + width).findIndex(value => value < 100)
  }
  for (let i = 12; i <= 36; i++) {
    const u = (i - 12) / 24
    const stripe = 256 + (80 / 0.75 - 256) * u * u * (3 - 2 * u)
    assert.ok(Math.abs(firstDark(i, 50) - stripe) <= 2, `stripe on frame ${i}`)
    assert.equal(firstDark(i, 20), 12)
  }
  assert.equal(firstDark(52, 50), 160)
})

test('the larger cursor stays anchored and gives back its extra size through zooms', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-cursor-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const ffmpeg = await probeFfmpeg({ autoZoom: true })
  for (const scale of [1, 2]) {
    const width = 160 * scale, height = 120 * scale, fps = 30 * scale
    const rawPath = join(directory, scale + '.mkv'), output = join(directory, scale + '.mp4')
    await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', `color=0x111827:s=${width}x${height}:d=2`, '-c:v', 'mjpeg', rawPath])
    const centered = fraction => ({ x: (1 - fraction) / 2, y: (1 - fraction) / 2, fraction })
    await renderVideo({ rawPath, directory, ffmpeg,
      trace: { initialPointer: { x: 80, y: 60 }, moves: [], clicks: [], end: 2 },
      config: { video: { width, height, fps }, scale, postRoll: 0, output, adaptiveCursor: true },
      zooms: [{ ...centered(0.8), start: 0.1, settle: 0.5, leave: 1.5, end: 1.9,
        pans: [{ ...centered(1 / 1.8), start: 0.6, settle: 1.2 }] }],
    })
    const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-i', output, '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { encoding: 'buffer', maxBuffer: Infinity })
    // Measure the white outline on a dark page, including any streak above the tip.
    for (const [time, expected] of [[0, 27], [0.5, 27], [1.3, 34], [1.95, 27]]) {
      const start = Math.round(time * fps) * width * height
      const frame = stdout.subarray(start, start + width * height)
      assert.ok(frame.subarray(0, width * (height / 2 - 3 * scale)).every(pixel => pixel < 64))
      const first = frame.findIndex(pixel => pixel > 128), last = frame.findLastIndex(pixel => pixel > 128)
      const size = (Math.floor(last / width) - Math.floor(first / width) + 1) / scale
      assert.ok(Math.abs(size - expected) < 3, `height ${size} at ${time}s, scale ${scale}`)
      assert.ok(Math.abs(first % width - width / 2) <= 3 * scale && Math.abs(first / width - height / 2) <= 3 * scale)
    }
  }
})

test('idle fades animate a still frame, come back before a repeated press and stay through a spoken point', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-idle-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const width = 160, height = 120, fps = 30
  const rawPath = join(directory, 'capture.mkv'), output = join(directory, 'still.mp4'), path = join(directory, 'voice.wav')
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=white:s=160x120:r=1:d=14', '-c:v', 'mjpeg', rawPath])
  await runCommand('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=10', path])
  const point = { x: 80, y: 60 }
  const trace = { initialPointer: point, moves: [], targets: [], clicks: [], drags: [], end: 14 }
  const config = { video: { width, height, fps }, scale: 1, postRoll: 0, output, hideIdleCursor: true }
  const ffmpeg = await probeFfmpeg({ audio: true, autoZoom: true })
  async function darkness(time) {
    const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-ss', String(time), '-i', output, '-frames:v', '1',
      '-vf', 'crop=24:24:78:58', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
    assert.equal(stdout.length, 24 * 24)
    return 255 - Math.min(...stdout)
  }
  await renderVideo({ rawPath, directory, ffmpeg, trace, config })
  assert.ok(await darkness(1.9) > 230)
  const fading = await darkness(2.13)
  assert.ok(fading > 50 && fading < 200)
  assert.ok(await darkness(3) < 15)
  trace.clicks.push({ point, dwellAt: 3.7, at: 3.95 }, { point, dwellAt: 4.1, at: 4.35 })
  const box = { ...point, width: 20, height: 20 }
  trace.targets = [{ at: 6.6, box, stationary: true }]
  const zooms = [{ start: 3.2, settle: 4.45, leave: 5.35, end: 6.35, x: 0.1, y: 0.1, fraction: 0.8 }]
  await renderVideo({ rawPath, directory, ffmpeg, trace, config, zooms, narration: { path, spoken: [{ start: 6.5, end: 10 }] } })
  assert.ok(await darkness(2.8) < 15)
  assert.ok(await darkness(3.2) > 230, 'show the pointer as the close-up begins')
  assert.ok(await darkness(6.4) > 230, 'skip a gap too short to hide and return')
  assert.ok(await darkness(9.8) > 230, 'keep a word cue visible')
  assert.ok(await darkness(11) > 230, 'count idle time from the end of the explanation')
  assert.ok(await darkness(13) < 15)

  trace.targets = [0, 4, 8.5].map(at => ({ at, box, stationary: true }))
  trace.clicks = [{ point, dwellAt: 0, at: 1 }, { point, dwellAt: 8.5, at: 11.8 }]
  const spoken = [{ start: 1.1, end: 3.5 }, { start: 3.8, end: 4.35 }, { start: 4.75, end: 8 }]
  const duringDwell = { start: 0.25, settle: 1.5, leave: 2, end: 3, x: 0.1, y: 0.1, fraction: 0.8 }
  await renderVideo({ rawPath, directory, ffmpeg, trace, config, zooms: [duringDwell], narration: { path, spoken } })
  assert.ok(await darkness(3.4) < 15, 'a zoomed click does not keep the pointer up for the next line')
  assert.ok(await darkness(7.8) > 230, 'keep a hover through a line that starts after the UI settles')
  assert.ok(await darkness(11.3) > 230, 'stay visible while dwelling before a press')

  // The target is known before scrolling it into view. Only the move should wake the pointer.
  trace.targets = [{ at: 3.5, box }]
  trace.moves = [{ at: 4.5, duration: 0.5, from: point, to: { x: 90, y: 60 } },
    { at: 9, duration: 0.5, from: { x: 90, y: 60 }, to: point, drag: true }]
  trace.clicks = []
  trace.drags = [{ dwellAt: 5, at: 8.9, releasedAt: 9.6 }]
  await renderVideo({ rawPath, directory, ffmpeg, trace, config, narration: { path, spoken: [{ start: 9.7, end: 12 }] } })
  assert.ok(await darkness(4) < 15)
  assert.ok(await darkness(4.5) > 230)
  assert.ok(await darkness(8) > 230, 'stay visible while waiting to drag')
  assert.ok(await darkness(13) < 15, 'a separate line after a drop does not keep the pointer visible')
})
