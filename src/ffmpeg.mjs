import { execFile, spawn } from 'node:child_process'
import { addAbortListener } from 'node:events'
import { createInterface } from 'node:readline'
import { stat } from 'node:fs/promises'
import { promisify } from 'node:util'

import { DEFAULTS } from './config.mjs'
import { TraceframeError } from './errors.mjs'

const execFileAsync = promisify(execFile)
// Sound as Traceframe mixes and joins it.
export const STEREO = 'aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo'

export async function probeFfmpeg({ audio = false, autoZoom = false, signal } = {}) {
  const version = await runCommand('ffmpeg', ['-version'], { signal })
  const major = parseFfmpegMajor(version.stdout)
  if (!(major >= 5)) {
    throw new TraceframeError(`FFmpeg 5 or newer is required. Found: ${version.stdout.split('\n')[0].trim()}`, { code: 'FFMPEG_UNSUPPORTED' })
  }
  const codecs = await runCommand('ffmpeg', ['-hide_banner', '-encoders'], { signal })
  if (!codecs.stdout.includes('libx264')) {
    throw new TraceframeError('System FFmpeg does not provide the libx264 encoder.', { code: 'FFMPEG_UNSUPPORTED' })
  }
  if (audio && !/^\s*A\S*\s+aac\s/m.test(codecs.stdout)) {
    throw new TraceframeError('System FFmpeg does not provide the AAC encoder required for audio.', { code: 'FFMPEG_UNSUPPORTED' })
  }
  // Await every child, including on cancellation, before the caller starts another scene.
  const checks = await Promise.allSettled([
    runCommand('ffmpeg', ['-hide_banner', '-devices'], { signal }),
    runCommand('ffmpeg', ['-hide_banner', '-filters'], { signal }),
    runCommand('ffprobe', ['-version'], { signal }),
  ])
  const [devices, filters] = checks.map(check => {
    if (check.status === 'rejected') throw check.reason
    return check.value
  })
  if (!/^\s*D\s+lavfi\s/m.test(devices.stdout) || !/^\s*\S+\s+movie\s/m.test(filters.stdout)) {
    throw new TraceframeError('System FFmpeg needs the lavfi input device and the movie filter to render animated overlays.', { code: 'FFMPEG_UNSUPPORTED' })
  }
  const perspective = /^\s*\S+\s+perspective\s/m.test(filters.stdout)
  if (autoZoom && !perspective) {
    throw new TraceframeError('Automatic zoom needs the FFmpeg perspective filter.', { code: 'FFMPEG_UNSUPPORTED' })
  }
  return {
    major,
    perspective,
    filterComplexFileOption: filterComplexFileOption(major),
    // FFmpeg 7's pass mode cuts off padded main-video frames at the original EOF.
    overlayEofAction: major === 7 ? 'repeat' : 'pass',
  }
}

export async function probeAudio(path, signal) {
  try {
    if (!(await stat(path)).isFile()) throw new Error('The input is not a regular file.')
    const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=index', '-of', 'json', path], { signal })
    const { streams } = JSON.parse(stdout)
    if (!streams.length) throw new Error('The file has no audio stream.')
  } catch (cause) {
    signal?.throwIfAborted()
    throw new TraceframeError(`Could not read audio from ${path}: ${cause.message}`, { code: 'AUDIO_INVALID', cause })
  }
}

export function x264Args({ crf = DEFAULTS.crf, encoderPreset = DEFAULTS.encoderPreset, encoderThreads = DEFAULTS.encoderThreads }) {
  return ['-c:v', 'libx264', '-preset', encoderPreset, '-crf', String(crf), '-threads:v', String(encoderThreads)]
}

export async function probeVideo(path, signal) {
  const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,width,height,avg_frame_rate,duration,chroma_location', '-of', 'json', path], { signal })
  const { streams } = JSON.parse(stdout)
  const video = streams.find(stream => stream.codec_type === 'video')
  if (!video) throw new TraceframeError('The rendered file has no video stream.', { code: 'OUTPUT_MISMATCH' })
  const [frames, seconds] = video.avg_frame_rate.split('/').map(Number)
  return { width: video.width, height: video.height, fps: frames / seconds, duration: Number(video.duration),
    chromaLocation: video.chroma_location, audio: streams.some(stream => stream.codec_type === 'audio') }
}

export function checkVideo(media, { width = media.width, height = media.height, fps = media.fps, duration }, needsAudio) {
  if (media.width !== width || media.height !== height || media.fps !== fps) {
    throw new TraceframeError(`The rendered video is ${media.width}×${media.height} at ${media.fps} FPS. Expected ${width}×${height} at ${fps} FPS.`, { code: 'OUTPUT_MISMATCH' })
  }
  if (needsAudio && !media.audio) {
    throw new TraceframeError('The rendered file is missing the requested audio stream.', { code: 'OUTPUT_MISMATCH' })
  }
  if (duration !== undefined && Math.round(media.duration * fps) !== Math.round(duration * fps)) {
    throw new TraceframeError(`The video duration differs from its saved summary. Measured ${media.duration} s, expected ${duration} s at ${fps} FPS.`, { code: 'OUTPUT_MISMATCH' })
  }
}

