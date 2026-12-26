import { easePoint } from './easing.mjs'
import { WIDE_CURSOR, WIDE_HOTSPOT } from './cursor.mjs'
import { sum } from './ffmpeg.mjs'
import { CELL, changedBounds } from './page-changes.mjs'

// In seconds. Most of the approach happens before the press. Let the last
// few percent settle while the result appears, then pause before pulling back.
const LEAD = 0.75, ENTER = 1.25, HOLD = 1, EXIT = 1, REST = 0.6
const MIN_FOCUS = ENTER + 0.35

// Fractions of the viewport. Keep some context, and skip a zoom below 1.25×.
const MIN_CROP = 1 / 1.8, MAX_CROP = 1 / 1.25, MARGIN = 0.08

// The trace and caption boxes use CSS pixels. Each shot gives its approach,
// hold and return in seconds, with x, y and crop size as viewport fractions.
export async function planZooms({ trace, viewport, captions, changes, postRoll, fps = 60, focus = [], autoZoom = true }) {
  const duration = trace.end + postRoll
  // Give a comparison one steady frame, even across consecutive lines. If all
  // subjects don't fit together, keep the overview for the whole explanation.
  const groups = []
  for (const { start, end, box } of focus) {
    const last = groups.at(-1)
    const interrupted = last && trace.transitions.some(t => t.start < start && t.end > last.start)
    if (last && !interrupted && start < last.end + EXIT + REST) {
      last.end = Math.max(last.end, end)
      last.subjects.push(box)
    } else groups.push({ start, end, subjects: [box] })
  }
  const zooms = []
  const presses = trace.clicks.concat(trace.badges.filter(b => b.keyboard)).sort((a, b) => a.at - b.at)
  const starts = trace.moves.concat(presses).map(a => a.dwellAt ?? a.at).sort((a, b) => a - b)
  for (const [i, group] of groups.entries()) {
    const { start, subjects } = group
    // When the next action follows a line immediately, start easing out
    // during its last words. Never rush the return or cross a transition.
    const next = (groups[i + 1]?.start ?? Infinity) - REST
    const nextAction = starts.find(at => at >= group.end)
    const transition = Math.min(...trace.transitions.filter(t => t.end > start).map(t => t.start))
    const boundary = Math.min(next, nextAction ?? Infinity, transition)
    if (start + ENTER > duration || transition < group.end || boundary < start + MIN_FOCUS + EXIT) continue
    const end = Math.min(Math.max(start + MIN_FOCUS, group.end) + EXIT, boundary)
    const shot = { start, end }
    if (subjects.some(b => b.x < 0 || b.y < 0 || b.x + b.width > viewport.width || b.y + b.height > viewport.height)) continue
    const labels = captions.filter(c => overlapsZoom(shot, c))
    const moves = trace.moves.filter(m => m.at + m.duration > start && m.at < end)
    subjects.push(...moves.map(m => m.to), ...labels.filter(l => l.start < group.end).map(l => l.avoid))
    // A click or shortcut can open a panel far from the subject.
    const actions = presses.filter(a => a.at >= start && a.at < end)
    if (actions.length) {
      const results = await changes(actions.map(({ at }, i) => ({ start: at, end: actions[i + 1]?.at ?? end })))
      actions.forEach((a, i) => subjects.push(a.point, changedBounds(results[i]?.during)))
    }
    const crop = frameSubjects(subjects.filter(Boolean), viewport, labels)
    if (!crop) continue
    const leave = end > duration ? end : end - EXIT
    const zoom = { ...crop, start, settle: start + ENTER, leave, end: leave + EXIT, focus: true }
    // A cursor parked elsewhere can enter the shot for the first word cue.
    // From that cue on, check the entire path, including the return to wide.
    const checkFrom = moves.length ? moves[0].at + moves[0].duration : start
    if (keepsPointerVisible(zoom, moves, viewport, labels, fps, checkFrom)) zooms.push(zoom)
  }
  if (!autoZoom) return zooms
  // Reserve a comparison even when it needs the full screen. Only actual
  // camera moves need extra time to settle between shots.
  const rest = zooms.map(z => ({ start: z.start - REST, end: z.end + REST }))
  const clicks = await clickZooms({ trace, viewport, captions, changes, duration, fps, transitions: trace.transitions.concat(groups, rest) })
  return zooms.concat(clicks).sort((a, b) => a.start - b.start)
}

