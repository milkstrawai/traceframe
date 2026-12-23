import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { captionSubject } from './captions.mjs'
import { easePoint } from './easing.mjs'
import { TraceframeError } from './errors.mjs'

export const LIMITS = {
  maxMoves: 100,
  maxClicks: 100,
  maxActionDuration: 30,
}
export const MOVE_SECONDS = 0.5
export const DWELL_SECONDS = 0.25
// People hold a mouse button for about 100 ms, long enough for press styles such as :active to show.
const PRESS_HOLD_MS = 100
const MOVE_SAMPLE_MS = 1000 / 30
const pendingTimedScrolls = new WeakMap()

export async function loadFlow(path, viewport) {
  let module
  try {
    module = await import(pathToFileURL(path).href)
  } catch (error) {
    throw new TraceframeError(`Could not load flow: ${path}: ${error instanceof Error ? error.message : error}`, { code: 'INVALID_FLOW', cause: error })
  }
  if (typeof module.default !== 'function') throw new TraceframeError('Flow must export a default function.', { code: 'INVALID_FLOW' })
  return { ...createFlow(module.default, viewport, module.initialPointer, module.voice), ready: module.ready }
}

export function createFlow(run, viewport, initialPointer, voice) {
  if (typeof run !== 'function') throw new TraceframeError('Flow must be a function.', { code: 'INVALID_FLOW' })
  const { x, y } = initialPointer ?? { x: Math.round(viewport.width / 4), y: Math.max(0, viewport.height - 80) }
  if (!insideViewport({ x, y }, viewport)) {
    throw new TraceframeError('Flow initialPointer must be a point inside the viewport.', { code: 'INVALID_FLOW' })
  }
  return { run, initialPointer: { x, y }, voice: voiceSettings(voice) }
}

function voiceSettings(voice) {
  if (voice === undefined || voice === false) return undefined
  if (voice === true) return { captions: true }
  if (typeof voice?.captions === 'boolean') return { captions: voice.captions }
  throw new TraceframeError('Flow voice must be true, false or { captions: true | false }.', { code: 'INVALID_FLOW' })
}

// The pointer timeline that render.mjs draws. Flow helpers add moves ({ at, duration, from, to, progress }) and clicks
// ({ dwellAt, at, point } with optional context geometry for zoom), and the capture sets `end` when the flow returns.
// Times are seconds from `clock`, the epoch milliseconds of the first video frame.
// Targets ({ at, box }) are the elements captions keep clear of. A stationary target
// is already under the pointer. A target without a box ends the one before.
// Transitions ({ start, end }) mark scrolls and page switches, when the camera should stay wide.
export function createTrace(initialPointer) {
  return { initialPointer, moves: [], clicks: [], targets: [], marks: [], transitions: [] }
}

export function secondsSince(clock) {
  return (Date.now() - clock) / 1000
}

