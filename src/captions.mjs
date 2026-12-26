import { join } from 'node:path'
import { launchDrawingBrowser } from './browser.mjs'
import { raceAbort } from './deadline.mjs'
import { describeLocator } from './diagnostics.mjs'
import { easePoint } from './easing.mjs'
import { TraceframeError } from './errors.mjs'
import { changedArea } from './page-changes.mjs'

// Draw at the bottom of the viewport with room for the shadow at either caption position.
const CAPTION_PAGE = `<!doctype html><style>
body { margin: 0; background: transparent }
#bar { position: fixed; left: 24px; right: 24px; bottom: 32px; display: flex; justify-content: center }
#caption { max-width: 720px; max-height: calc(100vh - 88px); overflow: hidden; padding: 12px 20px; border-radius: 10px;
  background: #18181b; color: #fff; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.16); font: 500 20px/1.45 system-ui, sans-serif;
  text-align: center; text-wrap: balance; overflow-wrap: anywhere }
#caption.keys { display: flex; align-items: center; justify-content: center; flex-wrap: wrap; gap: .4em;
  padding: .4em; background: #18181bf5; border-radius: .7em; font-weight: 600 }
kbd { padding: .12em .5em; border-radius: .35em; color: #18181b; background: #fff;
  box-shadow: inset 0 -2px #d4d4d8; font: inherit }
</style><div id="bar"><div id="caption" dir="auto"></div></div>`
// Room around each caption image for its shadow, in CSS pixels.
const SHADOW = 24
// Clear space kept around the element in use and around the pointer, in CSS pixels.
const TARGET_MARGIN = 12
const POINTER_MARGIN = 8
// The arrow in assets/cursor.svg, below and to the right of its tip.
const POINTER_SIZE = { width: 16, height: 20 }
const STEP = 1 / 30
// How much more of what changed on the page one position must cover than the other to decide it, in 8-pixel cells: a
// few words of text, more than a blinking caret and a small spinner together.
const CHANGED_CELLS = 32

// Saves each caption as a PNG with room for its shadow. Returns each caption's box at the bottom and where its image
// starts, in CSS pixels.
export async function drawCaptions(browser, { texts, viewport, scale, paths, signal }) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: scale })
  async function draw() {
    const page = await context.newPage()
    await page.setContent(CAPTION_PAGE)
    const caption = page.locator('#caption')
    const drawn = []
    for (const [index, text] of texts.entries()) {
      const whole = await caption.evaluate((element, text) => {
        element.classList.toggle('keys', Array.isArray(text))
        if (Array.isArray(text)) {
          element.replaceChildren()
          for (const key of text) {
            if (element.childElementCount) element.append('+')
            const cap = document.createElement('kbd')
            cap.textContent = key
            element.append(cap)
          }
        } else element.textContent = text
        element.style.fontSize = ''
        // Text too long for the viewport gets smaller, down to a readable size, rather than cut off.
        for (let size = 19; element.scrollHeight > element.clientHeight && size >= 8; size--) element.style.fontSize = `${size}px`
        return element.scrollHeight <= element.clientHeight
      }, text)
      if (!whole) {
        throw new TraceframeError(`This text is too long to caption at this viewport size: "${text.slice(0, 60)}…". Split it into shorter captions.`, { code: 'INVALID_FLOW' })
      }
      const box = await caption.boundingBox()
      const image = { x: box.x - SHADOW, y: box.y - SHADOW }
      await page.screenshot({ path: paths[index], omitBackground: true, clip: { ...image, width: box.width + 2 * SHADOW, height: box.height + 2 * SHADOW } })
      drawn.push({ box, image })
    }
    return drawn
  }
  try {
    signal?.throwIfAborted()
    return await (signal ? raceAbort(draw(), signal) : draw())
  } finally {
    await context.close()
  }
}

// Where a caption's box goes: its top edge. `position` ('top' or 'bottom') fixes it. Otherwise the caption stays at
// the bottom unless the top would cover less of, in turn: `avoid`; what changed on the page while it shows, such as a
// menu that opened or a result that appeared; what changed in the seconds before (`changed`, from page-changes.mjs);
// or the element in use or the moving pointer. An element is in use from when the pointer sets off for it until it
// sets off elsewhere or the page scrolls; a resting pointer is on it or of no interest. The top keeps the bottom's
// distance from the edge.
export function captionY({ start, end, box, position, avoid, changed }, trace, viewport) {
  const top = { ...box, y: viewport.height - box.y - box.height }
  if (!position && avoid) {
    const bottomArea = overlapArea(box, grow(avoid, TARGET_MARGIN))
    const topArea = overlapArea(top, grow(avoid, TARGET_MARGIN))
    if (bottomArea !== topArea) position = bottomArea < topArea ? 'bottom' : 'top'
  }
  for (const grid of [changed?.during, changed?.before]) {
    if (position || !grid) continue
    const bottomArea = changedArea(grow(box, TARGET_MARGIN), grid), topArea = changedArea(grow(top, TARGET_MARGIN), grid)
    if (Math.abs(bottomArea - topArea) >= CHANGED_CELLS) position = bottomArea < topArea ? 'bottom' : 'top'
  }
  position ??= coverage(top, start, end, trace) < coverage(box, start, end, trace) ? 'top' : 'bottom'
  return position === 'top' ? top.y : box.y
}

