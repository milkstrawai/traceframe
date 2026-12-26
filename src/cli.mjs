#!/usr/bin/env node

import { createRequire } from 'node:module'
import { parseArgs } from 'node:util'

import { DEFAULTS, PRESETS } from './config.mjs'
import { LIMITS } from './flow.mjs'
import { formatFailure } from './diagnostics.mjs'
import { reviewTake } from './review.mjs'
import { recordScenes } from './scenes.mjs'
import { recordCommand } from './record.mjs'
import { PHONON_VERSION, prepareVoice } from './voice.mjs'

const { version: VERSION } = createRequire(import.meta.url)('../package.json')
const SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }
// Each flag and the record() option it sets. Flags without help are shown in the usage line.
// A new flag also needs its check in config.mjs and an entry in docs/cli-and-api.md.
const OPTIONS = {
  url: { key: 'url' },
  flow: { key: 'flow' },
  out: { key: 'output', value: '<path>', help: `Output MP4 (default: ${DEFAULTS.output})` },
  'app-build': { key: 'appBuild', value: '<label>', help: 'Identify the recorded application build in the summary' },
  preset: { key: 'preset', value: '<name>', help: Object.keys(PRESETS).map(describePreset) },
  browser: { key: 'browser', value: '<path>', help: 'Chromium executable (or set CHROME_PATH)' },
  gpu: { key: 'gpu', value: '<auto|off>', help: 'Verified GPU with software fallback (default), or software only' },
  'storage-state': { key: 'storageState', value: '<path>', help: 'Playwright storage state JSON' },
  'viewport-width': { key: 'viewportWidth', type: Number, value: '<pixels>', help: 'CSS viewport width' },
  'viewport-height': { key: 'viewportHeight', type: Number, value: '<pixels>', help: 'CSS viewport height' },
  scale: { key: 'scale', type: Number, value: '<1|2>', help: 'Device scale factor; the video is the viewport times this' },
  fps: { key: 'fps', type: Number, value: '<30|60>', help: 'Encoded frame rate' },
  progress: { key: 'progress', type: Boolean, help: 'Report recording and export progress on stderr' },
  crf: { key: 'crf', type: Number, value: '<0–51>', help: `x264 export quality (default: ${DEFAULTS.crf}; lower is higher quality)` },
  'encoder-preset': { key: 'encoderPreset', value: '<name>', help: `x264 encoding speed (default: ${DEFAULTS.encoderPreset})` },
  'encoder-threads': { key: 'encoderThreads', type: Number, value: '<count>', help: 'x264 encoder threads (0 selects automatically)' },
  'capture-quality': { key: 'captureQuality', type: Number, value: '<1–100>', help: `JPEG frame quality (default: ${DEFAULTS.captureQuality}); higher keeps more detail` },
  'auto-zoom': { key: 'autoZoom', type: Boolean, help: 'Zoom in on clicks when the action fits in view' },
  'keep-loading-flashes': { key: 'keepLoadingFlashes', type: Boolean, help: 'Keep brief white or black screens during navigation' },
  'adaptive-cursor': { key: 'adaptiveCursor', type: Boolean, help: 'Enlarge the pointer in wide shots and ease back during zooms' },
  'hide-idle-cursor': { key: 'hideIdleCursor', type: Boolean, help: 'Fade the pointer out during long pauses' },
  'click-sound': { key: 'clickSound', type: Boolean, help: 'Add sounds to click(), drag(), press() and type()' },
  'click-volume': { key: 'clickVolume', type: Number, value: '<0–2>', help: 'Volume multiplier for --click-sound (default: 1)' },
  'capture-diagnostics': { key: 'captureDiagnostics', type: Boolean, help: 'Include frame delivery cadence and gaps in the JSON summary' },
  'post-roll': { key: 'postRoll', type: Number, value: '<seconds>', help: `Tail after the flow (default: ${DEFAULTS.postRoll})` },
  'ready-timeout': { key: 'readyTimeout', type: Number, value: '<seconds>', help: `Playwright default timeout during navigation and ready() (default: ${DEFAULTS.readyTimeout})` },
  'flow-timeout': { key: 'flowTimeout', type: Number, value: '<seconds>', help: `Time limit for the flow, including waits (default: ${DEFAULTS.flowTimeout})` },
  'run-dir': { key: 'runDirectory', value: '<path>', help: 'Keep the raw capture, narration and other run files' },
  audio: { key: 'audio', value: '<path>', help: 'Add an external audio file (AAC stereo in the MP4)' },
  'audio-offset': { key: 'audioOffset', type: Number, value: '<seconds>', help: `Audio start in the video; negative trims its start (default: ${DEFAULTS.audioOffset})` },
}
const OPTION_HELP = [
  ...Object.entries(OPTIONS).filter(([, option]) => option.help).map(([flag, { value, help }]) => [`--${flag}${value ? ` ${value}` : ''}`, help]),
  ['-h, --help', 'Show this help'],
  ['-v, --version', 'Show the version'],
].flatMap(([label, help]) => [help].flat().map((line, index) => `  ${(index ? '' : label).padEnd(29)}${line}`))
const HELP = `traceframe ${VERSION}

Record a scripted Chromium flow and render a smooth cursor and click pulse.

Usage:
  traceframe record --url <url> --flow <flow.mjs> [--out <video.mp4>] [options]
  traceframe prepare-voice
  traceframe review <summary.json>
  traceframe scenes <manifest.json> [--out <video.mp4>] [--retake <scene-id> ...] [--progress]

Options:
${OPTION_HELP.join('\n')}

The flow module must export a default function. It may also export
ready({ page, signal }) to establish state before capture and initialPointer
{ x, y } to set where the cursor starts.
The flow helpers are move(), hover(), click(), press(), type(), drag(), scroll(),
switchPage(), mark(), wait(), caption(), and say().
Export voice = true to speak and caption each say() line. Voice needs
phonon-tts beside Traceframe, not in your project: run
\`npx -p traceframe -p phonon-tts@${PHONON_VERSION} traceframe record ...\`, or
\`npm install -g traceframe phonon-tts@${PHONON_VERSION}\` once.
A flow may contain at most ${LIMITS.maxMoves} move events and ${LIMITS.maxClicks} click events.
Each duration, dwell, and wait is at most ${LIMITS.maxActionDuration} seconds.
`