async function clickZooms({ trace, viewport, captions, changes, duration, fps, transitions }) {
  const candidates = []
  for (const [i, { at }] of trace.clicks.entries()) {
    const previous = candidates.at(-1)
    const prior = trace.clicks[i - 1]
    const start = at - LEAD, end = at + HOLD + EXIT
    if (start < 0) continue
    // A press too close to a scroll or page switch stays wide. It
    // should only cancel an earlier shot if that shot includes the press.
    if (transitions.some(t => overlapsZoom({ start, end }, t))) {
      if (previous && at < previous.end) candidates.pop()
      continue
    }
    const separated = previous && transitions.some(t => t.start >= previous.end && t.start < start)
    if (previous && !separated && start < previous.end + REST) previous.end = end
    else if (!prior || start >= prior.at + 0.5) candidates.push({ start, end })
  }
  if (!candidates.length) return []

  // Sample each click separately. A menu may open and close again within a single shot.
  // Include the entire gap to the next press so delayed confirmations count too.
  const responses = await changes(trace.clicks.map(({ at }, i) => {
    const shot = candidates.find(({ start, end }) => at >= start && at < end)
    if (shot) return { start: at, end: Math.min(shot.end, trace.clicks[i + 1]?.at ?? duration) }
  }), { includeFrame: true })
  const zooms = []
  for (const shot of candidates) {
    const inside = ({ at }) => at >= shot.start && at < shot.end
    const actions = []
    for (const [i, click] of trace.clicks.entries()) {
      if (!inside(click)) continue
      const { frame, during } = responses[i] ?? {}
      const result = changedBounds(during)
      const target = trace.targets.findLast(target => target.at <= click.at)?.box
      const panel = result && result.height >= viewport.height / 5 && result.width <= viewport.width * MIN_CROP
      const surroundings = frame && !panel && visualContext(frame, click.point)
      actions.push({ ...click, target, surroundings, result, panel, during })
    }
    const labels = captions.filter(label => overlapsZoom(shot, label))
    const cues = [...trace.targets.filter(inside), ...trace.moves.filter(inside)]
    const subjects = actions.flatMap(a => [a.point, a.target, a.context, a.result, a.surroundings])
    subjects.push(...cues.map(c => c.box ?? c.to), ...labels.map(l => l.avoid))
    const crop = frameSubjects(subjects.filter(Boolean), viewport, labels)
    // Prefer a stationary shot. Only move between controls if one crop
    // would lose something important or leave the entire sequence wide.
    const views = crop ? [{ ...shot, ...crop }] : follow(actions, cues, viewport, labels, duration)
    for (const { start, end, ...view } of views) {
      if (zooms.length && start < zooms.at(-1).end + REST) continue
      // Finish on a steady close-up if there isn't time to pull back.
      const leave = end > duration ? end : end - EXIT
      const zoom = { ...view, start, settle: start + ENTER, leave, end: leave + EXIT }
      if (keepsPointerVisible(zoom, trace.moves, viewport, labels, fps)) zooms.push(zoom)
    }
  }
  return zooms
}

function contains(box, point) {
  return point.x >= box.x && point.x <= box.x + box.width &&
    point.y >= box.y && point.y <= box.y + box.height
}

