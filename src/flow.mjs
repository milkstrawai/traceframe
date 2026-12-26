import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

import { subjectBox } from './captions.mjs'
import { publicMessage } from './diagnostics.mjs'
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
const characters = new Intl.Segmenter()
const pendingTimedScrolls = new WeakMap()
// A label or custom widget inside a row can have its own click action.
const CONTROLS = 'a, button, input, textarea, select, label, summary, [tabindex], [contenteditable], [onclick], ' +
  '[role]:not([role="img"], [role="presentation"], [role="none"])'

export async function loadFlow(path, viewport) {
  let module
  try {
    module = await import(pathToFileURL(path).href)
  } catch (error) {
    throw new TraceframeError(`Could not load flow: ${path}: ${publicMessage(error)}`, { code: 'INVALID_FLOW', cause: error })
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

// The pointer timeline that render.mjs draws. Clicks and drags both record dwellAt, at (press) and releasedAt.
// Only clicks have a pulse point and optional context geometry for zoom.
// Times are seconds from `clock`, the epoch milliseconds of the first video frame.
// Targets ({ at, box }) are the elements captions keep clear of. A stationary target
// is already under the pointer. A target without a box ends the one before.
// Transitions ({ start, end }) mark scrolls, page switches, drags and clicks that must stay wide.
export function createTrace(initialPointer) {
  return { initialPointer, moves: [], clicks: [], drags: [], badges: [], typing: [], targets: [], marks: [], transitions: [] }
}

function modifierKeys(modifiers) {
  if (!Array.isArray(modifiers) || modifiers.some(key => !['Shift', 'Alt', 'Control', 'Meta', 'ControlOrMeta'].includes(key))) {
    throw new TraceframeError('Use Shift, Alt, Control, Meta or ControlOrMeta as modifiers.', { code: 'INVALID_FLOW' })
  }
  const primary = process.platform === 'darwin' ? 'Meta' : 'Control'
  return [...new Set(modifiers.map(key => key === 'ControlOrMeta' ? primary : key))]
}

async function withModifiers(keyboard, modifiers, action) {
  const held = []
  try {
    for (const key of modifiers) {
      await keyboard.down(key)
      held.push(key)
    }
    return await action()
  } finally {
    for (const key of held.reverse()) await keyboard.up(key)
  }
}

function keyNames(modifiers, action) {
  const names = { Control: 'Ctrl', Meta: process.platform === 'darwin' ? 'Cmd' : 'Meta', Escape: 'Esc' }
  return [...modifiers, action].map(key => names[key] ?? (key.length === 1 ? key.toUpperCase() : key))
}

export function secondsSince(clock) {
  return (Date.now() - clock) / 1000
}

// With `narration` (narration.mjs), the helpers include say().
export function createFlowApi({ page, trace, clock, viewport, autoZoom = false, signal, narration, captions, switchTo, stats, presses }) {
  let pointer = trace.initialPointer
  const sleep = (milliseconds) => delay(milliseconds, undefined, { signal })

  const movePointer = async (point, duration, { signal: moveSignal = signal, drag = false } = {}) => {
    moveSignal?.throwIfAborted()
    const from = pointer
    const to = { x: point.x, y: point.y }
    const move = { at: secondsSince(clock), duration, from, to, progress: 0, ...(drag && { drag, samples: [] }) }

    // Each sample follows the clock, so a late sample skips ahead instead of slowing the move down.
    const total = duration * 1000
    const startedAt = performance.now()
    let elapsed = 0
    while (elapsed < total) {
      // A dragged item moves on the page itself. Aim for a move every frame, including
      // the time Chromium spent dispatching the previous one.
      const wait = drag ? Math.min(elapsed + 1000 / 60, total) - (performance.now() - startedAt)
        : Math.min(MOVE_SAMPLE_MS, total - elapsed)
      if (wait > 0) await delay(wait, undefined, { signal: moveSignal })
      moveSignal?.throwIfAborted()
      if (elapsed === 0) {
        assertBelowLimit(trace.moves, LIMITS.maxMoves, 'move')
        // Start drawing the drag when we send the first movement, just before the page paints it.
        if (drag) move.at = secondsSince(clock)
        trace.moves.push(move)
      }
      elapsed = Math.min(total, performance.now() - startedAt)
      // On cancellation, stop the original curve at the last sample sent to the browser.
      move.progress = elapsed / total
      pointer = elapsed === total ? to : easePoint(from, to, move.progress, drag)
      await page.mouse.move(pointer.x, pointer.y)
      // Record two consecutive samples at peak speed to line up the cursor with the captured item.
      if (drag && move.progress >= 0.5 && move.samples.length < 2) {
        move.samples.push({ at: secondsSince(clock), progress: move.progress })
      }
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
    let target = await findTarget(locator, moveSignal, handles)
    const at = secondsSince(clock)
    const text = name !== 'drag' && target.box.width >= 120
    const aim = await aimPoint(target, text)
    // Stay put on a label, but don't treat the empty part of a wide row as its text.
    if (pointInsideBox(pointer, aim.label ?? target.box)) {
      trace.targets.push({ at, box: target.box, stationary: true })
      return pointer
    }
    let { point } = aim
    if (!insideViewport(point, viewport)) {
      target = await reveal(target.element, locator, moveSignal, handles, text)
      trace.transitions.push({ start: at, end: secondsSince(clock) })
      if (!target.visible) throw new TraceframeError(`${locator} could not be revealed by scrolling.`, { code: 'FLOW_TARGET_OUTSIDE_VIEWPORT' })
      point = target.point
    }
    // A word cue can leave less than a full move after locating or revealing the target.
    const travel = arriveAt === undefined ? seconds : Math.min(seconds, Math.max(MOVE_SAMPLE_MS / 1000, arriveAt - secondsSince(clock)))
    await movePointer(point, travel, { signal: moveSignal })
    const after = await locator.boundingBox({ signal: moveSignal })
    if (!after || !pointInsideBox(point, after)) {
      // The locator follows navigation, the original handle does not. If it is
      // stale, let approach() re-aim. An ordinary moving hover still fails.
      if (name === 'hover' && after && !await target.element.evaluate(node => node.isConnected)) {
        throw new TraceframeError(`${locator} was replaced while the pointer was arriving.`, { code: 'FLOW_TARGET_REPLACED' })
      }
      throw new TraceframeError(`${locator} moved while the pointer was arriving.`, { code: 'FLOW_TARGET_MOVED' })
    }
    trace.targets.push({ at, box: after })
    return point
  }

  // A navigation can land between finding a target and using it. Re-aim once, including
  // for spoken cues, but never repeat a press or any part of a drag after mouse-down.
  async function approach(action, lineSignal, press = false) {
    try {
      return await action()
    } catch (error) {
      if (!(press && error.code === 'FLOW_TARGET_MOVED') && !replacedTarget(error)) throw error
      signal?.throwIfAborted()
      lineSignal?.throwIfAborted()
      return action()
    }
  }

  // Reject bad arguments before approaching the source. That approach can scroll the page,
  // so measure a destination locator only once the pointer is ready to press.
  function dragDestination(to) {
    if (typeof to?.elementHandle === 'function') {
      checkPage(to)
      return { locator: to }
    }
    const { x, y } = to ?? {}
    if (Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < viewport.width && y < viewport.height) {
      return { point: { x, y } }
    }
    throw new TraceframeError('drag requires a destination locator or an { x, y } point inside the viewport.', { code: 'INVALID_FLOW' })
  }

  async function dropTarget(to, handles) {
    const target = await findTarget(to, signal, handles)
    const { point } = await aimPoint(target, false)
    if (!insideViewport(point, viewport)) {
      throw new TraceframeError('The drop target’s center is outside the viewport. Bring it into view with the source or pass a visible { x, y } point.', { code: 'FLOW_TARGET_OUTSIDE_VIEWPORT' })
    }
    await assertReceivesPointer(target.element, to, point, handles)
    return { point, box: target.box }
  }

  async function readyToPress(handles, locator, name, { duration, dwell, to, zoom, modifiers, clickCount }, line) {
    const pause = durationSeconds(dwell ?? DWELL_SECONDS, `${name} dwell`, { allowZero: true })
    const destination = name === 'drag' ? dragDestination(to) : undefined
    async function preparePress() {
      const point = await moveTo(locator, duration, name, handles)
      const dwellAt = secondsSince(clock)
      await sleep(pause * 1000)
      await line?.beforePress?.()
      // Hold on to this element: a control may rename or hide itself once it is pressed.
      const element = await locator.elementHandle({ signal })
      handles.push(element)
      await element.waitForElementState('enabled', { signal }).catch((error) => {
        throw fromTimeout(error, `${locator} stayed disabled.`, 'FLOW_TARGET_DISABLED')
      })
      const drop = destination?.locator ? await dropTarget(destination.locator, handles) : destination
      const { context, box } = await assertReceivesPointer(element, locator, point, handles, { autoZoom: autoZoom && zoom !== false && !drop })
      // A modifier or first click can put a different control inside the very same row.
      let sameReceiver
      if (modifiers?.length || clickCount === 2) {
        sameReceiver = await element.evaluateHandle(watchReceiver, { ...relativePoint(point, box), controls: CONTROLS })
        handles.push(sameReceiver)
      }
      return { point, element, context, sameReceiver, dwellAt, drop }
    }
    return approach(preparePress, line?.signal, true)
  }

  // A modified click or shortcut is still in progress until all its keys are up.
  async function trackPress(press) {
    presses?.add(press)
    try { return await press } finally { presses?.delete(press) }
  }

  async function holdButton(action, { dragWatcher, ...options } = {}) {
    const { mouse } = page
    const at = secondsSince(clock)
    signal?.throwIfAborted()
    await mouse.down(options)
    let releasedAt
    try {
      await sleep(PRESS_HOLD_MS)
      await action()
    } catch (error) {
      // Mouse-up commits a native drop. For a pointer-only drag, Escape could close a dialog.
      if (dragWatcher && await dragWatcher.evaluate(w => w.native()).catch(() => false)) await page.keyboard.press('Escape')
      throw error
    } finally {
      releasedAt = secondsSince(clock)
      await mouse.up(options)
    }
    return { at, releasedAt }
  }

  // say() waits for the spoken word after the dwell, and can cancel up to the press.
  const clickTarget = withHandles(async (handles, locator, options = {}, line = {}) => {
    const { button = 'left', clickCount = 1, modifiers = [], zoom } = options
    if (!['left', 'right'].includes(button) || ![1, 2].includes(clickCount) || (button === 'right' && clickCount === 2) ||
      (zoom !== undefined && zoom !== false)) {
      throw new TraceframeError('Use a left, double left or right click, with optional zoom: false.', { code: 'INVALID_FLOW' })
    }
    const keys = modifierKeys(modifiers)
    assertBelowLimit(trace.clicks, LIMITS.maxClicks, 'click', clickCount)
    const { point, element, context, sameReceiver, dwellAt } = await readyToPress(handles, locator, 'click', options, line)
    line.signal?.throwIfAborted()
    async function checkPressed() {
      // A press style such as :active { scale: 0.95 } can shrink the target out from under a pointer near its edge.
      // A target that disappears when pressed, such as an option that closes its list, has already taken the press.
      const pressed = await element.boundingBox()
      if (pressed && !pointInsideBox(point, pressed)) {
        throw new TraceframeError(`${locator} moved away from the pointer when pressed. Click nearer its center.`, { code: 'FLOW_TARGET_MOVED' })
      }
    }
    async function sendPress(count, start) {
      if (keys.length || count === 2) {
        await assertReceivesPointer(element, locator, point, handles, { sameReceiver })
        if (!await element.isEnabled()) {
          throw new TraceframeError(`${locator} became disabled before the press.`, { code: 'FLOW_TARGET_DISABLED' })
        }
      }
      // A concurrent narration action can switch tabs or move the mouse.
      line.signal?.throwIfAborted()
      checkPage(locator)
      if (pointer.x !== point.x || pointer.y !== point.y) {
        throw new TraceframeError('The pointer moved before the press.', { code: 'FLOW_TARGET_MOVED' })
      }
      const press = await holdButton(checkPressed, { button, clickCount: count })
      trace.clicks.push({ dwellAt: start, ...press, point, ...(count === 1 && context && { context }) })
      if (zoom === false) trace.transitions.push({ start, end: press.releasedAt })
      return press
    }
    const at = await trackPress(withModifiers(page.keyboard, keys, async () => {
      const first = await sendPress(1, dwellAt)
      if (clickCount === 2) {
        await delay(80, undefined, { signal: line.signal ?? signal })
        await sendPress(2, first.releasedAt)
      }
      return first.at
    }))
    const action = button === 'right' ? 'Right-click' : clickCount === 2 ? 'Double-click' : 'Click'
    if (keys.length || action !== 'Click') trace.badges.push({ at, keys: keyNames(keys, action) })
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
      await approach(() => moveTo(locator, options.duration, 'hover', handles))
    }),
    async click(locator, options) {
      await clickTarget(locator, options)
    },
    async press(shortcut) {
      // A final plus is itself a key, as in Control++.
      const parts = typeof shortcut === 'string' ? shortcut.split(/\+(?!$)/) : []
      const key = parts.pop()
      const keys = modifierKeys(parts)
      // Only display explicit commands. Never listen to the page's keyboard or capture typed text.
      if (!key || !(/^(Enter|Escape|Tab|Space|Backspace|Delete|Home|End|PageUp|PageDown|Arrow(Left|Right|Up|Down)|F([1-9]|1[0-2]))$/.test(key)
        || (keys.length && /^[!-~]$/.test(key)))) {
        throw new TraceframeError('press() needs a shortcut such as Control+k or a command key such as Escape. Use type() for text.', { code: 'INVALID_FLOW' })
      }
      signal?.throwIfAborted()
      await trackPress(withModifiers(page.keyboard, keys, async () => {
        signal?.throwIfAborted()
        const at = secondsSince(clock)
        // Playwright sends the supplied character verbatim, even with Shift down.
        const letter = keys.includes('Shift') ? key.toUpperCase() : key.toLowerCase()
        await page.keyboard.press(key.length === 1 ? letter : key)
        trace.badges.push({ at, keys: keyNames(keys, key), keyboard: true })
      }))
    },
    type: withHandles(async (handles, locator, text, { delay = 80 } = {}) => {
      if (typeof locator?.elementHandle !== 'function' || typeof text !== 'string' ||
        !Number.isFinite(delay) || delay < 0 || delay > LIMITS.maxActionDuration * 1000) {
        throw new TraceframeError('type() needs a field locator, text and an optional delay in milliseconds from 0 to 30000.', { code: 'INVALID_FLOW' })
      }
      signal?.throwIfAborted()
      checkPage(locator)
      if (!text) return
      await locator.waitFor({ signal }).catch((error) => {
        throw fromTimeout(error, `${locator} did not become visible for typing.`, 'FLOW_TARGET_MISSING')
      })
      const field = await locator.elementHandle({ signal })
      handles.push(field)
      await field.waitForElementState('editable', { signal }).catch((error) => {
        throw fromTimeout(error, `${locator} stayed disabled or read-only.`, 'FLOW_TARGET_DISABLED')
      })
      // A password field can reveal itself on focus or during typing.
      let silent = !delay || (await field.evaluate(typingState)).password
      signal?.throwIfAborted()
      checkPage(locator)
      await field.focus()
      for (const { segment, index } of characters.segment(text.replaceAll('\r\n', '\n'))) {
        if (index && delay) await sleep(delay)
        const state = await field.evaluate(typingState).catch(() => null)
        if (!state?.focused || !state.editable) {
          throw new TraceframeError('The typing target is no longer focused or editable.', { code: 'FLOW_TARGET_MOVED' })
        }
        silent ||= state.password
        signal?.throwIfAborted()
        checkPage(locator)
        // Playwright splits multi-code-point characters across input events.
        if (segment.length > 1) await page.keyboard.insertText(segment)
        else await page.keyboard.type(segment)
        // Limit rapid bursts to one tap every 40 ms. Keep times only.
        const at = secondsSince(clock)
        if (silent || at - (trace.typing.at(-1) ?? -Infinity) < 0.04) continue
        // A key can redirect focus to a password field or submit the form.
        const after = await field.evaluate(typingState).catch(() => null)
        silent = Boolean(after?.password)
        if (after?.focused && !silent) trace.typing.push(at)
      }
      // Give the last character a chance to paint, even with no post-roll.
      await sleep(PRESS_HOLD_MS)
    }),
    drag: withHandles(async (handles, from, to, { duration = 0.8, dwell } = {}) => {
      if (typeof from?.elementHandle !== 'function') {
        throw new TraceframeError('drag requires a source locator.', { code: 'INVALID_FLOW' })
      }
      const seconds = durationSeconds(duration, 'drag duration')
      const start = secondsSince(clock)
      const { point, element, dwellAt, drop } = await readyToPress(handles, from, 'drag', { dwell, to })
      if (point.x === drop.point.x && point.y === drop.point.y) {
        throw new TraceframeError('The drag source and destination must be different points.', { code: 'INVALID_FLOW' })
      }
      assertBelowLimit(trace.moves, LIMITS.maxMoves, 'move')
      const watcher = await element.evaluateHandle(watchDrag)
      handles.push(watcher)
      try {
        const timing = await trackPress(holdButton(async () => {
          trace.targets.push({ at: secondsSince(clock), box: drop.box })
          await movePointer(drop.point, seconds, { drag: true })
          await sleep(PRESS_HOLD_MS)
        }, { dragWatcher: watcher }))
        trace.drags.push({ dwellAt, ...timing })
      } finally {
        await watcher.evaluate(w => w.stop()).catch(() => {})
      }
      // Capture the release repaint even when the flow ends here with no post-roll.
      await sleep(PRESS_HOLD_MS)
      trace.transitions.push({ start, end: secondsSince(clock) })
    }),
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
      const box = position ? undefined : await subjectBox(avoid, 'avoid', signal, checkPage)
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
      clock, signal, click: clickTarget, captions, checkPage,
      point: withHandles((handles, locator, arriveAt, signal) =>
        approach(() => moveTo(locator, undefined, 'hover', handles, { arriveAt, signal }), signal)),
    }) ?? (async () => {
      throw new TraceframeError('say() needs voice: export voice = true from the flow file, or pass voice: true to recordPage.', { code: 'INVALID_FLOW' })
    }),
  }
}

