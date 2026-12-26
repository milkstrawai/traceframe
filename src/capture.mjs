import { writeFile } from 'node:fs/promises'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'

import { runFiles } from './config.mjs'
import { alignDrags } from './cursor.mjs'
import { TraceframeError } from './errors.mjs'
import { addDiagnostics, collectPageMessages, publicMessage, retainedFile } from './diagnostics.mjs'
import { createFlowApi, createTrace, secondsSince } from './flow.mjs'
import { choppyScrolls, createCaptureStats } from './capture-stats.mjs'
import { createJpegCapture } from './jpeg-capture.mjs'
import { inspectGraphics, launchBrowser } from './browser.mjs'
import { raceAbort, withDeadline } from './deadline.mjs'

const PLAYWRIGHT_DEFAULT_TIMEOUT = 30_000
const FIRST_FRAME_TIMEOUT = 10_000
const RESIZE_TIMEOUT = 2_000
const GEOMETRY_CHECK_TIMEOUT = 10_000
const FAILURE_SCREENSHOT_TIMEOUT = 5_000
const PICTURE_TIMEOUT = 2_000
const QUIET_MS = 250
// Leave time to paint the last action, without extending the video while a final check is pending.
const FINAL_PAINT_MS = 100
// Playwright uses the screencast fps only to let Chromium have 10 frames in flight above 30,
// otherwise 5. Export sets the output rate, so 30 FPS output keeps the larger allowance: with 5,
// a busy machine captured fewer pictures without saving any work.
const SCREENCAST_FPS = 60

const activePages = new WeakSet()

export function reservePage(page) {
  if (activePages.has(page)) throw new TraceframeError('This page is already being recorded by Traceframe.', { code: 'PAGE_RECORDING_ACTIVE' })
  activePages.add(page)
  return () => activePages.delete(page)
}