// With `narration` (narration.mjs), the helpers include say().
export function createFlowApi({ page, trace, clock, viewport, autoZoom = false, signal, narration, captions, switchTo, stats }) {
  let pointer = trace.initialPointer
  const sleep = (milliseconds) => delay(milliseconds, undefined, { signal })

  const movePointer = async (point, duration, moveSignal = signal) => {
    moveSignal?.throwIfAborted()
    const from = pointer
    const to = { x: point.x, y: point.y }
    const move = { at: secondsSince(clock), duration, from, to, progress: 0 }

    // Each sample follows the clock, so a late sample skips ahead instead of slowing the move down.
    const total = duration * 1000
    const startedAt = performance.now()
    let elapsed = 0
    while (elapsed < total) {
      await delay(Math.min(MOVE_SAMPLE_MS, total - elapsed), undefined, { signal: moveSignal })
      moveSignal?.throwIfAborted()
      if (elapsed === 0) {
        assertBelowLimit(trace.moves, LIMITS.maxMoves, 'move')
        trace.moves.push(move)
      }
      elapsed = Math.min(total, performance.now() - startedAt)
      // On cancellation, stop the original curve at the last sample sent to the browser.
      move.progress = elapsed / total
      pointer = elapsed === total ? to : easePoint(from, to, move.progress)
      await page.mouse.move(pointer.x, pointer.y)
    }
  }

  function checkPage(locator) {
    if (switchTo && locator?.page && locator.page() !== page) {
      throw new TraceframeError('This locator belongs to another page. Await switchPage() before using it.', { code: 'INVALID_FLOW' })
    }
  }
  const moveTo = async (locator, duration, name, handles, { arriveAt, signal: moveSignal = signal } = {}) => {
    checkPage(locator)
    const seconds = durationSeconds(duration ?? MOVE_SECONDS, `${name} duration`)
    const target = await findTarget(locator, moveSignal, handles)
    const at = secondsSince(clock)
    // A person does not chase a target that shifts under a pointer already on it.
    if (pointInsideBox(pointer, target.box)) {
      trace.targets.push({ at, box: target.box, stationary: true })
      return pointer
    }
    let point = await aimPoint(target)
    if (!insideViewport(point, viewport)) {
      const aim = await reveal(target.element, locator, moveSignal, handles)
      trace.transitions.push({ start: at, end: secondsSince(clock) })
      if (!aim.visible) throw new TraceframeError(`${locator} could not be revealed by scrolling.`, { code: 'FLOW_TARGET_OUTSIDE_VIEWPORT' })
      point = aim.point
    }
    // A word cue can leave less than a full move after locating or revealing the target.
    const travel = arriveAt === undefined ? seconds : Math.min(seconds, Math.max(MOVE_SAMPLE_MS / 1000, arriveAt - secondsSince(clock)))
    await movePointer(point, travel, moveSignal)
    const after = await locator.boundingBox({ signal: moveSignal })
    if (!after || !pointInsideBox(point, after)) {
      throw new TraceframeError(`${locator} moved while the pointer was arriving.`, { code: 'FLOW_TARGET_MOVED' })
    }
    trace.targets.push({ at, box: after })
    return point
  }

  // click(), which say() also uses with `line`: it waits for `line.beforePress` after the dwell, does not press once
  // `line.signal` aborts, and returns when it pressed.
  const press = withHandles(async (handles, locator, options = {}, line = {}) => {
    assertBelowLimit(trace.clicks, LIMITS.maxClicks, 'click')
    const dwell = durationSeconds(options.dwell ?? DWELL_SECONDS, 'click dwell', { allowZero: true })
    async function preparePress() {
      const point = await moveTo(locator, options.duration, 'click', handles)
      const dwellAt = secondsSince(clock)
      await sleep(dwell * 1000)
      await line.beforePress?.()
      // Hold on to this element: a control may rename or hide itself once it is pressed.
      const element = await locator.elementHandle({ signal })
      handles.push(element)
      await element.waitForElementState('enabled', { signal }).catch((error) => {
        throw fromTimeout(error, `${locator} stayed disabled.`, 'FLOW_TARGET_DISABLED')
      })
      const context = await assertReceivesPointer(element, locator, point, handles, autoZoom)
      return { point, element, context, dwellAt }
    }
    const { point, element, context, dwellAt } = await preparePress().catch(error => {
      signal?.throwIfAborted()
      line.signal?.throwIfAborted()
      if (error.code !== 'FLOW_TARGET_MOVED') throw error
      return preparePress()
    })
    const at = secondsSince(clock)
    signal?.throwIfAborted()
    line.signal?.throwIfAborted()
    await page.mouse.down()
    try {
      await sleep(PRESS_HOLD_MS)
      // A press style such as :active { scale: 0.95 } can shrink the target out from under a pointer near its edge.
      // A target that disappears when pressed, such as an option that closes its list, has already taken the press.
      const pressed = await element.boundingBox()
      if (pressed && !pointInsideBox(point, pressed)) {
        throw new TraceframeError(`${locator} moved away from the pointer when pressed. Click nearer its center.`, { code: 'FLOW_TARGET_MOVED' })
      }
    } finally {
      await page.mouse.up()
    }
    trace.clicks.push({ dwellAt, at, point, ...(context && { context }) })
    return at
  })

  return {
    async switchPage(next) {
      const start = secondsSince(clock)
      page = await switchTo(next, pointer, signal)
      trace.transitions.push({ start, end: secondsSince(clock) })
      trace.targets.push({ at: secondsSince(clock) })
      return page
    },
    hover: withHandles(async (handles, locator, options = {}) => {
      await moveTo(locator, options.duration, 'hover', handles)
    }),
    async click(locator, options) {
      await press(locator, options)
    },
    async move(point, options = {}) {
      if (!insideViewport(point, viewport)) {
        throw new TraceframeError('move requires an { x, y } point inside the viewport.', { code: 'INVALID_FLOW' })
      }
      trace.targets.push({ at: secondsSince(clock) })
      await movePointer(point, durationSeconds(options.duration ?? MOVE_SECONDS, 'move duration'))
    },
    scroll: withHandles(async (handles, locator, { block = 'center', duration } = {}) => {
      checkPage(locator)
      if (!['start', 'center', 'end'].includes(block)) throw new TraceframeError('scroll() block must be start, center or end.', { code: 'INVALID_FLOW' })
      if (duration === undefined) return perform()
      durationSeconds(duration, 'scroll duration', { allowZero: true })
      const targetPage = page
      const previous = pendingTimedScrolls.get(targetPage)
      const pending = previous ? previous.then(perform, perform) : perform()
      pendingTimedScrolls.set(targetPage, pending)
      try {
        await pending
      } finally {
        if (pendingTimedScrolls.get(targetPage) === pending) pendingTimedScrolls.delete(targetPage)
      }

      async function perform() {
        signal?.throwIfAborted()
        checkPage(locator)
        const start = secondsSince(clock)
        trace.targets.push({ at: start })
        const { shown } = await alignScrollTarget(locator, signal, handles, block, duration, stats && (() => stats.beginScroll(clock)))
        trace.transitions.push({ start, end: secondsSince(clock) })
        if (!shown) throw new TraceframeError(`${locator} could not be revealed by scrolling.`, { code: 'FLOW_TARGET_OUTSIDE_VIEWPORT' })
      }
    }),
    async caption(text, { duration = 2, position, avoid } = {}) {
      if (typeof text !== 'string' || !text.trim() || ![undefined, 'top', 'bottom'].includes(position)) {
        throw new TraceframeError('caption() needs text and an optional top or bottom position.', { code: 'INVALID_FLOW' })
      }
      const seconds = durationSeconds(duration, 'caption duration')
      const box = position ? undefined : await captionSubject(avoid, signal, checkPage)
      signal?.throwIfAborted()
      const start = Math.max(0, secondsSince(clock))
      trace.labels ??= []
      trace.labels.push({ text, start, end: start + seconds, position, avoid: box })
      await sleep(seconds * 1000)
    },
    mark(name) {
      // A listener on a caller-owned page can outlive the flow, even after a failed take.
      if (trace.end !== undefined || signal?.aborted) return
      if (typeof name !== 'string' || !name.trim()) throw new TraceframeError('mark() needs a non-empty name.', { code: 'INVALID_FLOW' })
      trace.marks.push({ name, at: Math.max(0, secondsSince(clock)) })
    },
    async wait(seconds) {
      await sleep(durationSeconds(seconds, 'wait', { allowZero: true }) * 1000)
    },
    say: narration?.narrator({
      clock, signal, click: press, captions, checkPage,
      point: withHandles((handles, locator, arriveAt, signal) => moveTo(locator, undefined, 'hover', handles, { arriveAt, signal })),
    }) ?? (async () => {
      throw new TraceframeError('say() needs voice: export voice = true from the flow file, or pass voice: true to recordPage.', { code: 'INVALID_FLOW' })
    }),
  }
}