// When the whole sequence won't fit, keep a menu with its selection and
// separate the next action only if the camera has time to settle.
function follow(actions, cues, viewport, labels, duration) {
  const groups = []
  let selecting = false
  for (const [i, action] of actions.entries()) {
    const { at, point, target, context, result, panel, during } = action
    const prior = actions[i - 1], next = actions[i + 1]
    // A tall dropdown starts near its trigger. If the change extends
    // farther up, keep the whole panel so we don't crop a dialog heading.
    const tall = panel && result.height > viewport.height * MIN_CROP
    const opensMenu = !selecting && panel && next && contains(result, next.point) &&
      (!tall || point.y - result.y <= viewport.height * MARGIN)
    const far = prior && Math.hypot((point.x - prior.point.x) / viewport.width,
      (point.y - prior.point.y) / viewport.height) > 0.12
    if (!prior || (!selecting && far && at - prior.at >= ENTER)) {
      groups.push({ first: at, subjects: [] })
    }

    const group = groups.at(-1)
    group.last = at
    group.subjects.push(point, target, context)
    // Dimming most of the page isn't a local result. Show the trigger,
    // then move to the next control or pull back to reveal the change.
    const cells = during?.cells
    const backdrop = result && result.width >= viewport.width * MAX_CROP && result.height >= viewport.height * MAX_CROP &&
      cells.reduce((n, cell) => n + cell, 0) > cells.length / 2
    group.reveal = backdrop || (tall && selecting && result.height > prior.result.height + viewport.height * MARGIN)
    if (!backdrop) {
      // For tall menus, keep the width and the rows the pointer visits.
      // Don't let the unused end of the list force a wide shot.
      if (tall && (opensMenu || selecting)) {
        group.subjects.push({ x: result.x, width: result.width, y: point.y })
      } else group.subjects.push(result)
    }
    // A final press that changes the whole page can be dismissing a
    // dialog. Keep its context instead of zooming into the close button.
    if (!selecting && (!backdrop || (prior && !next))) group.subjects.push(action.surroundings)
    selecting = opensMenu
  }

  const views = []
  let view
  for (const [i, group] of groups.entries()) {
    const previous = groups[i - 1]
    const start = group.first - LEAD
    const leave = group.reveal ? Math.max(start + ENTER, group.last + 0.3) : group.last + HOLD
    const end = leave + EXIT
    // Movement into the next group belongs to its destination.
    const until = groups[i + 1] ? group.last : end
    const incoming = cues.filter(c => c.at >= (previous?.last ?? start) && c.at <= until)
    const approach = incoming.find(c => c.to && c.at < group.first)
    // A long dwell can bring the pointer and the pan in early. Protect
    // caption subjects from the first frame of that movement.
    const wideBy = Math.min(start - REST, approach?.at ?? start)
    const separate = !view || wideBy >= previous.last + (ENTER - LEAD) + EXIT
    const begin = separate ? start : Math.max(view.start + ENTER, previous.last + 0.35,
      Math.min((approach?.at ?? group.first) - 0.1, group.first - 0.85))
    const active = labels.filter(label => overlapsZoom({ start: begin, end }, label))
    const subjects = group.subjects.concat(incoming.map(c => c.box ?? c.to), active.map(label => label.avoid))
    const crop = frameSubjects(subjects.filter(Boolean), viewport, active)
    if (!crop || (group.reveal && end > duration)) {
      if (view && view.end > Math.min(start, approach?.at ?? start)) views.pop()
      view = undefined
      continue
    }
    if (separate) {
      if (view) view.end = Math.min(view.end, wideBy)
      view = { ...crop, start, end }
      views.push(view)
      continue
    }
    const travel = Math.max(0.6, Math.min(0.9, (approach?.duration ?? 0.8) + 0.1))
    const settle = Math.min(begin + travel, group.first - 0.05)
    view.end = end
    view.pans ??= []
    view.pans.push({ ...crop, start: begin, settle })
  }
  return views
}

// The camera can leave a stationary pointer behind before a short move,
// or a fast pointer can outrun a pan. Check the same frames and curves
// as the renderer, including the holds between moves.
function keepsPointerVisible(zoom, moves, viewport, labels, fps, checkFrom = zoom.start) {
  if (!moves.length) return true
  const wide = { x: 0, y: 0, fraction: 1, start: zoom.leave, settle: zoom.end }
  const stops = [zoom, ...(zoom.pans ?? []), wide]
  let from = wide, frame = Math.max(Math.round(zoom.start * fps) + 1, Math.ceil(checkFrom * fps))
  for (const to of stops) {
    const start = Math.round(to.start * fps), end = Math.round(to.settle * fps)
    const pan = to !== zoom && to !== wide
    for (; frame <= end; frame++) {
      const t = frame / fps
      const move = moves.findLast(m => m.at <= t)
      const point = move
        ? easePoint(move.from, move.to, Math.min((t - move.at) / move.duration, move.progress ?? 1), move.drag)
        : moves[0].from
      const u = Math.max(0, (frame - start) / (end - start))
      const weight = eased(u, pan)
      const screen = {}
      for (const [axis, limit] of [['x', viewport.width], ['y', viewport.height]]) {
        const project = crop => (point[axis] - crop[axis] * limit) / crop.fraction
        screen[axis] = (1 - weight) * project(from) + weight * project(to)
        if (screen[axis] < 0 || screen[axis] >= limit) return false
      }
      if (labels.some(l => t >= l.start && t <= l.end && contains(l.box, screen))) return false
    }
    from = to
  }
  return true
}