// `voice`, when narrated, resolves to the narration (narration.mjs) while the browser opens; a voice that fails stops
// the take before it starts.
export async function captureFlow({ config, flow, directory, page, voice, signal: callerSignal, flowErrors }) {
  const captureErrors = new AbortController()
  const signal = AbortSignal.any([callerSignal, flowErrors, captureErrors.signal].filter(Boolean))
  voice?.catch(error => captureErrors.abort(error))
  let narration
  const files = runFiles(directory)
  const rawPath = files.capture
  const trace = createTrace(flow.initialPointer)
  // Always measured, for the choppy-scroll warning; the full statistics are reported only with diagnostics.
  const stats = createCaptureStats()

  signal.throwIfAborted()
  const { browser, graphics } = page
    ? { graphics: await inspectGraphics(page.context().browser(), signal) }
    : await launchBrowser(config, { handleSignals: !callerSignal, signal })
  let clock
  let lastFrameAt = Infinity
  let heartbeat
  const reservations = new Map()
  const pageMessages = collectPageMessages()
  const helperCalls = new WeakMap()
  const presses = new Set()
  const navigations = []
  let subscriptionId = 0
  let subscription
  let checkPicture, quiet, probe
  let transition
  let failed = false
  let capture
  function onNavigation(frame) {
    if (frame === subscription.mainFrame()) navigations.push({ at: secondsSince(clock), source: subscriptionId })
  }
  // A crash can otherwise go unnoticed if the flow only waits or speaks from here on.
  function onCrash() {
    captureErrors.abort(new TraceframeError('The recorded page crashed.', { code: 'PAGE_CRASHED' }))
  }
  function pageClosed(cause) {
    return new TraceframeError('The recorded page closed before the take ended. Keep it open, or call switchPage() with a page that stays open.', { code: 'PAGE_CLOSED', cause })
  }
  function flowFailure(error) {
    if (error instanceof TraceframeError) return error
    const message = publicMessage(error)
    if (page.isClosed() && message.includes('Target page, context or browser has been closed')) return pageClosed(error)
    return new TraceframeError(message, { code: 'FLOW_FAILED', cause: error })
  }
  async function stopSubscription({ allowClosed = false } = {}) {
    const previous = subscription
    if (!previous) return
    clearTimeout(quiet)
    probe?.abort()
    previous.off('framenavigated', onNavigation)
    previous.off('crash', onCrash)
    subscription = undefined
    if (!previous.isClosed()) await previous.screencast.stop()
    else if (!allowClosed) throw pageClosed()
  }
  async function stopCapture() {
    const stoppedAt = Math.min(Date.now(), lastFrameAt)
    try { await stopSubscription() } finally { await capture?.stop(stoppedAt) }
  }
  // After a failure, flush the frames captured so far before the browser closes, including on slower disks.
  async function savePartialCapture() {
    try {
      await transition?.catch(() => {})
      if (subscription) await stopCapture().catch(() => {})
      await capture?.stop()
      return clock !== undefined && config.runDirectory ? await retainedFile(rawPath) : undefined
    } catch {
      return undefined
    }
  }
  try {
    if (browser) {
      // A browser launch cannot be interrupted, so check before creating the page and again before navigation.
      signal.throwIfAborted()
      // A page from browser.newPage() would not let the flow open another tab beside it.
      const context = await browser.newContext({ viewport: config.viewport, deviceScaleFactor: config.scale, storageState: config.storageState })
      signal.throwIfAborted()
      page = await context.newPage()
      pageMessages.watch(page)
      signal.throwIfAborted()
      await raceAbort(waitForReady(page, flow, config, signal), signal)
      signal.throwIfAborted()
      await page.mouse.move(trace.initialPointer.x, trace.initialPointer.y)
    } else {
      pageMessages.watch(page)
      await assertPageGeometry(page, config, signal)
    }

    narration = await voice
    signal.throwIfAborted()
    capture = createJpegCapture(rawPath, { ...config.video, onPicture: stats.observePicture, onError: cause => captureErrors.abort(new TraceframeError(`Could not save capture: ${cause.message}`, { code: 'CAPTURE_FAILED', cause })) })
    const initialPage = page
    if (browser) reservations.set(page, reservePage(page))

    async function subscribe(target, actionSignal) {
      // Frames from the outgoing tab can arrive after the first frame from the new tab.
      const source = ++subscriptionId
      const firstFrame = Promise.withResolvers()
      const expected = expectedSize(config)
      let resizeTimer, firstAt, newest
      function append(frame, recovered = false) {
        const size = frameSize(frame)
        if (!sameSize(size, expected)) {
          // Chromium can still send the old viewport just after a popup was resized.
          // Wait once for the new size, without writing the stale picture into the take.
          if (!newest) resizeTimer ??= setTimeout(firstFrame.resolve, RESIZE_TIMEOUT, frame).unref()
          else if (frame.timestamp >= firstAt) captureErrors.abort(new TraceframeError(`Screencast frames changed size during recording, from ${describeSize(expected)} to ${describeSize(size)}. Keep the page geometry fixed while recording.`, { code: 'CAPTURE_SIZE_CHANGED' }))
          return
        }
        // An older JPEG can finish encoding after the first frame at the correct size.
        firstAt ??= frame.timestamp
        firstFrame.resolve(frame)
        // A resized viewport can produce the same scaled JPEG, so always check geometry first.
        if (recovered && (frame.timestamp < newest.timestamp || frame.data.equals(newest.data))) return
        // A fresh picture can catch motion partway through. Check again until it settles or the take ends.
        if (newest && Date.now() + QUIET_MS < lastFrameAt && source === subscriptionId && subscription === target) {
          clearTimeout(quiet)
          probe?.abort()
          quiet = setTimeout(checkPicture, QUIET_MS)
        }
        if (!newest || frame.timestamp >= newest.timestamp) newest = frame
        return capture.append({ ...frame, source })
      }
      // Chromium can drop the last frame of a movement while ten earlier frames await acknowledgement.
      // Once the page goes quiet, nothing would replace the stale picture. Also check as the take ends.
      checkPicture = async () => {
        clearTimeout(quiet)
        probe?.abort()
        probe = new AbortController()
        const frame = await withDeadline(deadline => currentPicture(target, config, deadline), PICTURE_TIMEOUT,
          new Error('No picture arrived.'), AbortSignal.any([signal, probe.signal])).catch(() => undefined)
        if (!frame || subscription !== target || source !== subscriptionId) return
        // Prefer an on-time final paint. If it never arrived, use the slow check without prolonging the take.
        if (frame.timestamp > lastFrameAt) {
          if (newest.timestamp > lastFrameAt - FINAL_PAINT_MS) return
          frame.timestamp = lastFrameAt
        }
        await append(frame, true)
      }
      function onFrame(frame) {
        stats.observe(frame.timestamp, performance.now())
        if (frame.timestamp > lastFrameAt) return
        return append(frame)
      }
      await target.screencast.start({ size: { width: config.video.width, height: config.video.height }, fps: SCREENCAST_FPS, quality: config.captureQuality, onFrame })
      subscription = target
      target.on('crash', onCrash)
      actionSignal.throwIfAborted()
      const frame = await withDeadline(
        () => firstFrame.promise,
        FIRST_FRAME_TIMEOUT,
        new TraceframeError(`No screencast frame arrived within ${FIRST_FRAME_TIMEOUT / 1000} seconds.`, { code: 'FIRST_FRAME_TIMEOUT' }),
        actionSignal,
      ).finally(() => clearTimeout(resizeTimer))
      assertFrameSize(frame, config)
      clock ??= frame.timestamp
      if (!config.keepLoadingFlashes) target.on('framenavigated', onNavigation)
    }
    await subscribe(page, signal)
    if (!browser) {
      signal.throwIfAborted()
      await page.mouse.move(trace.initialPointer.x, trace.initialPointer.y)
    }
    async function switchTo(next, pointer, flowSignal) {
      flowSignal.throwIfAborted()
      if (transition) throw new TraceframeError('Await each switchPage() inside the flow.', { code: 'INVALID_FLOW' })
      if (!next || next.context?.() !== initialPage.context() || next.isClosed()) {
        throw new TraceframeError('switchPage() needs an open page in the same browser context.', { code: 'INVALID_FLOW' })
      }
      if (next === page) return page
      transition = (async () => {
        await assertPageGeometry(next, config, flowSignal)
        flowSignal.throwIfAborted()
        if (next !== initialPage && !reservations.has(next)) reservations.set(next, reservePage(next))
        pageMessages.watch(next)
        try {
          await stopSubscription({ allowClosed: true })
          flowSignal.throwIfAborted()
          await subscribe(next, flowSignal)
          flowSignal.throwIfAborted()
          await next.mouse.move(pointer.x, pointer.y)
          page = next
          return page
        } catch (error) {
          // Once disconnected, the take cannot continue on the previous page.
          captureErrors.abort(error)
          throw error
        }
      })()
      try { return await transition } finally { transition = undefined }
    }
    if (config.onProgress) {
      config.onProgress({ phase: 'capture', seconds: 0 })
      heartbeat = setInterval(() => {
        try { config.onProgress({ phase: 'capture', seconds: secondsSince(clock) }) }
        catch (error) { captureErrors.abort(error) }
      }, 5_000).unref()
    }
    await withDeadline(
      async (flowSignal) => {
        const finished = new AbortController()
        try {
          const api = createFlowApi({ page, trace, clock, viewport: config.viewport, autoZoom: config.autoZoom,
            signal: AbortSignal.any([flowSignal, finished.signal]), narration, captions: flow.voice?.captions, switchTo, stats, presses })
          const finishHelpers = trackHelpers(api, helperCalls, error => captureErrors.abort(flowFailure(error)))
          const result = flow.run({ page, signal: flowSignal, ...api })
          // Close marks before any microtasks queued by a synchronous flow.
          if (typeof result?.then === 'function') await result
          await finishHelpers()
          if (transition) await transition
        } catch (error) {
          if (flowSignal.aborted) throw error
          throw flowFailure(error)
        } finally {
          trace.end = secondsSince(clock)
          // Stop outstanding actions on failure and prevent late actions on a caller's page.
          finished.abort()
        }
      },
      config.flowTimeout * 1000,
      new TraceframeError(`Flow exceeded the ${config.flowTimeout}-second flow timeout. Raise it with the flowTimeout option, or --flow-timeout.`, { code: 'FLOW_TOO_LONG' }),
      signal,
    )
    if (page.isClosed()) throw pageClosed()
    lastFrameAt = clock + trace.end * 1000 + Math.max(config.postRoll * 1000, FINAL_PAINT_MS)
    if (config.postRoll) {
      // The final check supersedes this one if it is still pending when the post-roll ends.
      void checkPicture()
      await delay(config.postRoll * 1000, undefined, { signal })
    }
    // The check can finish before Chromium delivers the last paint on the live stream.
    await Promise.all([checkPicture(), delay(Math.max(0, lastFrameAt - Date.now()), undefined, { signal })])
    signal.throwIfAborted()
    // Stop the page subscription only once, including when shutdown fails.
    await stopCapture()
    const summary = stats.summary()
    const choppy = choppyScrolls(summary.scrolls, { fps: config.video.fps, scale: config.scale })
    // Each new page picture's time in seconds from the first frame, and where it lies in the capture.
    const pictures = capture.pictures.map(({ timestamp, ...picture }) => ({ at: (timestamp - clock) / 1000, ...picture }))
    // The screencast can also deliver the last change during the check. Give it at least one output frame.
    trace.end = Math.max(trace.end, pictures.at(-1).at + 1 / config.video.fps - config.postRoll)
    alignDrags(trace.moves, pictures, config.video.fps)
    return { rawPath, trace, pictures, navigations, startedAt: clock, graphics, ...(choppy.length && { choppyScrolls: choppy }),
      ...(config.captureDiagnostics ? { captureStats: { ...summary, ...capture.stats } } : {}) }
  } catch (error) {
    failed = true
    // A writer failure during cleanup must not replace the initiating failure.
    const failure = signal.aborted ? signal.reason : error
    const recordingTime = clock === undefined ? undefined : Math.max(0, secondsSince(clock))
    const messages = pageMessages.report(clock)
    const [capturePath, screenshotPath] = await Promise.all([
      savePartialCapture(),
      // A frame size change or a capture write error also aborts signal; only caller cancellation skips this.
      config.runDirectory && page && !callerSignal?.aborted ? saveFailureScreenshot(page, files.screenshot, callerSignal) : undefined,
    ])
    if (callerSignal?.aborted) throw callerSignal.reason
    throw await addDiagnostics(failure, { flow: config.flow, helperCalls, recordingTime, ...(messages.length && { pageMessages: messages }), capturePath, screenshotPath })
  } finally {
    // A press already sent to Chromium must release the button before the caller
    // gets its page back. A stalled browser must not hold cleanup open indefinitely.
    if (!browser && presses.size) await Promise.race([Promise.allSettled(presses), delay(2_000, undefined, { ref: false })])
    for (const release of reservations.values()) release()
    pageMessages.stop()
    clearInterval(heartbeat)
    await capture?.stop().catch(() => {})
    // A shutdown error must not hide the flow failure.
    if (browser) {
      if (failed) await browser.close().catch(() => {})
      else await browser.close()
    }
  }
}