// A helper may outlive a cancelled recording; release its handles when that helper actually settles.
function withHandles(run) {
  return async (...args) => {
    const handles = []
    try {
      return await run(handles, ...args)
    } finally {
      await Promise.all(handles.map(handle => handle.dispose().catch(() => {})))
    }
  }
}

function insideViewport(point, viewport) {
  return point?.x >= 0 && point?.y >= 0 && point.x <= viewport.width && point.y <= viewport.height
}

function durationSeconds(value, name, { allowZero = false } = {}) {
  if (!Number.isFinite(value) || (allowZero ? value < 0 : value <= 0) || value > LIMITS.maxActionDuration) {
    const range = allowZero ? 'between 0 and' : 'more than 0 and at most'
    throw new TraceframeError(`The ${name} must be ${range} ${LIMITS.maxActionDuration} seconds.`, { code: 'INVALID_FLOW' })
  }
  return value
}

// Playwright reports a wait that ran out of time as a TimeoutError; name what the flow was waiting for instead.
function fromTimeout(error, message, code) {
  return error?.name === 'TimeoutError' ? new TraceframeError(message, { code, cause: error }) : error
}

function assertBelowLimit(events, limit, type) {
  if (events.length >= limit) {
    throw new TraceframeError(`Flow has more than ${limit} ${type} events.`, { code: 'FLOW_LIMIT' })
  }
}