const interruption = new AbortController()
let interruptedBy, interruptedAt
for (const [signal, exitCode] of Object.entries(SIGNAL_EXIT_CODES)) {
  process.on(signal, () => {
    // The timeout command signals the process and then its group, so a single stop can arrive twice.
    if (interruptedBy) {
      if (performance.now() - interruptedAt >= 100) process.exit(exitCode)
      return
    }
    interruptedBy = signal
    interruptedAt = performance.now()
    process.stderr.write(`traceframe: Stopping and cleaning up.${signal === 'SIGINT' ? ' Press Ctrl-C again to exit now.' : ''}\n`)
    interruption.abort()
  })
}

try {
  await main()
} catch (error) {
  if (interruptedBy) {
    process.stderr.write('traceframe: Recording was interrupted.\n')
    process.exitCode = SIGNAL_EXIT_CODES[interruptedBy]
  } else {
    // A failed flow may have left a timer running. Exit once the diagnostic has flushed.
    process.stderr.write(formatFailure(error), () => process.exit(1))
  }
}

function describePreset(name) {
  const { viewport: { width, height }, scale, fps } = PRESETS[name]
  return `${name}: ${width}x${height} CSS viewport, ${width * scale}x${height * scale} at ${fps} FPS${name === DEFAULTS.preset ? ' (default)' : ''}`
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--help') || args.includes('-h')) return process.stdout.write(HELP)
  if (args[0] === 'prepare-voice') {
    if (args.length !== 1) throw new Error('Usage: traceframe prepare-voice')
    const result = await prepareVoice({ signal: interruption.signal })
    return process.stdout.write(JSON.stringify(result) + '\n')
  }
  if (args[0] === 'review') {
    if (args.length !== 2) throw new Error('Expected a recording summary path.')
    const report = await reviewTake({ summary: args[1], signal: interruption.signal })
    if (report.findings.some(finding => finding.kind === 'decode-error' || finding.kind === 'media-mismatch')) process.exitCode = 1
    return process.stdout.write(JSON.stringify(report) + '\n')
  }
  if (args[0] === 'scenes') {
    const { values, positionals } = parseArgs({ args: args.slice(1), allowPositionals: true, options: {
      progress: { type: 'boolean' }, out: { type: 'string' }, retake: { type: 'string', multiple: true },
    } })
    if (positionals.length !== 1) throw new Error('Expected a scene manifest path.')
    const result = await recordScenes({ manifest: positionals[0], output: values.out, retake: values.retake, onProgress: values.progress ? showProgress : undefined, signal: interruption.signal })
    return process.stdout.write(JSON.stringify(result) + '\n')
  }
  const parsed = parseCommand(args)
  if (parsed.help) return process.stdout.write(HELP)
  if (parsed.version) return process.stdout.write(`${VERSION}\n`)
  const { progress, ...options } = parsed.options
  const summary = await recordCommand({ ...options, onProgress: progress ? showProgress : undefined, signal: interruption.signal })
  process.stdout.write(`${JSON.stringify(summary)}\n`)
}

function parseCommand(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      ...Object.fromEntries(Object.entries(OPTIONS).map(([flag, { type }]) => [flag, { type: type === Boolean ? 'boolean' : 'string' }])),
    },
  })
  if (values.help || args.length === 0) return { help: true }
  if (values.version) return { version: true }
  const [command, ...rest] = positionals
  if (command !== 'record') throw new Error('Expected the record command. Use "traceframe record --help".')
  if (rest.length) throw new Error(`Unexpected argument: ${rest[0]}`)

  const options = {}
  for (const [flag, { key, type }] of Object.entries(OPTIONS)) {
    // Number('') is 0, so an unset variable in --crf "$CRF" would ask for lossless video.
    const value = values[flag]
    if (value !== undefined) options[key] = type === Number ? Number(value.trim() || NaN) : value
  }
  if (options.audio !== undefined || options.audioOffset !== undefined) {
    options.audio = { path: options.audio, offset: options.audioOffset }
    delete options.audioOffset
  }
  return { options }
}

function showProgress({ phase, scene, seconds, duration }) {
  const elapsed = seconds === undefined ? '' : ' ' + seconds.toFixed(1) + 's'
  const total = duration === undefined ? '' : ' / ' + duration.toFixed(1) + 's'
  process.stderr.write('traceframe: ' + (scene ? scene + ' ' : '') + phase + elapsed + total + '\n')
}