// Ordinary await consumes a native promise without calling .then(). A subclass
// lets us distinguish failures the flow already handled from forgotten actions.
// Only the latter should fail the recording when the flow returns.
function trackHelpers(api, helperCalls, onFailure) {
  const pending = new Set()
  class Action extends Promise {
    static get [Symbol.species]() { return Promise }
    then(...args) {
      this.observed = true
      return super.then(...args)
    }
    track() {
      // Promise adoption can drop the caller from the stack. Keep the innermost
      // helper's location when a surrounding say() rethrows the same error.
      const site = new Error()
      const settled = super.then(undefined, async error => {
        if (error instanceof Error && !helperCalls.has(error)) helperCalls.set(error, site)
        // Give await and catch handlers this turn before failing the take.
        if (!this.observed) await setImmediate()
        if (!this.observed) onFailure(error)
      })
      pending.add(settled)
      settled.then(() => pending.delete(settled))
      return this
    }
  }
  let returned = false
  for (const [name, run] of Object.entries(api)) {
    if (name === 'mark') api.mark = name => { if (!returned) run(name) }
    else api[name] = (...args) => Action.resolve(run(...args)).track()
  }
  return async () => {
    returned = true
    // A final say() or a .then() can start more actions. Wait on the tracking
    // promises so our own await doesn't count as the flow handling a failure.
    while (pending.size) {
      await Promise.all(pending)
      // Let nested async functions resume and start their next helper.
      await setImmediate()
    }
  }
}