async function findTarget(locator, signal, handles, afterScroll = false) {
  for (let attempt = 0; ; attempt++) {
    await locator.waitFor({ signal })
    const element = await locator.elementHandle({ signal })
    handles.push(element)
    try {
      if (afterScroll) await element.waitForElementState('stable', { signal }).catch((error) => {
        throw fromTimeout(error, `${locator} kept moving after it was scrolled into view.`, 'FLOW_TARGET_MOVED')
      })
      const box = await element.boundingBox()
      // A disappearing iframe can lose its box before Playwright reports the frame detached.
      if (!box && attempt === 0) continue
      if (!box) throw new TraceframeError(`Could not find ${locator}.`, { code: 'FLOW_TARGET_MISSING' })
      return { element, box }
    } catch (error) {
      // The page can replace a visible node between resolving it and reading its stable box.
      signal?.throwIfAborted()
      if (attempt === 1 || await element.evaluate(node => node.isConnected).catch(() => true)) throw error
    }
  }
}

function pointInsideBox(point, box) {
  return point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height
}

// Aim at the middle of the first line box, as Playwright does, so a link that wraps onto two lines is not missed.
async function aimPoint({ element, box }) {
  const offset = await element.evaluate((target) => {
    const bounds = target.getBoundingClientRect()
    const first = target.getClientRects()[0] ?? bounds
    // As fractions of the element's size, because a scaled iframe makes the page box a different size than the element's own.
    return { x: (first.left + first.width / 2 - bounds.left) / bounds.width, y: (first.top + first.height / 2 - bounds.top) / bounds.height }
  })
  return { x: box.x + offset.x * box.width, y: box.y + offset.y * box.height }
}

async function reveal(element, locator, signal, handles) {
  // Content loading above a pointer target can push its aim point out of view again.
  const first = await scrollAndObserve(element, locator, signal, handles, 'center')
  return first.visible ? first : scrollAndObserve(first.element, locator, signal, handles, 'center')
}

// `measure` starts a scroll measurement and returns the function that ends it with the target's travel in CSS pixels.
async function alignScrollTarget(locator, signal, handles, block, duration, measure) {
  let corrections = 0
  for (let attempt = 0; attempt < 2 && corrections < 3; attempt++) {
    let element, frame
    try {
      // A replacement can be in a new iframe, so resolve the whole locator again.
      const found = attempt ? await findScrolledTarget(locator, signal, handles) : await findTarget(locator, signal, handles)
      element = found.element
      frame = await element.ownerFrame()
      if (!frame) continue
      // Measure only the authored movement: from when the first scroll starts until it settles, without the wait for
      // the target, alignment corrections or a retry after a reload. An instant jump is not judged.
      let finish, target, travel
      const start = attempt === 0 && measure ? () => { finish = measure() } : undefined
      try {
        target = await scrollIntoView(element, locator, signal, handles, block, attempt === 0 ? duration : undefined, start)
        if (duration !== 0) travel = Math.hypot(target.box.x - found.box.x, target.box.y - found.box.y)
      } finally {
        finish?.(travel)
      }
      while (corrections < 3) {
        const scrolled = target.element
        target = await scrollIntoView(scrolled, locator, signal, handles, block)
        const result = await checkAlignment(locator, scrolled, target, block, signal, handles)
        if (!result) break
        if (!result.moved) return result
        corrections++
      }
    } catch (error) {
      signal?.throwIfAborted()
      if (locator.page().isClosed()) throw error
      // An iframe can detach before ownerFrame() resolves, retain its Frame across a reload,
      // or stay mounted while the locator moves to a different document.
      const message = error?.message ?? ''
      const detached = (element && !frame) || frame?.isDetached() || /^[\w.]+: Frame (?:was|has been) detached\b/i.test(message)
      const reloaded = /^[\w.]+: (?:Execution context was destroyed|Protocol error \(DOM\.describeNode\): Cannot find context with specified id)/.test(message)
      const staleHandle = /^[\w.]+: (?:JSHandles can be evaluated only in the context they were created|Unable to adopt element handle from a different document)/.test(message)
      if (!detached && !reloaded && !staleHandle) throw error
    }
  }
  signal?.throwIfAborted()
  throw new TraceframeError(`${locator} kept changing while it was scrolled into view.`, { code: 'FLOW_TARGET_MOVED' })
}

