import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { createAudioConfig, createConfig, createPageConfig, runFiles } from './config.mjs'
import { graphicsAdvice } from './browser.mjs'
import { silentOverlays } from './captions.mjs'
import { captureFlow, reservePage } from './capture.mjs'
import { STALL_MS } from './capture-stats.mjs'
import { addDiagnostics, publicMessage, retainedFile, saveFailure } from './diagnostics.mjs'
import { probeAudio, probeFfmpeg } from './ffmpeg.mjs'
import { createFlow, loadFlow } from './flow.mjs'
import { loadingFlashes, pageChanges } from './page-changes.mjs'
import { renderVideo } from './render.mjs'
import { TraceframeError } from './errors.mjs'
import { planZooms } from './zoom.mjs'
import { startVoice } from './voice.mjs'

const { version } = createRequire(import.meta.url)('../package.json')

// Only the CLI and the single-take scene worker own their Node process or thread.
// A forgotten Playwright wait can reject even as the browser closes. Let the normal
// failure path finish the capture and clean up, keeping any earlier flow error.
export async function recordCommand(options) {
  const failed = new AbortController()
  function onRejection(cause) {
    const detail = cause instanceof Error || typeof cause === 'string' ? `: ${publicMessage(cause)}` : '.'
    failed.abort(new TraceframeError(`Unhandled rejection in the flow. Check for a missing await${detail}`, { code: 'FLOW_FAILED', cause }))
  }
  process.on('unhandledRejection', onRejection)
  try {
    return await recordFile(options, failed.signal)
  } finally {
    process.off('unhandledRejection', onRejection)
  }
}

export function record(options = {}) {
  return recordFile(options)
}

async function recordFile(options, flowErrors) {
  const { signal } = options
  signal?.throwIfAborted()
  const config = createConfig(options)
  const flow = await loadFlow(config.flow, config.viewport).catch(async (error) => {
    throw await addDiagnostics(error, { flow: config.flow })
  })
  return recordFlow({ config, flow, signal, flowErrors })
}

export async function recordPage(options = {}) {
  const { page, signal } = options
  signal?.throwIfAborted()
  const config = createPageConfig(options)
  const flow = createFlow(options.flow, config.viewport, options.initialPointer, options.voice)
  const release = reservePage(page)
  try {
    return await recordFlow({ config, flow, signal, page })
  } finally {
    release()
  }
}

