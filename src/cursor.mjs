// Scale the artwork and the camera correction around the tip in cursor.svg.
export const CURSOR_HOTSPOT = { x: 6.6, y: 1.6 }
// Leave transparent rows above the enlarged tip. FFmpeg's perspective
// filter extends the first row into the space above it during zooms.
export const WIDE_HOTSPOT = { x: CURSOR_HOTSPOT.x, y: CURSOR_HOTSPOT.y + 2 }
export const WIDE_CURSOR = 1.4

// A brief pause is intentional. Only fade if the pointer can stay completely
// hidden for at least half a second before it needs to move or press again.
const IDLE = 2, FADE_OUT = 0.25, FADE_IN = 0.2, HIDDEN = 0.5

// Both gestures can change the page and play sounds. Only clicks have a pulse or a zoom.
export function pointerPresses({ clicks, drags }) {
  return clicks.concat(drags).sort((a, b) => a.at - b.at)
}

// Match the middle of the stroke to the first picture after Chromium handled each move.
// At 30 FPS two samples can share a frame. FFmpeg keeps the later sample, giving
// the earlier start time. Ignore late paints (some native drops never show a moving item).
export function alignDrags(moves, pictures, fps) {
  for (const move of moves) {
    if (!move.drag) continue
    const start = Math.min(...move.samples.map(({ at, progress }) => {
      const paint = pictures.find(p => p.at >= at)
      return paint ? Math.round(paint.at * fps) / fps - progress * move.duration : Infinity
    }))
    if (Math.abs(start - move.at) <= 1 / 30) move.at = start
  }
}

export function cursorFades(trace, spoken, duration, zooms = []) {
  // A hover can point to the same control without moving the mouse.
  const actions = [
    ...trace.moves.filter(m => !m.drag).map(m => ({ at: m.at, end: m.at + m.duration * (m.progress ?? 1) })),
    ...trace.targets.filter(target => target.stationary),
    ...trace.clicks.map(c => ({ at: c.dwellAt, end: c.at, press: true })),
    ...trace.drags.map(d => ({ at: d.dwellAt, end: d.releasedAt, press: true })),
  ].sort((a, b) => a.at - b.at)
  const filters = []
  let activeUntil = 0
  function pause(until, resume) {
    const visibleUntil = Number((activeUntil + IDLE).toFixed(6))
    // A close-up can start before the next gesture. Show the arrow by
    // then, without treating camera movement as pointing during speech.
    const zoom = zooms.find(z => z.start > activeUntil && z.start < until)
    const show = resume ? Number(((zoom?.start ?? until) - FADE_IN).toFixed(6)) : until
    if (show - visibleUntil < FADE_OUT + HIDDEN) return
    // Bypass the fade-out once the fade-in takes over. Otherwise its
    // transparent last frame would mask every subsequent movement.
    const out = `fade=t=out:st=${visibleUntil}:d=${FADE_OUT}:alpha=1`
    if (resume) {
      filters.push(`${out}:enable='lt(t,${show})'`, `fade=t=in:st=${show}:d=${FADE_IN}:alpha=1:enable='gte(t,${show})'`)
    } else filters.push(out)
  }
  for (const [i, { at, end = at, press }] of actions.entries()) {
    pause(at, true)
    // A hover can lead into a line while the pointer is still active.
    // A press ends the gesture, so it can't extend into a later line.
    const until = press ? end : Math.min(end + IDLE, actions[i + 1]?.at ?? duration)
    const line = spoken.findLast(line => line.end > at && line.start <= until)
    activeUntil = Math.max(activeUntil, end, line?.end ?? 0)
  }
  pause(duration, false)
  return filters
}