// A separate Chromium screencast starts with a fresh picture even when the page's JavaScript is busy.
async function currentPicture(page, { video, captureQuality }, signal) {
  const session = await page.context().newCDPSession(page)
  try {
    signal.throwIfAborted()
    const picture = Promise.withResolvers()
    session.once('Page.screencastFrame', picture.resolve)
    session.send('Page.startScreencast', { format: 'jpeg', quality: captureQuality,
      maxWidth: video.width, maxHeight: video.height, maxFramesInFlight: 1 }).catch(picture.reject)
    const { data, metadata } = await raceAbort(picture.promise, signal)
    const timestamp = metadata.timestamp ? metadata.timestamp * 1000 : Date.now()
    return { data: Buffer.from(data, 'base64'), timestamp, viewportWidth: metadata.deviceWidth, viewportHeight: metadata.deviceHeight }
  } finally {
    // Detaching can wait for the page to respond or dismiss a dialog.
    session.detach().catch(() => {})
  }
}

async function assertPageGeometry(page, config, signal) {
  const [width, height, scale, left, top] = await withDeadline(
    () => page.evaluate(() => [innerWidth, innerHeight, visualViewport.scale, visualViewport.offsetLeft, visualViewport.offsetTop]),
    GEOMETRY_CHECK_TIMEOUT,
    new TraceframeError(`Could not verify page geometry within ${GEOMETRY_CHECK_TIMEOUT / 1000} seconds. Make sure the page is responsive.`, { code: 'CAPTURE_SIZE_MISMATCH' }),
    signal,
  )
  if (width !== config.viewport.width || height !== config.viewport.height || scale !== 1 || left !== 0 || top !== 0) {
    throw new TraceframeError(`Page geometry is ${width}×${height} with visual scale ${scale} and offset ${left},${top}; expected ${config.viewport.width}×${config.viewport.height} with scale 1 and no offset. Use 100% browser zoom and an unscaled page, and keep its geometry fixed during recording.`, { code: 'CAPTURE_SIZE_MISMATCH' })
  }
}