export function overlapsZoom(zoom, interval) {
  return zoom.start < interval.end && zoom.end > interval.start
}

// Group high-contrast pixels from the small pre-click image into bands
// separated by whitespace. Include a label that the tight crop would bisect,
// even when a wide gap separates it from the control.
function visualContext({ cells, columns, rows }, { x, y }) {
  const column = Math.floor(x / CELL), row = Math.floor(y / CELL)
  const width = Math.round(columns * MIN_CROP), height = Math.round(rows * MIN_CROP)
  const left = Math.max(0, Math.min(columns - width, column - Math.floor(width / 2)))
  const top = Math.max(0, Math.min(rows - height, row - Math.floor(height / 2)))
  // Ignore faint dividers and shading. A gap of 3% of the page width
  // separates blocks, while spaces between words stay in one block.
  const gap = columns * 0.03
  function contrast(r, col) {
    const i = r * columns + col
    return Math.abs(cells[i] - cells[i - columns]) >= 12
  }
  const active = new Uint8Array(columns)
  for (let r = top + 1; r < top + height; r++) {
    for (let col = 0; col < columns; col++) if (contrast(r, col)) active[col] = 1
  }
  let first = column, last = column
  for (const [from, to] of bands(active, gap)) {
    if ([left, column, left + width - 1].some(c => c >= from && c <= to)) {
      first = Math.min(first, from)
      last = Math.max(last, to)
    }
  }
  const lines = new Uint8Array(rows)
  for (let r = 1; r < rows; r++) {
    for (let col = first; col <= last; col++) if (contrast(r, col)) lines[r] = 1
  }
  // Keep the heading and footer of a compact card. A long column of
  // content should only constrain width, not put the entire list in frame.
  const box = { x: first * CELL, width: (last - first + 1) * CELL, y }
  for (const [from, to] of bands(lines, gap)) {
    if (row >= from - 1 && row <= to + 1 && to - from < height) {
      return { ...box, y: from * CELL, height: (to - from + 1) * CELL }
    }
  }
  return box
}

function bands(active, gap) {
  const groups = []
  for (let i = 0; i < active.length; i++) {
    if (!active[i]) continue
    if (!groups.length || i - groups.at(-1)[1] > gap) groups.push([i, i])
    else groups.at(-1)[1] = i
  }
  return groups
}

// Fit the controls and the visible response in the same crop. Leave breathing room,
// stay inside the capture, and skip a marginal zoom or one that hides detail under text.
function frameSubjects(subjects, { width, height }, labels) {
  function bounds(axis, size, limit) {
    const min = Math.min(...subjects.map(box => box[axis]))
    const max = Math.max(...subjects.map(box => box[axis] + (box[size] ?? 0)))
    const span = Math.min(limit, max + limit * MARGIN) - Math.max(0, min - limit * MARGIN)
    return { min, max, span: span / limit }
  }
  const horizontal = bounds('x', 'width', width), vertical = bounds('y', 'height', height)
  const fraction = Math.max(MIN_CROP, horizontal.span, vertical.span)
  if (fraction > MAX_CROP) return
  const offset = ({ min, max }, limit) => Math.max(0, Math.min(1 - fraction, (min + max) / (2 * limit) - fraction / 2))
  const x = offset(horizontal, width), y = offset(vertical, height)
  // In page coordinates the caption sweeps between its wide and close-up
  // positions. The control can pass under it even when both endpoints are clear.
  function crosses({ min, max }, from, size, origin) {
    return max > Math.min(from, origin + from * fraction) &&
      min < Math.max(from + size, origin + (from + size) * fraction)
  }
  for (const { box } of labels) {
    if (crosses(horizontal, box.x, box.width, x * width) && crosses(vertical, box.y, box.height, y * height)) return
  }
  return { x, y, fraction }
}