async function recordFlow({ config, flow, signal: callerSignal, flowErrors, page }) {
  const signal = flowErrors ? AbortSignal.any([callerSignal, flowErrors].filter(Boolean)) : callerSignal
  config.onProgress?.({ phase: 'startup' })
  const ffmpeg = await probeFfmpeg({ audio: Boolean(config.audio || flow.voice || config.clickVolume), autoZoom: config.autoZoom, signal }).catch(error => {
    signal?.throwIfAborted()
    throw error
  })
  let audio = typeof config.audio === 'function' ? undefined : config.audio
  if (audio) await probeAudio(audio.path, signal)
  await mkdir(dirname(config.output), { recursive: true })
  const directory = config.runDirectory ?? await mkdtemp(join(tmpdir(), 'traceframe-'))
  await mkdir(directory, { recursive: true })

  let capture
  let voice
  let narration
  let failed = false
  // Stops the voice's start when the take fails first.
  const voiceStop = new AbortController()
  try {
    // The voice loads while the browser opens and the page gets ready. The take starts once both are done, so a
    // missing package or a failed model download still cannot waste one. Progress is reported before it starts, so a
    // callback that throws cannot leave it without a handler.
    if (flow.voice) config.onProgress?.({ phase: 'voice' })
    config.onProgress?.({ phase: 'prepare' })
    if (flow.voice) voice = startVoice({ executablePath: config.browser ?? process.env.CHROME_PATH, signal: signal ? AbortSignal.any([signal, voiceStop.signal]) : voiceStop.signal })
    capture = await captureFlow({ config, flow, directory, signal: callerSignal, flowErrors, page, voice })
    signal?.throwIfAborted()
    narration = await voice
    const { rawPath, trace } = capture
    // Before the narration is written, so audio returned at its path is refused rather than overwritten.
    if (typeof config.audio === 'function') {
      signal?.throwIfAborted()
      audio = createAudioConfig(await config.audio({ startedAt: capture.startedAt, signal }), config.output, directory)
      if (!audio) throw new TraceframeError('The audio function must return { path, offset }.', { code: 'INVALID_CONFIG' })
      await probeAudio(audio.path, signal)
    }
    // Base captions, zooms and checks for a visible response on the pictures viewers will see.
    const { hiddenFlashes, pictures } = await loadingFlashes(capture, config, signal)
    const changes = (intervals, { includeFrame } = {}) => pageChanges({ rawPath, pictures, intervals, viewport: config.viewport, signal, includeFrame })
    const narrated = narration ? await narration.finish({ directory, trace, pictures, changes, viewport: config.viewport, scale: config.scale, captions: flow.voice.captions, signal }) : {}
    const labels = (trace.labels ?? []).filter(label => label.start < trace.end + config.postRoll)
      .map(label => ({ ...label, end: Math.min(label.end, trace.end + config.postRoll) }))
    const silent = await silentOverlays(labels, { directory, trace, changes, viewport: config.viewport, scale: config.scale, signal,
      spoken: narrated.captions, focus: narrated.focus },
      page?.context().browser() ?? narration?.browser, config.browser ?? process.env.CHROME_PATH)
    await narration?.close()
    const captions = [...(narrated.captions ?? []), ...silent]
    const camera = config.autoZoom || narrated.focus
    const zooms = camera ? await planZooms({
      trace, captions, changes, viewport: config.viewport, postRoll: config.postRoll, fps: config.video.fps,
      focus: narrated.focus, autoZoom: config.autoZoom,
    }) : []
    if (zooms.length && !ffmpeg.perspective) throw new TraceframeError('Narration focus needs the FFmpeg perspective filter.', { code: 'FFMPEG_UNSUPPORTED' })
    const { duration, hasAudio } = await renderVideo({ rawPath, trace, directory, config, ffmpeg, signal, audio, narration: narrated.audio, captions, zooms, hiddenFlashes })
    const lines = narrated.audio?.spoken ?? []
    const advice = graphicsAdvice(capture.graphics, Boolean(page))
    if (capture.choppyScrolls) warnChoppy(capture.choppyScrolls, { fps: config.video.fps, scale: config.scale }, capture.graphics)
    return {
      recorder: `traceframe@${version}`,
      ...(config.appBuild !== undefined && { appBuild: config.appBuild }),
      output: config.output,
      width: config.video.width,
      height: config.video.height,
      fps: config.video.fps,
      duration,
      crf: config.crf,
      encoderPreset: config.encoderPreset,
      startedAt: capture.startedAt,
      marks: trace.marks,
      ...(labels.length && { captions: labels.map(({ text, start, end }) => ({ text, start, end })) }),
      moveCount: trace.moves.length,
      clickCount: trace.clicks.length,
      dragCount: trace.drags.length,
      ...(hiddenFlashes.length && { hiddenFlashes }),
      ...(camera && { zooms: zooms.map(({ start, end }) => ({ start, end: Math.min(end, duration) })) }),
      ...(narration ? { lineCount: lines.length, lines } : {}),
      graphics: advice ? { ...capture.graphics, advice } : capture.graphics,
      ...(capture.choppyScrolls && { choppyScrolls: capture.choppyScrolls }),
      runDirectory: config.runDirectory,
      ...(hasAudio && { audio: true }),
      ...(capture.captureStats ? { captureStats: capture.captureStats } : {}),
    }
  } catch (error) {
    failed = true
    voiceStop.abort()
    callerSignal?.throwIfAborted()
    // An event wait rejected by browser shutdown must not hide the failed step that left it waiting.
    if (!error?.diagnostics && (config.runDirectory || flowErrors?.aborted)) {
      if (flowErrors?.aborted) error = flowErrors.reason
      await addDiagnostics(error, { flow: config.flow, capturePath: capture && config.runDirectory && await retainedFile(capture.rawPath) })
      callerSignal?.throwIfAborted()
    }
    if (config.runDirectory) await saveFailure(error, runFiles(directory).failure)
    throw error
  } finally {
    await (await voice?.catch(() => undefined))?.close()
    if (!config.runDirectory) {
      const cleanup = rm(directory, { recursive: true, force: true })
      if (failed) await cleanup.catch(() => {})
      else await cleanup
    }
  }
}

function warnChoppy(scrolls, { fps, scale }, graphics) {
  const rates = scrolls.map(scroll => scroll.motionFps)
  const low = Math.round(Math.min(...rates)), high = Math.round(Math.max(...rates))
  const range = low === high ? `${low}` : `${low}–${high}`
  const pause = Math.max(...scrolls.map(scroll => scroll.longestFreezeMs))
  const paused = pause >= STALL_MS ? `, with a pause of up to ${(pause / 1000).toFixed(2)} s` : ''
  const which = scrolls.length === 1 ? `The scroll at ${scrolls[0].start.toFixed(1)} s` : `${scrolls.length} scrolls`
  const hints = [
    ...(graphics?.hardwareAccelerated === false ? ['This take used software rendering; GPU rendering usually makes scrolling smoother.'] : []),
    scale === 2 ? 'Recording at scale 1, or with less other work on the machine, can help.' : 'Less other work on the machine can help.',
  ]
  console.error(`traceframe: ${which} received ${range} frames per second while moving${paused}, against ${fps} FPS output, so the motion may look choppy. ${hints.join(' ')}`)
}