async function scrollAndObserve(element, locator, signal, handles, block) {
  const target = await scrollIntoView(element, locator, signal, handles, block)
  const point = await aimPoint(target)
  const visibility = await target.element.evaluate((node, offset) => new Promise((resolve) => {
    new IntersectionObserver(([entry], observer) => {
      observer.disconnect()
      const bounds = node.getBoundingClientRect()
      const x = bounds.left + offset.x * bounds.width
      const y = bounds.top + offset.y * bounds.height
      const rect = entry.intersectionRect
      const shown = entry.intersectionRatio > 0
      resolve({ shown, visible: shown && x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom })
    }).observe(node)
  }), relativePoint(point, target.box))
  return { ...target, point, ...visibility }
}

// Track the target (or its containing iframe) against each local scrollport. A panel and the page
// can scroll in opposite directions, and scrollend can move an iframe back to its starting position.
function watchAlignment(node, { block, observe }) {
  const position = el => {
    const rect = el.getBoundingClientRect()
    const y = block === 'start' ? rect.top : block === 'end' ? rect.bottom : rect.top + rect.height / 2
    return { x: rect.x, y }
  }
  const containers = [{ el: node, start: position(node) }]
  // Chromium resolves a view timeline's source to its actual scrollport, including a panel
  // around a slot in a closed shadow root where the subject's assignedSlot is null.
  for (let subject = node; ;) {
    const el = new ViewTimeline({ subject }).source
    if (!el || el === subject || el === node.ownerDocument.scrollingElement) break
    containers.push({ el, start: position(el), style: getComputedStyle(el) })
    subject = el
  }
  // A clipping wrapper can grow around an aligned target. Track its edge only on axes it can scroll.
  const allowsScroll = overflow => overflow !== 'visible' && overflow !== 'clip'
  let moved = false, shown, observer
  const check = () => {
    moved ||= containers.some(({ el, start, style }) => {
      const { x, y } = position(el)
      if (!style) return x !== start.x || y !== start.y
      return (x !== start.x && allowsScroll(style.overflowX) && el.scrollWidth > el.clientWidth) ||
        (y !== start.y && allowsScroll(style.overflowY) && el.scrollHeight > el.clientHeight)
    })
  }
  // Keep the observer live through the correction so its result includes any change in clipping.
  if (observe) {
    observer = new IntersectionObserver(entries => {
      shown = entries.at(-1).intersectionRatio > 0
    }, { threshold: [0, Number.EPSILON] })
    observer.observe(node)
  }
  // Element scroll events stay inside their shadow root, including panels around a slot.
  const roots = new Set([node.ownerDocument, ...containers.map(({ el }) => el.getRootNode())])
  for (const root of roots) root.addEventListener('scroll', check, true)
  return {
    samples: 0,
    get observed() { return shown !== undefined },
    matches(elements, scrolled) {
      return elements.length === 1 && elements[0] === node && node === scrolled && node.isConnected
    },
    correct() {
      check()
      this.scrolling = node.scrollIntoView({ behavior: 'instant', block })
      check()
    },
    finish() {
      for (const root of roots) root.removeEventListener('scroll', check, true)
      const entry = observer?.takeRecords().at(-1)
      observer?.disconnect()
      check()
      if (entry) shown = entry.intersectionRatio > 0
      return { moved, shown: observe ? shown : node.checkVisibility({ visibilityProperty: true }) }
    },
  }
}

async function checkAlignment(locator, scrolled, { element, frameElements }, block, signal, handles) {
  const watchers = []
  let moved = false, shown = true, target
  try {
    const frame = await element.ownerFrame()
    if (!frame) return null
    for (const handle of [...frameElements, element]) {
      const watcher = await handle.evaluateHandle(watchAlignment, { block, observe: handle === element })
      handles.push(watcher)
      watchers.push(watcher)
    }
    target = watchers.at(-1)
    await waitInFrame(frame, watcher => watcher.observed, target, signal)
    signal?.throwIfAborted()
    const corrected = await locator.evaluateAll((matches, [watcher, scrolled]) => {
      if (!watcher.matches(matches, scrolled)) return false
      watcher.correct()
      return true
    }, [target, scrolled])
    if (!corrected) return null
    await waitInFrame(frame, watcher => watcher.scrolling ?? true, target, signal)
    // Scroll events run before paint and intersections update afterward. The first poll is immediate.
    await waitInFrame(frame, watcher => ++watcher.samples >= 3, target, signal)
  } catch (error) {
    throw fromTimeout(error, `${locator} did not finish its scroll alignment.`, 'FLOW_TARGET_MOVED')
  } finally {
    for (const watcher of watchers) {
      const result = await watcher.evaluate(watcher => watcher.finish()).catch(() => ({ moved: true, shown: false }))
      moved ||= result.moved
      shown &&= result.shown
    }
  }
  const visible = await locator.evaluateAll((matches, [watcher, scrolled]) =>
    watcher.matches(matches, scrolled) ? scrolled.checkVisibility({ visibilityProperty: true }) : null, [target, scrolled])
  signal?.throwIfAborted()
  return visible === null ? null : { shown: shown && visible, moved }
}

