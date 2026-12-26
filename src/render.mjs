import { open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

import { runFiles } from './config.mjs'
import { CURSOR_HOTSPOT, cursorFades, pointerPresses, WIDE_HOTSPOT } from './cursor.mjs'
import { easeExpression } from './easing.mjs'
import { STEREO, sum, verifyVideo, runCommand, runEncoder, x264Args } from './ffmpeg.mjs'
import { outputFrame } from './page-changes.mjs'
import { cursorZoomFilter, overlapsZoom, zoomFilter, zoomFrames } from './zoom.mjs'
import { TraceframeError } from './errors.mjs'

const ASSETS = join(import.meta.dirname, 'assets')
const CLICK = { duration: 0.24, scaleStart: 0.7, scaleEnd: 1.25 }
// Vary the sound independently of the letters, with the same mix on every render.
const TYPING_ORDER = [1, 4, 2, 5, 3, 6, 5, 3, 1, 2, 6, 4, 3, 2, 5, 1, 3, 6, 2, 4, 1, 5]
// Under the narration, audio is turned down while a line is spoken, just enough to sit 18 dB below the voice there,
// fading over 0.2 seconds on either side. Audio already that quiet is left as it is, and nothing is turned up. Lines
// less than a second apart share one dip, so the audio does not swell between them.
const DUCK = { below: 18, fade: 0.2, join: 1 }
// Chromium's JPEGs use the BT.601 matrix, with BT.709 primaries and transfer like the video. Overlay images are RGB,
// and take the video's matrix and range as they become 4:2:0.
const BT709 = 'colorspace=ispace=bt470bg:iprimaries=bt709:itrc=bt709:all=bt709:format=yuv420p'
const OVERLAY_COLORS = 'out_color_matrix=bt709:out_range=tv'

// `audio` is the caller's { path, offset }, and `narration` the spoken track from the first frame: { path, spoken: [{ start, end }] }.
export async function renderVideo({ rawPath, trace, directory, config, ffmpeg, signal, audio, narration, captions = [], zooms, hiddenFlashes }) {
  const { fps } = config.video
  const { filter: filterPath, audioFilter: audioFilterPath, clicks: clickPath } = runFiles(directory)
  const soundEnd = config.clickVolume ? await writeClicks(clickPath, trace) : 0
  const clickVolume = soundEnd ? config.clickVolume : 0
  const outputDuration = Math.max(1 / fps, trace.end + config.postRoll, soundEnd, ...trace.clicks.map((click) => click.at + CLICK.duration))
  if (audio && audio.offset >= outputDuration) {
    throw new TraceframeError(`Audio offset ${audio.offset} seconds starts at or after the video's end (${number(outputDuration)} seconds). Reduce its offset.`, { code: 'AUDIO_OUTSIDE_VIDEO' })
  }
  const duck = audio && narration ? await duckUnderVoice(audio, narration, signal) : []
  const fades = config.hideIdleCursor ? cursorFades(trace, narration?.spoken ?? [], outputDuration, zooms) : []
  const { captureGraph, script, audioScript, inputNames } = buildRenderFilters({ rawPath, trace, scale: config.scale, fps, audio, narration, duck, captions, zooms, hiddenFlashes,
    adaptiveCursor: config.adaptiveCursor, fades, clickVolume, overlayEofAction: ffmpeg.overlayEofAction })
  const hasAudio = Boolean(audioScript)
  await writeFile(filterPath, script)
  if (hasAudio) await writeFile(audioFilterPath, audioScript)
  const outputTemp = join(dirname(config.output), `.traceframe-${randomUUID()}.tmp.mp4`)
  // FFmpeg 5–7 can mistake %20d in a directory name for an image sequence.
  const still = ['-f', 'png_pipe', '-loop', '1', '-framerate', String(fps)]
  const inputs = {
    capture: captureGraph ? ['-f', 'lavfi', '-i', captureGraph] : ['-i', rawPath],
    cursor: [...still, '-i', join(ASSETS, `cursor-${config.adaptiveCursor ? 'wide-' : ''}${config.scale}x.png`)],
    pulse: [...still, '-t', String(CLICK.duration + 1 / fps), '-i', join(ASSETS, `click-pulse-${config.scale}x.png`)],
    audio: ['-i', audio?.path],
    narration: ['-i', narration?.path],
    clicks: ['-f', 's16le', '-ar', '48000', '-ac', '1', '-i', clickPath],
    ...Object.fromEntries(captions.map((caption, index) => [`caption${index}`, [...still, '-t', String(number(caption.end - caption.start + 1 / fps)), '-i', caption.path]])),
  }
  const args = [
    '-y', '-hide_banner', '-loglevel', 'error',
    ...inputNames.flatMap(name => inputs[name]),
    ffmpeg.filterComplexFileOption, filterPath,
    // FFmpeg 9 can stall when looping overlays and audio share a filter graph.
    ...(hasAudio ? [ffmpeg.filterComplexFileOption, audioFilterPath] : []),
    '-map', '[final]',
  ]
  if (hasAudio) args.push('-map', '[finalAudio]', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2')
  if (captureGraph && ffmpeg.major === 5) {
    // FFmpeg 5's lavfi input loses the source's chroma sample location.
    const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=chroma_location', '-of', 'csv=p=0', rawPath], { signal })
    const location = stdout.trim()
    if (location && location !== 'unspecified' && location !== 'unknown') args.push('-chroma_sample_location', location)
  }
  args.push(
    '-t', String(number(outputDuration)),
    '-r', String(fps),
    ...x264Args(config),
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-g', String(fps * 2),
    '-movflags', '+faststart', outputTemp,
  )
  try {
    await runEncoder(args, {
      signal, duration: outputDuration,
      onProgress: config.onProgress && (seconds => config.onProgress({ phase: 'export', seconds, duration: outputDuration })),
    })
    const duration = await verifyVideo(outputTemp, config.video, hasAudio, signal)
    if (!(Math.abs(duration - outputDuration) <= 1.5 / fps)) {
      throw new TraceframeError(`The rendered video is ${duration.toFixed(2)} seconds long, but the recording is ${outputDuration.toFixed(2)} seconds.`, { code: 'OUTPUT_MISMATCH' })
    }
    signal?.throwIfAborted()
    await rename(outputTemp, config.output)
    return { duration, hasAudio }
  } catch (error) {
    await rm(outputTemp, { force: true })
    throw error
  }
}

// Event times are seconds from the first frame of the raw video. Captions ({ path, start, end, x, y }) are images
// placed in video pixels, fixed in the frame through camera moves. Under the narration, `duck` turns
// the audio down by `cut` dB from `start` to `end`: [{ start, end, cut }].
export function buildRenderFilters({ rawPath, trace, scale, fps, audio, narration, duck = [], captions = [], zooms = [], hiddenFlashes = [],
  adaptiveCursor, fades = [], clickVolume, overlayEofAction }) {
  const { clicks, moves } = trace
  // The input arguments and the stream references in the graph must use the same order.
  const inputNames = ['capture', 'cursor']
  if (clicks.length) inputNames.push('pulse')
  if (audio) inputNames.push('audio')
  if (narration) inputNames.push('narration')
  if (clickVolume) inputNames.push('clicks')
  captions.forEach((_, index) => inputNames.push(`caption${index}`))
  const input = Object.fromEntries(inputNames.map((name, index) => [name, index]))
  const animatedOverlays = clicks.length > 0 || moves.length > 0 || captions.length > 0 || zooms.length > 0 || fades.length > 0
  // Skip every source picture on a blank output frame, so fps repeats the last
  // picture the viewer actually saw. The capture's timestamps are in microseconds.
  const skip = hiddenFlashes.map(({ start, end }) =>
    `between(round(pts*${fps}/1000000),${outputFrame(start, fps)},${outputFrame(end, fps) - 1})`)
  const select = skip.length ? `select='not(${sum(skip)})',` : ''
  // Normalize Chrome's full-range JPEGs and convert their colours to the video's BT.709 once per captured picture,
  // before frames are duplicated to the output rate. Padding covers sub-frame takes and final rounding.
  const normalize = `${select}scale=out_range=tv,format=yuv420p,${BT709}`
  const pad = 'tpad=stop_mode=clone:stop_duration=1'
  // Let the compositor pull one frame per tick. Expanding a long static hold inside its graph can queue
  // gigabytes of writable copies downstream. A stationary cursor can still be drawn before duplication.
  // FFmpeg 7 clears the frame rate in setpts. Pad first so a one-frame take survives resampling.
  const captureGraph = animatedOverlays
    ? `movie=filename=${quoteFilterValue(quoteFilterValue('file:' + resolve(rawPath)))},${normalize},${pad},setpts=PTS-STARTPTS,fps=${fps}`
    : undefined
  // Pass mode avoids waiting on looping image inputs; FFmpeg 7 needs repeat for padding.
  // Overlays blend in the 4:2:0 format the video is encoded in. Converting every frame to 4:4:4 for them and back
  // took longer than encoding it. In 4:2:0 they start on even pixels, so each position is rounded to the nearest one.
  const overlay = `eof_action=${overlayEofAction}:format=yuv420`
  const page = index => index < captions.length ? `page${index}` : 'video0'
  const pageFilter = animatedOverlays ? 'null' : `${normalize},setpts=PTS-STARTPTS`
  const filters = [`[${input.capture}:v]${pageFilter}[${page(0)}]`]
  // A single caption can span both zoomed and wide clicks. During a zoom
  // draw it after the camera so it stays fixed. On wide frames keep the
  // cursor and pulses above it. The two overlays never draw on the same frame.
  const fixed = []
  captions.forEach((caption, index) => {
    const start = number(caption.start)
    // A new command can replace the previous one on this very frame.
    const end = number(caption.end)
    const show = caption.command ? `gte(t,${start})*lt(t,${end})` : `between(t,${start},${end})`
    const position = `overlay=x=${evenPixel(caption.x)}:y=${evenPixel(caption.y)}:${overlay}`
    const shots = zooms.filter(zoom => overlapsZoom(zoom, caption))
    const active = shots.length ? zoomFrames(shots, fps) : ''
    const split = active ? `,split=2[fixed${index}]` : ''
    const wide = active ? `${show}*not(${active})` : show
    filters.push(
      `[${input[`caption${index}`]}:v]scale=${OVERLAY_COLORS},format=yuva420p,setpts=PTS-STARTPTS+${start}/TB${split}[caption${index}]`,
      `[${page(index)}][caption${index}]${position}:enable='${wide}'[${page(index + 1)}]`,
    )
    if (active) fixed.push(`[fixed${index}]${position}:enable='${show}*${active}'`)
  })
  if (clicks.length) filters.push(`[${input.pulse}:v]format=rgba,split=${clicks.length}${clicks.map((_, index) => `[pulse${index}]`).join('')}`)
  clicks.forEach((click, index) => filters.push(...clickFilter(click, index, scale, overlay)))

  const cursorLabels = moves.map((_, index) => `[cursor${index}]`).join('')
  // Apply the camera correction and fades to the small arrow once, before splitting it into movement segments.
  const cursor = [`scale=${OVERLAY_COLORS}`, 'format=yuva420p']
  if (adaptiveCursor && zooms.length) cursor.push(cursorZoomFilter(zooms, fps, scale))
  cursor.push(...fades)
  filters.push(`[${input.cursor}:v]${cursor.join(',')},split=${moves.length + 1}${cursorLabels}[cursor${moves.length}]`)
  const tip = adaptiveCursor ? WIDE_HOTSPOT : CURSOR_HOTSPOT
  const coordinate = (value, hotspot) => number(value * scale - hotspot * scale)
  const initialEnable = moves.length ? `:enable='lt(t,${number(moves[0].at)})'` : ''
  filters.push(`[video${clicks.length}][cursor0]overlay=x=${evenPixel(coordinate(trace.initialPointer.x, tip.x))}:y=${evenPixel(coordinate(trace.initialPointer.y, tip.y))}:${overlay}${initialEnable}[cursorVideo0]`)
  moves.forEach((move, index) => {
    const start = number(move.at)
    const end = index + 1 < moves.length ? number(moves[index + 1].at) : undefined
    // Each window excludes its end, so the frame where one move hands over to the next does not draw the cursor twice.
    const enable = end === undefined ? `gte(t,${start})` : `gte(t,${start})*lt(t,${end})`
    const eased = easeExpression(`clip((t-${start})/${number(move.duration)},0,${number(move.progress ?? 1)})`, move.drag)
    const x = `${coordinate(move.from.x, tip.x)}+${number((move.to.x - move.from.x) * scale)}*${eased}`
    const y = `${coordinate(move.from.y, tip.y)}+${number((move.to.y - move.from.y) * scale)}*${eased}`
    filters.push(`[cursorVideo${index}][cursor${index + 1}]overlay=x='${evenExpression(x)}':y='${evenExpression(y)}':${overlay}:enable='${enable}'[cursorVideo${index + 1}]`)
  })
  const finish = animatedOverlays ? 'null' : `${pad},fps=${fps}`
  const camera = i => i < fixed.length ? `camera${i}` : 'final'
  filters.push(`[cursorVideo${moves.length}]${zooms.length ? zoomFilter(zooms, fps) : finish}[${camera(0)}]`)
  fixed.forEach((filter, i) => filters.push(`[${camera(i)}]${filter}[${camera(i + 1)}]`))
  const audioScript = audio || narration || clickVolume ? audioFilters(input, audio, narration, duck, clickVolume).join(';') : undefined
  return { captureGraph, script: filters.join(';'), audioScript, inputNames }
}

// The filter graph and the movie filter each consume one level of FFmpeg quoting.
function quoteFilterValue(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

// Write short sounds on a sparse mono track. Both command samples include
// 18 ms of travel before contact and the natural return of the key.
async function writeClicks(path, trace) {
  const sounds = pointerPresses(trace).flatMap(({ at, releasedAt }) => [
    { at, name: 'click' }, { at: releasedAt, name: 'release' },
  ])
  for (const { at, keyboard, keys } of trace.badges ?? []) {
    if (keyboard) sounds.push({ at: at - 0.018, name: keys.length > 1 ? 'shortcut' : 'key' })
  }
  // The softer typing samples have 12 ms of travel before contact.
  trace.typing?.forEach((at, i) => {
    sounds.push({ at: at - 0.012, name: `type-${TYPING_ORDER[i % TYPING_ORDER.length]}` })
  })
  if (!sounds.length) return 0
  const clips = {}
  const track = await open(path, 'w+')
  let end = 0
  try {
    for (const { at, name } of sounds.sort((a, b) => a.at - b.at)) {
      const clip = clips[name] ??= await readFile(join(ASSETS, name + '.pcm'))
      const start = Math.max(0, Math.round(at * 48000)) * 2
      // Keep overlapping sounds, including the previous key's return during fast typing.
      let data = clip
      if (start < end) {
        data = Buffer.alloc(clip.length)
        await track.read(data, 0, data.length, start)
        for (let i = 0; i < data.length; i += 2) {
          const mixed = data.readInt16LE(i) + clip.readInt16LE(i)
          data.writeInt16LE(Math.max(-32768, Math.min(32767, mixed)), i)
        }
      }
      await track.write(data, 0, data.length, start)
      end = Math.max(end, start + data.length)
    }
    return end / 2 / 48000
  } finally {
    await track.close()
  }
}

// Place the external audio, narration and taps on the recording clock and mix them as [finalAudio].
function audioFilters(input, audio, narration, duck, clickVolume) {
  // Each dip is 1 within it and 0 outside it, with a linear fade between, times the share of the audio it takes away.
  // Dips are further apart than two fades, so at most one is fading at a time.
  const dips = duck.filter(({ cut }) => cut > 0)
    .map(({ start, end, cut }) => `${number(1 - 10 ** (-cut / 20))}*clip(min(t-${number(start)},${number(end)}-t)/${DUCK.fade}+1,0,1)`)
  // The level is set once per frame, so short frames keep its fades smooth.
  const level = dips.length ? `,asetnsamples=240,volume='1-(${sum(dips)})':eval=frame` : ''
  // Match sample rates and channel layouts before mixing. For a single
  // source the encoder already does the stereo conversion.
  const stereo = [audio, narration, clickVolume].filter(Boolean).length > 1 ? `,${STEREO}` : ''
  const tracks = []
  if (audio) tracks.push(`[${input.audio}:a:0]${place(audio.offset)}${stereo}${level},apad`)
  if (narration) tracks.push(`[${input.narration}:a:0]${place(0)}${stereo},apad`)
  if (clickVolume) tracks.push(`[${input.clicks}:a:0]volume=${clickVolume}${stereo},apad`)
  if (tracks.length === 1) return [tracks[0] + '[finalAudio]']
  // Keep each track's level. A loud click can coincide with a peak in speech or external audio.
  // Trim the limiter's 5 ms lookahead as for narration.
  const limit = clickVolume ? ',alimiter=limit=0.97:attack=5:release=50:level=0,atrim=start_sample=239,asetpts=PTS-STARTPTS' : ''
  const names = tracks.map((_, i) => `[track${i}]`)
  return [...tracks.map((track, i) => track + names[i]), `${names.join('')}amix=inputs=${tracks.length}:normalize=0${limit}[finalAudio]`]
}

// An audio stream placed in the video `offset` seconds in, or with its first -offset seconds cut. Its first sample may
// start after the container's video, so the stream is reset before trimming. Real gaps are kept for the sample-count
// filters after it, tolerating normal recorder timestamp jitter.
function place(offset) {
  return `asetpts=PTS-STARTPTS,aresample=async=1:min_hard_comp=0.02,atrim=start=${number(Math.max(0, -offset))},asetpts=PTS-STARTPTS,adelay=${number(Math.max(0, offset) * 1000)}:all=1`
}

// One dip for each stretch of speech, with the cut in dB that keeps the audio DUCK.below under the voice there, measured
// as each sounds in the mix.
export async function duckUnderVoice(audio, narration, signal) {
  const dips = []
  for (const { start, end } of narration.spoken) {
    const last = dips.at(-1)
    if (last && start - last.end < DUCK.join) last.end = end
    else dips.push({ start, end })
  }
  // One block past the last line, which covers its last block even when the line is shorter than a block. One at a
  // time, so a failed or cancelled measurement leaves no other still reading.
  const until = dips.at(-1).end + 0.4
  const sound = await measureLoudness(audio.path, audio.offset, until, signal)
  const voice = await measureLoudness(narration.path, 0, until, signal)
  return dips.map(({ start, end }) => {
    const voiceLevel = loudness(voice, start, end)
    const cut = voiceLevel === -Infinity ? 0 : Math.max(0, loudness(sound, start, end) - (voiceLevel - DUCK.below))
    return { start, end, cut }
  })
}

// The loudness in LUFS of the first audio stream, placed as in the mix and padded with silence to `until` seconds, as
// FFmpeg measures it for each 400 ms, every 100 ms: entry k ends (k + 1) / 10 seconds into the video.
async function measureLoudness(path, offset, until, signal) {
  const chain = `${place(offset)},apad,atrim=end=${number(until)},${STEREO},ebur128=metadata=1,ametadata=mode=print:key=lavfi.r128.M:file=-`
  // The output grows by about 0.6 kB per second, past the 1 MiB default after half an hour.
  const { stdout } = await runCommand('ffmpeg', ['-v', 'error', '-i', path, '-map', '0:a:0', '-af', chain, '-f', 'null', '-'], { signal, maxBuffer: Infinity })
  return [...stdout.matchAll(/lavfi\.r128\.M=(\S+)/g)].map(([, value]) => Number(value))
}

// The gated loudness (ITU-R BS.1770, as in FFmpeg's integrated loudness) of the 400 ms blocks that cover `start` to
// `end` seconds, or -Infinity when they are silent.
function loudness(blocks, start, end) {
  // Block k spans (k - 3) / 10 to (k + 1) / 10 seconds. These run from the block starting at or before `start` through
  // the one ending at or after `end`, or are just the first when it already reaches `end`. The 1e-6 keeps a time on
  // the grid that addition left a hair off, such as 0.1 + 0.2, from taking one more block.
  const first = Math.floor(start * 10 + 1e-6) + 3
  const last = Math.max(first, Math.ceil(end * 10 - 1e-6) - 1)
  // Silence reads far below -70, under the absolute gate.
  const levels = blocks.slice(first, last + 1).filter((level) => level > -70)
  if (!levels.length) return -Infinity
  const mean = (list) => 10 * Math.log10(list.reduce((sum, level) => sum + 10 ** (level / 10), 0) / list.length)
  const gate = mean(levels) - 10
  return mean(levels.filter((level) => level > gate))
}

function clickFilter(click, index, scale, overlay) {
  const start = number(click.at)
  const end = number(start + CLICK.duration)
  const growth = `(${CLICK.scaleStart}+${CLICK.scaleEnd - CLICK.scaleStart}*clip((t-${start})/${CLICK.duration},0,1))`
  // FFmpeg 9.1's fade requires fixed-size input. Fade the pulse before animating its size.
  return [
    `[pulse${index}]setpts=PTS-STARTPTS+${start}/TB,fade=t=out:st=${start}:d=${CLICK.duration}:alpha=1,scale=w='iw*${growth}':h='ih*${growth}':eval=frame:${OVERLAY_COLORS},format=yuva420p[click${index}]`,
    `[video${index}][click${index}]overlay=x='${evenExpression(`${number(click.point.x * scale)}-w/2`)}':y='${evenExpression(`${number(click.point.y * scale)}-h/2`)}':${overlay}:enable='between(t,${start},${end})'[video${index + 1}]`,
  ]
}

function number(value) {
  return Number(value.toFixed(6))
}

// The nearest even pixel, where a 4:2:0 overlay can start. FFmpeg would truncate an odd or fractional position down.
function evenPixel(value) {
  return 2 * Math.round(value / 2)
}

function evenExpression(expression) {
  return `2*round((${expression})/2)`
}
