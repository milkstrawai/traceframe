import { setTimeout as delay } from 'node:timers/promises'

import { captionSubject, renderLabels } from './captions.mjs'
import { runFiles } from './config.mjs'
import { TraceframeError } from './errors.mjs'
import { runCommand } from './ffmpeg.mjs'
import { DWELL_SECONDS, MOVE_SECONDS, secondsSince } from './flow.mjs'
import { guessFromText, wordIndex, wordStart } from './word-timing.mjs'

// Quiet after a line before say() returns.
const GAP = 0.3
// How long after a line and its action ends their result may take to show on the page, in seconds.
const SETTLE = 1

// The lines a flow says. `speak(text)` resolves to a line's Float32 samples at `rate`, and `drawCaptions` saves the
// caption images (see captions.mjs).
export function createNarration({ rate, speak, drawCaptions }) {
  // Each line's text, samples, start (seconds from the first frame) and caption position.
  const lines = []

  // The flow's say() helper. `click(locator, options, line)` is the flow's click: it waits for `line.beforePress`
  // before it presses, does not press once `line.signal` aborts, and returns when it pressed.
  function narrator({ clock, signal: flowSignal, click, captions = true, checkPage }) {
    // Lines are spoken one at a time: each waits for the speech before it to end and its audio to be made, even when
    // a say() is not awaited or an earlier one failed.
    let turn = Promise.resolve()

    // Starts a line's speech and its action together.
    function startLine(text, { during, target, on, index, duration, dwell, caption, captionText, avoid }) {
      flowSignal?.throwIfAborted()
      const calledAt = secondsSince(clock)
      const audio = speak(text)
      // A failed action stops the line's waits, its planned click and its speech.
      const stop = new AbortController()
      const signal = flowSignal ? AbortSignal.any([flowSignal, stop.signal]) : stop.signal
      const sleepUntil = (seconds, options) => delay(Math.max(0, seconds - secondsSince(clock)) * 1000, undefined, { signal, ...options })
      const line = { text, caption, captionText, avoid, calledAt, acted: typeof during === 'function' || index !== undefined }
      const action = Promise.resolve().then(during).finally(() => {
        if (typeof during === 'function') line.actionEndedAt = secondsSince(clock)
      })
      action.catch((error) => stop.abort(error))

      async function speech() {
        let start = calledAt
        if (index !== undefined) {
          const lead = (duration ?? MOVE_SECONDS) + (dwell ?? DWELL_SECONDS)
          // Set off when the word is due: by the text's guess, or by the audio's once it is ready. The guess's timer
          // need not keep Node running once the audio wins.
          const ready = await Promise.race([audio, sleepUntil(calledAt + guessFromText(text, index) - lead, { ref: false })])
          if (ready) await sleepUntil(calledAt + wordStart(text, index, ready, rate) - lead)
          // Press as the word is said, and never so early that the line would start before its turn.
          let wordAt
          const pressAt = await click(target, { duration, dwell }, {
            signal,
            async beforePress() {
              wordAt = wordStart(text, index, await audio, rate)
              await sleepUntil(calledAt + wordAt)
            },
          })
          line.click = { word: on, at: pressAt }
          start = pressAt - wordAt
        }
        const samples = await audio
        // Only a line spoken to its end goes on the track, so a failed line never overlaps the next.
        await sleepUntil(start + samples.length / rate + GAP)
        // The first frame's time is Chromium's, which can run ahead of Node's clock, so a line said as the take
        // begins can seem to start before it.
        line.start = Math.max(0, start)
        line.samples = samples
        lines.push(line)
      }
      return { speech: speech(), audio, action }
    }

    return async function say(text, options = {}) {
      const { during, click: target, on, duration, dwell, caption, captionText, avoid } = typeof options === 'function' ? { during: options } : options
      if (typeof text !== 'string' || !text.trim()) throw new TraceframeError('say() needs the text to speak.', { code: 'INVALID_FLOW' })
      if ((target === undefined) !== (on === undefined)) throw new TraceframeError('say() needs both click and on to click as a word is said.', { code: 'INVALID_FLOW' })
      const index = on === undefined ? undefined : wordIndex(text, on)
      if (index < 0) throw new TraceframeError(`say() can click only on a word in the line: "${on}" is not in "${text}".`, { code: 'INVALID_FLOW' })
      if (![undefined, 'top', 'bottom'].includes(caption)) throw new TraceframeError('say() caption must be top or bottom.', { code: 'INVALID_FLOW' })
      if (captionText !== undefined && (typeof captionText !== 'string' || !captionText.trim())) {
        throw new TraceframeError('say() captionText must be a non-empty string.', { code: 'INVALID_FLOW' })
      }
      const line = turn.then(async () => {
        const box = captions && !caption ? await captionSubject(avoid, flowSignal, checkPage) : undefined
        return startLine(text, { during, target, on, index, duration, dwell, caption, captionText, avoid: box })
      })
      turn = line.then(({ speech, audio }) => Promise.allSettled([speech, audio])).catch(() => {})
      const { speech, action } = await line
      await Promise.all([speech, action])
    }
  }

  // After the take: the narration track, and with `captions`, one caption image per line and where it goes.
  // `pictures` gives the new page pictures by time, { at } in seconds from the first frame, and `changes` where the
  // page changed for each caption (see renderLabels).
  async function finish({ directory, trace, pictures, changes, viewport, scale, captions, signal }) {
    if (!lines.length) {
      console.error('traceframe: Voice was enabled but the flow spoke no lines. Call say() to record a voice-over.')
      return {}
    }
    const track = new Float32Array(Math.max(...lines.map((line) => Math.round(line.start * rate) + line.samples.length)))
    for (const line of lines) track.set(line.samples, Math.round(line.start * rate))
    // The result, captions and audio mix all use the same intervals on the recording clock.
    const spoken = lines.map((line, index) => {
      const { text, captionText, start, samples, actionEndedAt, click } = line
      const end = start + samples.length / rate
      const overrun = Math.max(0, Math.round(((actionEndedAt ?? end) - end) * 1000) / 1000)
      if (overrun > 0) console.error(`traceframe: The during action for narration line ${index + 1} finished ${overrun} s after the line ended.`)
      const unchanged = unchangedPage(line, end, trace, pictures)
      if (unchanged) {
        console.error(`traceframe: Narration line ${index + 1} ran an action, but the page did not change from ${Math.max(0, unchanged.from).toFixed(1)} s to ${unchanged.until.toFixed(1)} s. Check that the action worked.`)
      }
      return { text, start, end, overrun, ...(click && { click }), ...(captionText !== undefined ? { captionText } : {}), ...(unchanged && { pageUnchanged: true }) }
    })
    const audio = { path: runFiles(directory).narration, spoken }
    await runCommand('ffmpeg', ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(rate), '-ac', '1', '-i', 'pipe:0', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-ar', '48000', audio.path], { signal, input: new Uint8Array(track.buffer) })
    if (!captions) return { audio }

    const labels = spoken.map((line, i) => ({ ...line, position: lines[i].caption, avoid: lines[i].avoid }))
    const overlays = await renderLabels({ labels, draw: drawCaptions, changes, directory, prefix: 'caption', viewport, scale, trace, signal })
    return { audio, captions: overlays }
  }

  return { narrator, finish, lines }
}

// When a line's action left the page as it was: no new picture from its first press, or from its start if it pressed
// nothing, until SETTLE seconds after the line and its action end. A line whose action used a pointer or scroll helper
// but clicked nothing is not judged, since pointing at something need not change the page; Traceframe cannot see key
// presses. Presses and pointer use count while the action runs; the first picture, from before anything happened,
// never counts.
function unchangedPage(line, end, trace, pictures) {
  if (!line.acted) return undefined
  const actionEnd = Math.max(line.actionEndedAt ?? -Infinity, line.click?.at ?? -Infinity)
  const during = ({ at }) => at >= line.calledAt && at <= actionEnd
  const pressed = trace.clicks.find(during)
  if (!pressed && trace.targets.some(during)) return undefined
  const from = pressed?.at ?? line.calledAt, until = Math.max(end, actionEnd) + SETTLE
  return pictures.some(({ at }, index) => index > 0 && at > from && at <= until) ? undefined : { from, until }
}