// Playwright owns the polling deadline and cancellation even if Chromium stops painting a hidden iframe.
async function waitInFrame(frame, condition, arg, signal, timeout) {
  const result = await frame.waitForFunction(condition, arg, { signal, timeout })
  await result.dispose()
}

// Ask Chromium for the destination so nested panels, writing modes, scroll padding and
// scroll margins use the same alignment as the native helper. Restore before the next paint.
function prepareScroll(node, { block, duration }) {
  const elements = new Set()
  for (let target = node; target; target = target.ownerDocument.defaultView.frameElement) {
    for (const axis of ['block', 'inline']) {
      let subject = target
      for (;;) {
        const port = new ViewTimeline({ subject, axis }).source
        if (!port || port === subject) break
        elements.add(port)
        subject = port
      }
    }
    if (target.ownerDocument.scrollingElement) elements.add(target.ownerDocument.scrollingElement)
  }
  const ports = Array.from(elements, el => ({ el, x: el.scrollLeft, y: el.scrollTop }))
  // Keep styles on the owning document so an iframe replacement cannot lose its parent's settings.
  const key = Symbol.for('traceframe.scrollSnap')
  node.scrollIntoView({ behavior: 'instant', block })
  const moving = ports.filter(port => {
    port.dx = port.el.scrollLeft - port.x
    port.dy = port.el.scrollTop - port.y
    return port.dx || port.dy
  })
  for (const { el } of moving) {
    if (getComputedStyle(el).scrollSnapType === 'none') continue
    const states = el.ownerDocument[key] ??= []
    states.push({ el, value: el.style.getPropertyValue('scroll-snap-type'), priority: el.style.getPropertyPriority('scroll-snap-type') })
    el.style.setProperty('scroll-snap-type', 'none', 'important')
  }
  function seek(fraction) {
    for (const { el, x, y, dx, dy } of moving) {
      el.scrollTo({ left: x + dx * fraction, top: y + dy * fraction, behavior: 'instant' })
    }
  }
  seek(0)
  let start
  return {
    samples: 0,
    step() {
      if (!moving.length || !node.isConnected) return true
      const now = performance.now()
      start ??= now
      const t = Math.min(1, (now - start) / (duration * 1000))
      seek(t * t * (3 - 2 * t))
      return t === 1
    },
  }
}

function restoreScrollSnap() {
  const key = Symbol.for('traceframe.scrollSnap')
  const states = document[key]
  if (!states) return
  for (const { el, value, priority } of states) el.style.setProperty('scroll-snap-type', value, priority)
  delete document[key]
}

