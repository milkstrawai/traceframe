import { join, resolve } from 'node:path'

import { TraceframeError } from './errors.mjs'

export const PRESETS = {
  standard: { viewport: { width: 1280, height: 800 }, scale: 2, fps: 60 },
  draft: { viewport: { width: 1280, height: 800 }, scale: 1, fps: 30 },
  'macbook-14': { viewport: { width: 1512, height: 982 }, scale: 2, fps: 60 },
}
export const DEFAULTS = {
  preset: 'standard',
  gpu: 'auto',
  readyTimeout: 30,
  captureQuality: 85,
  postRoll: 0.3,
  flowTimeout: 120,
  output: 'traceframe.mp4',
  audioOffset: 0,
  // x264 at veryfast and CRF 16 gives about the quality and file size of fast at CRF 18, in less time.
  crf: 16,
  encoderPreset: 'veryfast',
  encoderThreads: 0,
}
// Node's timers hold 2^31 - 1 milliseconds, about 25 days, and fire at once when given more.
const LONGEST_TIMEOUT = 2_147_483
// Browser and page setup that only record() does. recordPage() callers set up their own page, so it rejects these.
const LAUNCH_OPTIONS = ['url', 'browser', 'gpu', 'storageState', 'readyTimeout', 'viewportWidth', 'viewportHeight', 'preset']
// Scenes supply their own output path and inherit cancellation and progress from recordScenes().
export const RECORD_OPTIONS = [
  ...LAUNCH_OPTIONS,
  'flow', 'appBuild', 'scale', 'fps', 'captureQuality', 'captureDiagnostics', 'flowTimeout', 'postRoll', 'runDirectory',
  'audio', 'crf', 'encoderPreset', 'encoderThreads', 'autoZoom', 'keepLoadingFlashes', 'adaptiveCursor', 'hideIdleCursor',
  'clickSound', 'clickVolume',
]
const API_OPTIONS = [...RECORD_OPTIONS, 'output', 'signal', 'onProgress']
export const AUDIO_OPTIONS = ['path', 'offset']

export function checkOptions(options, keys, where, validate = check) {
  validate(options && typeof options === 'object' && !Array.isArray(options), `${where} must be an object.`)
  for (const key of Object.keys(options)) {
    validate(keys.includes(key), `Unknown option "${key}" in ${where}.`)
  }
}

export function createConfig(options = {}) {
  checkOptions(options, API_OPTIONS, 'record() options')
  const presetName = options.preset ?? DEFAULTS.preset
  check(Object.hasOwn(PRESETS, presetName), `Unknown preset: ${presetName}`)
  const preset = PRESETS[presetName]

  const viewport = {
    width: options.viewportWidth ?? preset.viewport.width,
    height: options.viewportHeight ?? preset.viewport.height,
  }
  check(options.flow, 'A flow file is required (the flow option, or --flow).')
  check(options.url, 'A URL is required (the url option, or --url).')
  const readyTimeout = options.readyTimeout ?? DEFAULTS.readyTimeout
  check(Number.isFinite(readyTimeout) && readyTimeout > 0, 'Ready timeout must be more than 0 seconds.')
  const gpu = options.gpu ?? DEFAULTS.gpu
  check(['auto', 'off'].includes(gpu), 'GPU must be auto or off.')

  return {
    ...recordingConfig(options, viewport, preset),
    url: options.url,
    flow: resolve(options.flow),
    storageState: options.storageState,
    browser: options.browser ?? process.env.CHROME_PATH,
    gpu,
    readyTimeout: Math.min(readyTimeout, LONGEST_TIMEOUT),
  }
}

export function createPageConfig(options = {}) {
  checkOptions(options, [...API_OPTIONS, 'page', 'voice', 'initialPointer'], 'recordPage() options')
  const { page } = options
  check(typeof page?.viewportSize === 'function' && page.screencast, 'A Playwright Page with screencast support is required.')
  check(!page.isClosed(), 'The supplied page is closed.')
  const viewport = page.viewportSize()
  check(viewport, 'recordPage requires a fixed viewport. Set it when creating the page or context; viewport: null is not supported.')
  for (const key of LAUNCH_OPTIONS) {
    check(options[key] === undefined, `recordPage does not accept ${key}; prepare the page before recording and use scale/fps for video settings.`)
  }
  return recordingConfig(options, viewport, { scale: 1, fps: 30 })
}