// The JPEG width and height are undefined if the JPEG is unreadable.
function frameSize(frame) {
  const jpeg = jpegSize(frame.data)
  return { width: jpeg?.width, height: jpeg?.height, viewportWidth: frame.viewportWidth, viewportHeight: frame.viewportHeight }
}

function sameSize(a, b) {
  return a.width === b.width && a.height === b.height && a.viewportWidth === b.viewportWidth && a.viewportHeight === b.viewportHeight
}

function describeSize({ width, height, viewportWidth, viewportHeight }) {
  return `${width === undefined ? 'an unreadable JPEG' : `${width}×${height}`} for a ${viewportWidth}×${viewportHeight} viewport`
}

function expectedSize({ video, viewport }) {
  return { width: video.width, height: video.height, viewportWidth: viewport.width, viewportHeight: viewport.height }
}

function assertFrameSize(frame, config) {
  // Check the exported JPEG dimensions; deviceScaleFactor alone is insufficient.
  const size = frameSize(frame)
  const expected = expectedSize(config)
  if (!sameSize(size, expected)) {
    const scaleHint = config.scale === 2 ? ' For scale 2, launch Chromium with --force-device-scale-factor=2; deviceScaleFactor alone is insufficient.' : ''
    throw new TraceframeError(`Screencast frames are ${describeSize(size)}; expected ${describeSize(expected)}. Keep the viewport fixed and use the page exclusively for this recording.${scaleHint}`, { code: 'CAPTURE_SIZE_MISMATCH' })
  }
}

function jpegSize(data) {
  if (data.length < 2 || data.readUInt16BE(0) !== 0xffd8) return undefined
  for (let offset = 2; offset + 8 < data.length;) {
    const marker = data.readUInt16BE(offset)
    // Chromium emits baseline JPEG; accept the other SOF encodings as well.
    if (marker >= 0xffc0 && marker <= 0xffcf && ![0xffc4, 0xffc8, 0xffcc].includes(marker)) {
      return { width: data.readUInt16BE(offset + 7), height: data.readUInt16BE(offset + 5) }
    }
    const length = data.readUInt16BE(offset + 2)
    if (length < 2) return undefined
    offset += length + 2
  }
}

async function saveFailureScreenshot(page, path, signal) {
  try {
    return await withDeadline(async (diagnosticSignal) => {
      const screenshot = await page.screenshot({ timeout: FAILURE_SCREENSHOT_TIMEOUT })
      diagnosticSignal.throwIfAborted()
      await writeFile(path, screenshot, { signal: diagnosticSignal })
      return path
    }, FAILURE_SCREENSHOT_TIMEOUT, new Error('Failure screenshot timed out.'), signal)
  } catch {
    return undefined
  }
}

async function waitForReady(page, flow, config, signal) {
  try {
    page.setDefaultTimeout(config.readyTimeout * 1000)
    await page.goto(config.url)
    await page.evaluate(() => document.fonts.ready)
    await flow.ready?.({ page, signal })
    page.setDefaultTimeout(PLAYWRIGHT_DEFAULT_TIMEOUT)
  } catch (error) {
    throw new TraceframeError(`Ready check failed: ${publicMessage(error)}`, { code: 'READY_FAILED', cause: error })
  }
}