// Awaiting the scroll waits for a scrolling panel. Chromium resolves a page scroll before it stops, and a sticky target
// or iframe can stay put while its page scrolls, so also wait for every enclosing page to stop.
// `onStart` runs as soon as the scroll has been started in the page.
async function scrollIntoView(element, locator, signal, handles, block, duration, onStart) {
  signal?.throwIfAborted()
  try {
    const frameElements = []
    let frame = await element.ownerFrame()
    if (!frame) throw new TraceframeError(`Could not find the frame for ${locator}.`, { code: 'FLOW_TARGET_MISSING' })
    // An object handle stays in this document if the iframe navigates while the native scroll is pending.
    signal?.throwIfAborted()
    let pending
    if (duration > 0) {
      const owners = []
      for (let owner = frame; owner; owner = owner.parentFrame()) owners.push(owner)
      try {
        pending = await element.evaluateHandle(prepareScroll, { block, duration })
        handles.push(pending)
        onStart?.()
        await waitInFrame(frame, state => state.step(), pending, signal, Math.ceil(duration * 1000) + 5000)
      } finally {
        // A replacement iframe can disappear while its parent's panel survives.
        await Promise.all(owners.map(owner => owner.evaluate(restoreScrollSnap).catch(() => {})))
      }
    } else {
      pending = await element.evaluateHandle((node, { block, behavior }) => ({
        scrolling: node.scrollIntoView({ behavior, block }), samples: 0,
      }), { block, behavior: duration === 0 ? 'instant' : 'smooth' })
      handles.push(pending)
      onStart?.()
      await waitInFrame(frame, state => state.scrolling ?? true, pending, signal)
    }
    while (frame) {
      await waitInFrame(frame, state => {
        const position = `${scrollX},${scrollY}`
        const stopped = ++state.samples >= 3 && position === state.last
        state.last = position
        return stopped
      }, frameElements.length ? { samples: 0 } : pending, signal)
      if (!frame.parentFrame()) break
      const frameElement = await frame.frameElement()
      handles.push(frameElement)
      frameElements.push(frameElement)
      await frameElement.waitForElementState('stable', { signal })
      frame = frame.parentFrame()
    }
    // The page may replace the target while it scrolls, or remove or hide it, as a menu that closes on scroll does.
    return { ...await findScrolledTarget(locator, signal, handles), frameElements }
  } catch (error) {
    throw fromTimeout(error, `${locator} kept moving after it was scrolled into view.`, 'FLOW_TARGET_MOVED')
  }
}

function findScrolledTarget(locator, signal, handles) {
  return findTarget(locator, signal, handles, true).catch((error) => {
    throw fromTimeout(error, `${locator} disappeared when it was scrolled into view.`, 'FLOW_TARGET_MISSING')
  })
}

async function assertReceivesPointer(element, locator, point, handles, autoZoom) {
  const box = await element.boundingBox()
  if (!box || !pointInsideBox(point, box)) {
    throw new TraceframeError(`${locator} moved before the click.`, { code: 'FLOW_TARGET_MOVED' })
  }
  const hit = await element.evaluate((target, { x, y, autoZoom, box }) => {
    const rect = target.getBoundingClientRect()
    let current = target.getRootNode().elementFromPoint(rect.left + x * rect.width, rect.top + y * rect.height)
    while (current && !target.contains(current)) {
      current = current.assignedSlot ?? current.parentElement ?? current.getRootNode().host ?? null
    }
    if (!current || !autoZoom) return Boolean(current)
    // Measure before the click can remove the row. Only geometry leaves the page.
    const group = target.closest('tr, [role="row"], li, [role="listitem"]') ?? target.labels?.[0]
    const bounds = group?.getBoundingClientRect?.()
    // Screen-reader labels can occupy a single pixel or sit outside the page.
    if (!bounds || bounds.width <= 1 || bounds.height <= 1 || bounds.right <= 0 || bounds.bottom <= 0 ||
      bounds.left >= innerWidth || bounds.top >= innerHeight) return true
    // Playwright's box includes the position and scale of any enclosing frames.
    const sx = box.width / rect.width, sy = box.height / rect.height
    return { context: {
      x: box.x + (bounds.x - rect.x) * sx, y: box.y + (bounds.y - rect.y) * sy,
      width: bounds.width * sx, height: bounds.height * sy,
    } }
  }, { ...relativePoint(point, box), autoZoom, box })
  if (!hit || !(await framesReceivePointer(element, point, handles))) {
    throw new TraceframeError(`${locator} is covered at the click point. If a dialog or toast covers it, wait until it closes; if a panel clips it or a sticky header or bar covers it, call scroll() on the target first.`, { code: 'FLOW_TARGET_OBSCURED' })
  }
  return hit.context
}

async function framesReceivePointer(element, point, handles) {
  let frame = await element.ownerFrame()
  while (frame?.parentFrame()) {
    const frameElement = await frame.frameElement()
    handles.push(frameElement)
    const box = await frameElement.boundingBox()
    if (!box) return false
    const hit = await frameElement.evaluate((target, { x, y }) => {
      const rect = target.getBoundingClientRect()
      return target.getRootNode().elementFromPoint(rect.left + x * rect.width, rect.top + y * rect.height) === target
    }, relativePoint(point, box))
    if (!hit) return false
    frame = frame.parentFrame()
  }
  return true
}

function relativePoint(point, box) {
  return { x: (point.x - box.x) / box.width, y: (point.y - box.y) / box.height }
}