// Ease in magnification, not crop width. A smoothstep with a longer
// deceleration reaches 95% at the press and stops at both ends.
function eased(u, pan) {
  return u * u * (pan ? 3 - 2 * u : (19 - 2 * u) / (1 + 16 * u * u))
}

// The perspective filter's output counter starts at 1, including frames bypassed by enable.
function camera(zooms, fps) {
  const frame = seconds => Math.round(seconds * fps)
  // Match eased() in the FFmpeg expression.
  function ease(from, to, pan = false) {
    const t = `clip((on-1-${frame(from)})/${frame(to) - frame(from)},0,1)`
    const curve = pan ? '3-2*ld(0)' : '(19-2*ld(0))/(1+16*ld(0)^2)'
    return `(st(0,${t});ld(0)^2*(${curve}))`
  }
  // During a pan the departing and arriving crops share one smoothstep.
  // Blend in screen space, then map each output corner back into the source.
  const views = zooms.flatMap(zoom => {
    const stops = [zoom, ...(zoom.pans ?? [])]
    return stops.map((view, i) => {
      const next = stops[i + 1]
      const enter = ease(view.start, view.settle, i > 0)
      const exit = next ? ease(next.start, next.settle, true) : ease(zoom.leave, zoom.end)
      return { ...view, weight: `(${enter}-${exit})` }
    })
  })
  const scale = `(1+${sum(views.map(v => `${(1 / v.fraction - 1).toFixed(8)}*${v.weight}`))})`
  return { scale, views }
}

function preciseZoom(zooms, fps, enable = zoomFrames(zooms, fps)) {
  const { scale, views } = camera(zooms, fps)
  function corner(axis, size, edge) {
    const offsets = views.map(v => `${((v[axis] + edge * (v.fraction - 1)) / v.fraction).toFixed(8)}*${v.weight}`)
    return `'${size}*(${edge}+${sum(offsets)}/${scale})'`
  }
  return perspective(enable, corner)
}

// Crop, scale and crop again to land between source pixels. Extending the
// edges gives the scaler room to place close-ups against a screen boundary.
const PAD = 128
export function zoomFilter(zooms, { width, height, fps, zoomBatchSize }) {
  if (!zoomBatchSize) return preciseZoom(zooms, fps)
  const wide = { x: 0, y: 0, fraction: 1 }
  const reset = place(wide, 0.1)
  const slow = [], timeline = []
  let sent = reset
  for (const zoom of zooms) {
    let from = wide
    const stops = [zoom, ...(zoom.pans ?? []), { ...wide, start: zoom.leave, settle: zoom.end }]
    for (const [i, to] of stops.entries()) {
      const start = Math.round(to.start * fps), end = Math.round(to.settle * fps)
      const holdUntil = Math.round((stops[i + 1]?.start ?? to.settle) * fps)
      const pan = i > 0 && i < stops.length - 1
      for (let n = start + 1; n <= end; n++) {
        // Blend in screen coordinates, as in keepsPointerVisible(). A hold needs
        // one command, even if a whole speech follows before the camera moves.
        const weight = eased((n - start) / (end - start), pan)
        const a = (1 - weight) / from.fraction, b = weight / to.fraction
        const fraction = 1 / (a + b)
        const crop = { x: (a * from.x + b * to.x) * fraction, y: (a * from.y + b * to.y) * fraction, fraction }
        const hold = n === end && holdUntil > end
        const commands = place(crop, hold ? 0.2 : 0.1)
        // If neither crop can put both edges close enough, use subpixel
        // interpolation and leave the scaler at its original size.
        if (!commands) slow.push(`between(round(t*${fps}),${n},${hold ? holdUntil : n})`)
        const next = commands ?? reset
        // Half a frame early, so timestamp rounding cannot delay a command.
        if (next !== sent) timeline.push(`${((n - 0.5) / fps).toFixed(6)} ${next}`)
        sent = next
      }
      from = to
    }
  }
  const filters = slow.length ? [preciseZoom(zooms, fps, sum(slow))] : []
  filters.push(`pad=iw+${2 * PAD}:ih+${2 * PAD}:${PAD}:${PAD}`, `fillborders=${PAD}:${PAD}:${PAD}:${PAD}:smear`)
  for (let i = 0; i < timeline.length; i += zoomBatchSize) {
    filters.push(`sendcmd=c='${timeline.slice(i, i + zoomBatchSize).join(';')}'`)
  }
  // The scaler starts again at each new size, and starting more threads takes longer than they save.
  // Match perspective's origin for the colour planes, too, so coloured edges stay put when switching filters.
  filters.push(
    `crop@before=${width}:${height}:${PAD}:${PAD}`,
    `scale@camera=${width}:${height}:flags=bicubic:threads=1:in_h_chr_pos=0:out_h_chr_pos=0:in_v_chr_pos=0:out_v_chr_pos=0`,
    `crop@after=${width}:${height}:0:0`,
    // A changing sample aspect ratio can make x264 drop out of lossless mode at CRF 0.
    'setsar=1',
  )
  return filters.join(',')

  // The commands that show a crop, or undefined if whole pixels cannot come close enough.
  function place({ x, y, fraction }, tolerance) {
    const across = wholePixels(x * width, fraction, width, tolerance), down = wholePixels(y * height, fraction, height, tolerance)
    return across && down && [
      `crop@before w ${across.length}`, `crop@before h ${down.length}`, `crop@before x ${across.from + PAD}`, `crop@before y ${down.from + PAD}`,
      `scale@camera w ${across.scaled}`, `scale@camera h ${down.scaled}`, `crop@after x ${across.skip}`, `crop@after y ${down.skip}`,
    ].join(',')
  }
}