// Typing sounds follow scripted keystrokes, including in editors that handle
// the keys themselves. Never inspect a field's value or listen to page input.
function typingState(field) {
  return {
    focused: field.matches(':focus') && !field.shadowRoot?.activeElement,
    editable: field.matches(':read-write, [role="textbox"], [role="searchbox"]') &&
      !field.readOnly && !field.matches('[aria-readonly="true"], [aria-disabled="true"]'),
    password: field.type === 'password' || field.matches('[autocomplete~="current-password" i], [autocomplete~="new-password" i]'),
  }
}

// Runs in the source frame from just before mouse-down through mouse-up.
function watchDrag(node) {
  const view = node.ownerDocument.defaultView
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  let start
  view.addEventListener('dragstart', event => { start = event }, options)
  // Capture can send the release click to a card instead of its handle. Leave scripted clicks alone.
  // Setting clickCount to zero instead breaks widgets that need mousedown.detail === 1.
  view.addEventListener('click', event => {
    if (event.isTrusted && event.pointerType === 'mouse') {
      event.preventDefault()
      event.stopImmediatePropagation()
    }
  }, options)
  return { native: () => start?.isTrusted && !start.defaultPrevented, stop: () => controller.abort() }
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

// Playwright reports a stale handle differently depending on which operation met the new document.
function replacedTarget(error) {
  if (error?.code === 'FLOW_TARGET_REPLACED') return true
  const message = error?.message ?? ''
  return /^[\w.]+: (?:Execution context was destroyed|Element is not attached to the DOM|Protocol error \(DOM\.describeNode\): Cannot find context with specified id)/.test(message)
    || /^[\w.]+: (?:JSHandles can be evaluated only in the context they were created|Unable to adopt element handle from a different document)/.test(message)
    || /^[\w.]+: Frame (?:was|has been) detached\b/i.test(message)
}

// Playwright reports a wait that ran out of time as a TimeoutError; name what the flow was waiting for instead.
function fromTimeout(error, message, code) {
  return error?.name === 'TimeoutError' ? new TraceframeError(message, { code, cause: error }) : error
}

function assertBelowLimit(events, limit, type, count = 1) {
  if (events.length + count > limit) {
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
async function aimPoint({ element, box }, text) {
  const offset = await element.evaluate((target, controls) => {
    const bounds = target.getBoundingClientRect()
    const first = target.getClientRects()[0] ?? bounds
    const x = first.left + first.width / 2, y = first.top + first.height / 2
    // A heading or cell can span the whole page. Use the ink of its first visible
    // label when the usual aim lands in whitespace. Keep complex controls centered.
    let label
    if (controls && target instanceof HTMLElement && !target.isContentEditable &&
      !target.matches('input, textarea, select, [role="slider"]') && !target.querySelector(controls)) {
      const root = target.getRootNode()
      const center = root.elementFromPoint(x, y)
      const walker = document.createTreeWalker(target, NodeFilter.SHOW_TEXT)
      const range = document.createRange()
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        let parent = node.parentElement
        if (!node.data.trim() || parent.closest('[aria-hidden="true"], svg')) continue
        while (parent !== target && getComputedStyle(parent).display === 'contents') parent = parent.parentElement
        if (!parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
        range.setStart(node, node.data.search(/\S/))
        range.setEnd(node, node.data.trimEnd().length)
        const rect = range.getClientRects()[0]
        if (!rect) continue
        // A text range includes the part hidden by an ellipsis. Check that the
        // visible part can actually receive the pointer before leaving the center.
        const boxes = [bounds, rect]
        for (let el = parent; el !== target; el = el.parentElement) {
          if (el === parent || getComputedStyle(el).overflow !== 'visible') boxes.push(el.getBoundingClientRect())
        }
        const left = Math.max(...boxes.map(b => b.left)), right = Math.min(...boxes.map(b => b.right))
        const top = Math.max(...boxes.map(b => b.top)), bottom = Math.min(...boxes.map(b => b.bottom))
        if (right - left < 2 || bottom - top < 2) continue
        const hit = root.elementFromPoint((left + right) / 2, (top + bottom) / 2)
        if (!parent.contains(hit)) continue
        // Keep an existing hit on a different column, chart or list item.
        if (center?.contains(node) && (x < left - 12 || x > right + 12 || y < top - 12 || y > bottom + 12)) {
          label = { x: (left - bounds.x) / bounds.width, y: (top - bounds.y) / bounds.height,
            width: (right - left) / bounds.width, height: (bottom - top) / bounds.height }
        }
        break
      }
    }
    // As fractions of the element's size, because a scaled iframe makes the page box a different size than the element's own.
    return { x: (x - bounds.left) / bounds.width, y: (y - bounds.top) / bounds.height, label }
  }, text && CONTROLS)
  if (offset.label) {
    const label = { x: box.x + offset.label.x * box.width, y: box.y + offset.label.y * box.height,
      width: box.width * offset.label.width, height: box.height * offset.label.height }
    return { label, point: { x: label.x + label.width / 2, y: label.y + label.height / 2 } }
  }
  return { point: { x: box.x + offset.x * box.width, y: box.y + offset.y * box.height } }
}

async function reveal(element, locator, signal, handles, text) {
  // Content loading above a pointer target can push its aim point out of view again.
  const first = await scrollAndObserve(element, locator, signal, handles, 'center', text)
  return first.visible ? first : scrollAndObserve(first.element, locator, signal, handles, 'center', text)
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
      if (!(element && !frame) && !frame?.isDetached() && !replacedTarget(error)) throw error
    }
  }
  signal?.throwIfAborted()
  throw new TraceframeError(`${locator} kept changing while it was scrolled into view.`, { code: 'FLOW_TARGET_MOVED' })
}

async function scrollAndObserve(element, locator, signal, handles, block, text) {
  const target = await scrollIntoView(element, locator, signal, handles, block)
  const { point } = await aimPoint(target, text)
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

// The same shadow host may expose a different inner button after a press.
function watchReceiver(target, { x, y, controls }) {
  const rect = target.getBoundingClientRect()
  function receiverAt(x, y) {
    let hit = target.getRootNode().elementFromPoint(x, y)
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y)
      if (!inner || inner === hit) break
      hit = inner
    }
    // A button can repaint its label. Its role may be on the shadow host.
    for (let node = hit; node; node = node.assignedSlot ?? node.parentElement ?? node.getRootNode().host) {
      if (node.matches(controls)) return node
      if (node === target) break
    }
    return hit
  }
  const first = receiverAt(rect.left + x * rect.width, rect.top + y * rect.height)
  return (x, y) => receiverAt(x, y) === first
}