// How much a caption at `rect` would cover: each element in use counts more than any time over the pointer.
function coverage(rect, start, end, trace, includeRest = false) {
  const elements = new Set()
  let pointerSeconds = 0
  for (let time = start; time < end; time += STEP) {
    const target = trace.targets.findLast((target) => target.at <= time)
    if (target?.box && overlaps(rect, grow(target.box, TARGET_MARGIN))) elements.add(target)
    const move = trace.moves.findLast((move) => move.at <= time)
    if (includeRest || (move && time <= move.at + move.duration * (move.progress ?? 1))) {
      const pointer = move
        ? easePoint(move.from, move.to, Math.min((time - move.at) / move.duration, move.progress ?? 1), move.drag)
        : trace.initialPointer
      if (overlaps(rect, grow({ ...pointer, ...POINTER_SIZE }, POINTER_MARGIN))) pointerSeconds += STEP
    }
  }
  return elements.size * 100 + pointerSeconds
}

function grow({ x, y, width, height }, margin) {
  return { x: x - margin, y: y - margin, width: width + 2 * margin, height: height + 2 * margin }
}

function overlaps(a, b) {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

function overlapArea(a, b) {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x))
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))
  return width * height
}

export async function subjectBox(locator, option, signal, checkPage) {
  if (locator === undefined) return undefined
  if (typeof locator?.boundingBox !== 'function') throw new TraceframeError(`${option} must be a locator.`, { code: 'INVALID_FLOW' })
  checkPage?.(locator)
  let cause
  try {
    // Let Playwright wait for a result that appears shortly after the preceding action.
    const box = await locator.boundingBox({ signal })
    if (box) return box
  } catch (error) {
    if (error?.name !== 'TimeoutError') throw error
    cause = error
  }
  throw new TraceframeError(`${option} needs a visible element. Wait for ${describeLocator(locator)} before this line starts or use ${option} on a later line.`,
    { code: 'FLOW_TARGET_MISSING', cause })
}

// `changes(intervals)` gives where the page changed for each, as pageChanges does (page-changes.mjs).
export async function renderLabels({ labels, draw, changes, directory, prefix, viewport, scale, trace, signal }) {
  const paths = labels.map((_, index) => join(directory, prefix + '-' + index + '.png'))
  const drawing = draw({ texts: labels.map(label => label.captionText ?? label.text), viewport, scale, paths })
  const drawn = await (signal ? raceAbort(drawing, signal) : drawing)
  const changed = await changes(labels.map(({ start, end, position }) => position ? undefined : { start, end }))
  return labels.map(({ start, end, position, avoid }, index) => {
    const { box, image } = drawn[index]
    const y = captionY({ start, end, box, position, avoid, changed: changed[index] }, trace, viewport)
    // Keep the same clearance around the caption during a camera move.
    return { path: paths[index], start, end, box: grow({ ...box, y }, TARGET_MARGIN), avoid,
      x: Math.round(image.x * scale), y: Math.round((image.y + y - box.y) * scale) }
  })
}

// Give captions first choice of position. Prefer a spot clear of the response
// (such as a save confirmation) and the pointer, even when it is resting.
async function renderBadges(badges, captions, draw, { directory, viewport, scale, trace, changes }) {
  const paths = badges.map((_, i) => join(directory, `command-${i}.png`))
  const drawn = await draw({ texts: badges.map(b => b.keys), paths, viewport, scale })
  const changed = await changes(badges)
  return badges.flatMap(({ start, end }, i) => {
    const { box } = drawn[i]
    const active = captions.filter(c => c.start < end && start < c.end)
    const positions = [box, { ...box, y: viewport.height - box.y - box.height }].flatMap(b =>
      [b, { ...b, x: viewport.width - b.width - SHADOW }, { ...b, x: SHADOW }])
    const grid = changed[i]?.during
    const candidates = []
    for (const rect of positions) {
      const padded = grow(rect, TARGET_MARGIN)
      if (active.some(c => overlaps(padded, c.box) || (c.avoid && overlaps(padded, c.avoid)))) continue
      const change = grid ? Math.round(changedArea(padded, grid) / CHANGED_CELLS) : 0
      candidates.push({ rect, padded, change, cost: coverage(rect, start, end, trace, true) })
    }
    if (!candidates.length) return []
    const [{ rect, padded }] = candidates.sort((a, b) => a.change - b.change || a.cost - b.cost)
    return { start, end, command: true, path: paths[i], box: padded,
      x: Math.round((rect.x - SHADOW) * scale), y: Math.round((rect.y - SHADOW) * scale) }
  })
}

export async function silentOverlays(labels, { signal, spoken = [], focus = [], ...options }, borrowedBrowser, executablePath) {
  // A double-click can finish after a later shortcut. The final export trims
  // the last badge, including any extra frames for the mouse or keyboard sound.
  const badges = []
  for (const { at, keys } of options.trace.badges.toSorted((a, b) => a.at - b.at)) {
    const last = badges.at(-1)
    const start = Math.max(0, at)
    if (last && last.end >= start) {
      // Repeated arrow presses need just one image and overlay.
      if (last.keys.join(' ') === keys.join(' ')) {
        last.end = start + 1.4
        continue
      }
      last.end = start
      if (last.start === start) badges.pop()
    }
    badges.push({ start, end: start + 1.4, keys })
  }
  if (!labels.length && !badges.length) return []
  const browser = borrowedBrowser ?? await launchDrawingBrowser(executablePath, signal)
  try {
    signal?.throwIfAborted()
    const draw = args => drawCaptions(browser, { ...args, signal })
    const silent = labels.length ? await renderLabels({ ...options, labels, prefix: 'silent-caption', draw, signal }) : []
    if (badges.length) silent.push(...await renderBadges(badges, [...spoken, ...silent, ...focus], draw, options))
    return silent
  } finally {
    if (!borrowedBrowser) await browser.close()
  }
}