export async function verifyVideo(path, expected, needsAudio, signal) {
  const media = await probeVideo(path, signal)
  checkVideo(media, expected, needsAudio)
  return media.duration
}

// FFmpeg writes encoded presentation time to stdout while diagnostics stay on stderr.
export async function runEncoder(args, { signal, cwd, duration, onProgress }) {
  if (!onProgress) return runCommand('ffmpeg', args, { signal, cwd })
  signal?.throwIfAborted()
  onProgress(0)
  let last = 0
  await runCommand('ffmpeg', ['-stats_period', '2', '-progress', 'pipe:1', ...args], {
    signal, cwd,
    onLine(line) {
      if (line.startsWith('out_time_us=')) {
        const seconds = Number(line.slice('out_time_us='.length)) / 1e6
        if (Number.isFinite(seconds) && seconds > last) {
          last = Math.min(seconds, duration)
          onProgress(last)
        }
      }
    },
  })
  signal?.throwIfAborted()
  if (last < duration) onProgress(duration)
}

// Encodes may run for hours. Read progress as it is emitted and retain only the
// diagnostic tail. Other commands use execFile because their output is the result.
function streamCommand(command, args, options) {
  const child = spawn(command, args, options)
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2000) })
  const result = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(stderr.trim() || `Process exited with ${signal ?? code}.`))
    })
  })
  return { child, result }
}

export async function runCommand(command, args, { onLine, ...options } = {}) {
  const callbackError = onLine && new AbortController()
  if (callbackError) options.signal = options.signal ? AbortSignal.any([options.signal, callbackError.signal]) : callbackError.signal
  const windowsSignal = process.platform === 'win32' ? options.signal : undefined
  windowsSignal?.throwIfAborted()
  const childOptions = windowsSignal ? { ...options, signal: undefined } : options
  const run = onLine ? streamCommand(command, args, childOptions) : execFileAsync(command, args, childOptions)
  // `input` goes to the command's standard input. A command that exits early reports its own error.
  if (options.input) run.child.stdin.on('error', () => {}).end(options.input)
  const lines = onLine && createInterface({ input: run.child.stdout })
  lines?.on('line', line => {
    if (options.signal.aborted) return
    try { onLine(line) } catch (error) { callbackError.abort(error) }
  })
  const closed = new Promise((resolve) => run.child.once('close', resolve))
  let termination
  const abort = windowsSignal && addAbortListener(windowsSignal, () => {
    // Chocolatey shims launch the real encoder as a child. Stop both before
    // removing files, which Windows keeps locked while the encoder is alive.
    if (run.child.pid && run.child.exitCode === null && run.child.signalCode === null) {
      termination = execFileAsync('taskkill', ['/pid', String(run.child.pid), '/t', '/f'])
        .catch(() => run.child.kill())
    }
  })
  try {
    const result = await (onLine ? run.result : run)
    callbackError?.signal.throwIfAborted()
    return result
  } catch (error) {
    // An abort rejects at once, but the process may take a moment to exit. Wait so cleanup does not race it.
    if (options.signal?.aborted) await closed
    callbackError?.signal.throwIfAborted()
    if (error.code === 'ENOENT') {
      throw new TraceframeError(`${command} was not found. Install FFmpeg 5 or newer with libx264, and make sure ffmpeg and ffprobe are on your PATH.`, { code: 'FFMPEG_MISSING' })
    }
    // With `encoding: 'buffer'`, stderr is a buffer, and stdout is the command's output rather than a message.
    const rawDetail = String(error.stderr ?? '').trim() || (typeof error.stdout === 'string' && error.stdout.trim()) || error.message
    const detail = rawDetail.length > 2_000 ? `${rawDetail.slice(0, 1_900)}\n… output truncated` : rawDetail
    throw new TraceframeError(`${command} failed: ${detail}`, { code: 'COMMAND_FAILED', cause: error })
  } finally {
    lines?.close()
    abort?.[Symbol.dispose]()
    await termination
  }
}

export function parseFfmpegMajor(output) {
  const release = output.match(/ffmpeg version [nN]?(\d+)\./)
  if (release) return Number(release[1])
  // Snapshot builds print no release number. libavutil 57 shipped with FFmpeg 5, 58 with 6, 59 with 7, and so on.
  const libavutil = output.match(/libavutil\s+(\d+)\./)
  return libavutil ? Number(libavutil[1]) - 52 : undefined
}

export function filterComplexFileOption(major) {
  return major >= 7 ? '-/filter_complex' : '-filter_complex_script'
}

// FFmpeg limits expression depth to 100. A flat chain of additions can exceed
// that on recordings with many shots, loading flashes or audio dips.
export function sum(terms) {
  if (terms.length === 1) return terms[0]
  const mid = Math.floor(terms.length / 2)
  return `(${sum(terms.slice(0, mid))}+${sum(terms.slice(mid))})`
}