// Fill `size` pixels with the `fraction` of them from `start`, using whole numbers: scale `length` pixels at `from` to
// `scaled` pixels, and leave out the first `skip`. All are even, as 4:2:0 needs. Undefined when no combination puts both
// edges within the tolerance in output pixels.
function wholePixels(start, fraction, size, tolerance) {
  // Perspective maps the corners of pixels, and the scaler their centers.
  start += (1 - fraction) / 2
  let best, error = tolerance * fraction
  for (let scaled = size; scaled <= size + 2 * PAD; scaled += 2) {
    const length = 2 * Math.round(fraction * scaled / 2), ratio = length / scaled
    const drift = (ratio - fraction) * size
    if (Math.abs(drift) >= 2 * error) continue
    for (let skip = 0; skip <= scaled - size; skip += 2) {
      const from = 2 * Math.round((start - skip * ratio) / 2)
      const off = from + skip * ratio - start
      const worst = Math.max(Math.abs(off), Math.abs(off + drift))
      if (worst < error && from >= -PAD && from + length <= size + PAD) {
        error = worst
        best = { from, length, scaled, skip }
      }
    }
  }
  return best
}

// The page zoom also enlarges the cursor. Cancel that enlargement around
// the tip until the artwork reaches its original size in page coordinates.
export function cursorZoomFilter(zooms, fps, deviceScale) {
  const { scale } = camera(zooms, fps)
  return perspective(zoomFrames(zooms, fps), (axis, size, edge) => {
    const tip = WIDE_HOTSPOT[axis] * deviceScale
    return `'${tip}+(${edge}*${size}-${tip})*min(${WIDE_CURSOR},${scale})'`
  })
}

function perspective(enable, corner) {
  const corners = [0, 1, 2, 3].map(i => `x${i}=${corner('x', 'W', i % 2)}:y${i}=${corner('y', 'H', Math.floor(i / 2))}`)
  return `perspective=eval=frame:interpolation=cubic:${corners.join(':')}:enable='${enable}'`
}

// Use the output timestamp for both caption layers and the camera. On FFmpeg 5
// an overlay's frame counter can lag when a caption starts mid-take.
// Both endpoints of the easing curve are already fully wide.
export function zoomFrames(zooms, fps) {
  return sum(zooms.map(({ start, end }) => `between(round(t*${fps}),${Math.round(start * fps) + 1},${Math.round(end * fps) - 1})`))
}