function recordingConfig(options, viewport, defaults) {
  check(Number.isInteger(viewport.width) && viewport.width > 0, 'Viewport width must be a positive integer.')
  check(Number.isInteger(viewport.height) && viewport.height > 0, 'Viewport height must be a positive integer.')
  const scale = options.scale ?? defaults.scale
  check(scale === 1 || scale === 2, 'Scale must be 1 or 2.')
  const video = {
    width: viewport.width * scale,
    height: viewport.height * scale,
    fps: options.fps ?? defaults.fps,
  }
  check(video.fps === 30 || video.fps === 60, 'FPS must be 30 or 60.')
  check(options.onProgress === undefined || typeof options.onProgress === 'function', 'onProgress must be a function.')
  const captureQuality = options.captureQuality ?? DEFAULTS.captureQuality
  check(Number.isInteger(captureQuality) && captureQuality >= 1 && captureQuality <= 100, 'Capture quality must be an integer from 1 to 100.')
  check(options.autoZoom === undefined || typeof options.autoZoom === 'boolean', 'Auto zoom must be a boolean.')
  check(options.keepLoadingFlashes === undefined || typeof options.keepLoadingFlashes === 'boolean', 'Keep loading flashes must be a boolean.')
  check(options.adaptiveCursor === undefined || typeof options.adaptiveCursor === 'boolean', 'Adaptive cursor must be a boolean.')
  check(options.hideIdleCursor === undefined || typeof options.hideIdleCursor === 'boolean', 'Hide idle cursor must be a boolean.')
  check(options.clickSound === undefined || typeof options.clickSound === 'boolean', 'Click sound must be a boolean.')
  check(options.clickVolume === undefined || (Number.isFinite(options.clickVolume) && options.clickVolume >= 0 && options.clickVolume <= 2), 'Click volume must be a number from 0 to 2.')
  check(options.captureDiagnostics === undefined || typeof options.captureDiagnostics === 'boolean', 'Capture diagnostics must be a boolean.')
  check(video.width % 2 === 0 && video.height % 2 === 0, 'At scale 1, the viewport width and height must be even.')

  if (options.appBuild !== undefined) check(typeof options.appBuild === 'string' && options.appBuild.trim(), 'App build must be a non-empty label.')
  const output = resolve(options.output ?? DEFAULTS.output)
  check(output.toLowerCase().endsWith('.mp4'), 'Output path must use the .mp4 extension.')
  const postRoll = options.postRoll ?? DEFAULTS.postRoll
  check(Number.isFinite(postRoll) && postRoll >= 0, 'Post-roll must be 0 or more seconds.')
  const flowTimeout = options.flowTimeout ?? DEFAULTS.flowTimeout
  check(Number.isFinite(flowTimeout) && flowTimeout > 0, 'Flow timeout must be more than 0 seconds.')
  const runDirectory = options.runDirectory ? resolve(options.runDirectory) : undefined
  // A live supplier can return extra metadata after capture. Only check option names on static input.
  if (options.audio && typeof options.audio === 'object') checkOptions(options.audio, AUDIO_OPTIONS, 'audio')

  return {
    output,
    appBuild: options.appBuild,
    audio: typeof options.audio === 'function' ? options.audio : createAudioConfig(options.audio, output, runDirectory),
    viewport: { ...viewport },
    video,
    onProgress: options.onProgress,
    ...encoderOptions(options),
    autoZoom: options.autoZoom ?? false,
    keepLoadingFlashes: options.keepLoadingFlashes ?? false,
    adaptiveCursor: options.adaptiveCursor ?? false,
    hideIdleCursor: options.hideIdleCursor ?? false,
    clickVolume: options.clickSound ? options.clickVolume ?? 1 : 0,
    captureQuality,
    captureDiagnostics: options.captureDiagnostics ?? false,
    scale,
    postRoll,
    flowTimeout: Math.min(flowTimeout, LONGEST_TIMEOUT),
    runDirectory,
  }
}

export function encoderOptions(options) {
  const crf = options.crf ?? DEFAULTS.crf
  check(Number.isInteger(crf) && crf >= 0 && crf <= 51, 'Export CRF must be an integer from 0 to 51.')
  const encoderPreset = options.encoderPreset ?? DEFAULTS.encoderPreset
  check(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow', 'placebo'].includes(encoderPreset), 'Unknown x264 encoder preset.')
  const encoderThreads = options.encoderThreads ?? DEFAULTS.encoderThreads
  check(Number.isInteger(encoderThreads) && encoderThreads >= 0 && encoderThreads <= 256, 'Encoder threads must be an integer from 0 to 256.')
  return { crf, encoderPreset, encoderThreads }
}

// docs/cli-and-api.md and docs/recording-flows.md name these files.
export function runFiles(directory) {
  return {
    capture: join(directory, 'capture.mkv'),
    filter: join(directory, 'render.filter'),
    audioFilter: join(directory, 'audio.filter'),
    screenshot: join(directory, 'failure.png'),
    failure: join(directory, 'failure.json'),
    narration: join(directory, 'narration.wav'),
    clicks: join(directory, 'clicks.pcm'),
  }
}

export function createAudioConfig(audio, output, directory) {
  if (audio === undefined) return undefined
  check(typeof audio?.path === 'string' && audio.path.length > 0, 'Audio must specify a local file path (--audio <path>, or audio: { path }).')
  const path = resolve(audio.path)
  check(path !== output, 'Audio input and video output must use different paths.')
  if (directory) {
    const root = resolve(directory)
    // Releases before 0.6.0 saved the capture as capture.webm, and docs/cli-and-api.md still lists it as reserved.
    const reserved = [...Object.values(runFiles(root)), join(root, 'capture.webm')]
    check(!reserved.includes(path), `Audio input must not use a reserved recording file: ${path}`)
  }
  const offset = audio.offset ?? DEFAULTS.audioOffset
  check(Number.isFinite(offset), 'Audio offset must be a finite number of seconds.')
  return { path, offset }
}

function check(valid, message) {
  if (!valid) throw new TraceframeError(message, { code: 'INVALID_CONFIG' })
}