async function assertReceivesPointer(element, locator, point, handles, { autoZoom, sameReceiver } = {}) {
  const box = await element.boundingBox()
  if (!box || !pointInsideBox(point, box)) {
    throw new TraceframeError(`${locator} moved before the press.`, { code: 'FLOW_TARGET_MOVED' })
  }
  // Check the target last. Its frame can survive a navigation with a new document.
  const hit = await framesReceivePointer(element, point, handles) && await element.evaluate((target, { x, y, autoZoom, box, sameReceiver }) => {
    const rect = target.getBoundingClientRect()
    const px = rect.left + x * rect.width, py = rect.top + y * rect.height
    if (sameReceiver && !sameReceiver(px, py)) return false
    let current = target.getRootNode().elementFromPoint(px, py)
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
  }, { ...relativePoint(point, box), autoZoom, box, sameReceiver })
  if (!hit) {
    if (sameReceiver) throw new TraceframeError(`The control under the pointer changed before pressing ${locator}.`, { code: 'FLOW_TARGET_OBSCURED' })
    throw new TraceframeError(`${locator} is covered at the pointer location. If a dialog or toast covers it, wait until it closes. If a panel clips it or a sticky header or bar covers it, call scroll() on the target first.`, { code: 'FLOW_TARGET_OBSCURED' })
  }
  return { context: hit.context, box }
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
