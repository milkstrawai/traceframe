import { setTimeout as delay } from 'node:timers/promises'

import { captionSubject, renderLabels } from './captions.mjs'
import { runFiles } from './config.mjs'
import { pointerPresses } from './cursor.mjs'
import { TraceframeError } from './errors.mjs'
import { runCommand } from './ffmpeg.mjs'
import { DWELL_SECONDS, MOVE_SECONDS, secondsSince } from './flow.mjs'
import { createWordMatcher, guessFromText, wordIndex, wordStart, wordStarts } from './word-timing.mjs'

// Quiet after a line before say() returns.
const GAP = 0.3
// How long after a line and its action ends their result may take to show on the page, in seconds.
const SETTLE = 1

// Snapshot the named subjects together, before speech or a cue can change the page.
async function focusBox(focus, signal, checkPage) {
  if (focus === undefined) return
  const locators = Array.isArray(focus) ? focus : [focus]
  if (!locators.length || locators.some(l => typeof l?.boundingBox !== 'function')) {
    throw new TraceframeError('say() focus needs a locator or a non-empty array of locators.', { code: 'INVALID_FLOW' })
  }
  const boxes = await Promise.all(locators.map(async locator => {
    checkPage?.(locator)
    const box = await locator.boundingBox({ signal })
    if (!box) throw new TraceframeError('The subject of say() focus must be visible.', { code: 'FLOW_TARGET_MISSING' })
    return box
  }))
  const x = Math.min(...boxes.map(b => b.x)), y = Math.min(...boxes.map(b => b.y))
  return { x, y, width: Math.max(...boxes.map(b => b.x + b.width)) - x, height: Math.max(...boxes.map(b => b.y + b.height)) - y }
}

// Resolve in spoken order before starting any action. Repeating a cue picks the next occurrence.
function wordCues(text, cues) {
  if (!Array.isArray(cues) || !cues.length) throw new TraceframeError('say() cues must be a non-empty array.', { code: 'INVALID_FLOW' })
  const next = createWordMatcher(text)
  return Array.from(cues, cue => {
    if (typeof cue?.on !== 'string' || (cue.hover === undefined && cue.run === undefined)
      || (cue.hover !== undefined && typeof cue.hover?.boundingBox !== 'function')
      || (cue.run !== undefined && typeof cue.run !== 'function')) {
      throw new TraceframeError('Each say() cue needs on and a hover locator, a run function, or both.', { code: 'INVALID_FLOW' })
    }
    const index = next(cue.on)
    if (index < 0) throw new TraceframeError(`say() could not find "${cue.on}" in order in "${text}".`, { code: 'INVALID_FLOW' })
    return { index, run: cue.run, hover: cue.hover }
  })
}

// One pointer visits targets in sequence. For close words, reserve part of the interval to rest on
// the previous target. Callbacks run independently so a slow one cannot delay another word.
function planCues(cues, times, { clock, line, sleepUntil, point, signal }) {
  const now = secondsSince(clock)
  let start = Math.max(0, line.calledAt)
  let previous = -Infinity
  for (const cue of cues) {
    cue.at = times[cue.index]
    cue.lead = cue.hover ? Math.min(MOVE_SECONDS, (cue.at - previous) * 0.6) : 0
    if (cue.hover) previous = cue.at
    // Leave time for the first move even when the first word is a cue or synthesis is slow.
    start = Math.max(start, now + cue.lead - cue.at)
  }
  async function schedule(at, action, ready) {
    await Promise.all([sleepUntil(start + at), ready])
    signal.throwIfAborted()
    line.firstCueAt ??= secondsSince(clock)
    return action()
  }
  function during() {
    let arrival
    const callbacks = []
    for (const { hover, run, at, lead } of cues) {
      if (hover) arrival = schedule(at - lead, () => point(hover, start + at, signal), arrival)
      // A transition can remove its own target, so finish that hover before running it.
      if (run) callbacks.push(schedule(at, run, hover ? arrival : undefined))
    }
    return Promise.all([arrival, ...callbacks])
  }
  return { start, during }
}

// The lines a flow says. `speak(text)` resolves to a line's Float32 samples at `rate`, and `drawCaptions` saves the
// caption images (see captions.mjs).
export function createNarration({ rate, speak, drawCaptions }) {
  // Each line's text, samples, start (seconds from the first frame) and caption position.
  const lines = []

  // The flow's say() helper. `click(locator, options, line)` is the flow's click: it waits for `line.beforePress`
  // before it presses, does not press once `line.signal` aborts, and returns when it pressed.
  function narrator({ clock, signal: flowSignal, click, point, captions = true, checkPage }) {
    // Lines are spoken one at a time: each waits for the speech before it to end and its audio to be made, even when
    // a say() is not awaited or an earlier one failed.
    let turn = Promise.resolve()

    // Starts a line's speech and its action together.
    async function startLine(text, { during, target, on, index, clickOptions, caption, captionText, avoid, focus, cues }) {
      flowSignal?.throwIfAborted()
      const calledAt = secondsSince(clock)
      const audio = speak(text)
      // A failed action stops the line's waits, its planned click and its speech.
      const stop = new AbortController()
      const signal = flowSignal ? AbortSignal.any([flowSignal, stop.signal]) : stop.signal
      const sleepUntil = (seconds, options) => delay(Math.max(0, seconds - secondsSince(clock)) * 1000, undefined, { signal, ...options })
      const line = { text, caption, captionText, avoid, focus, calledAt, acted: Boolean(cues) || typeof during === 'function' || index !== undefined }
      let start = calledAt
      if (cues) {
        const times = wordStarts(text, await audio, rate)
        signal.throwIfAborted()
        const plan = planCues(cues, times, { clock, line, sleepUntil, point, signal })
        start = plan.start
        during = plan.during
      }
      const action = Promise.resolve().then(during).finally(() => {
        if (typeof during === 'function') line.actionEndedAt = secondsSince(clock)
      })
      action.catch((error) => stop.abort(error))

      async function speech() {
        if (index !== undefined) {
          const { duration, dwell } = clickOptions
          const lead = (duration ?? MOVE_SECONDS) + (dwell ?? DWELL_SECONDS)
          // Set off when the word is due: by the text's guess, or by the audio's once it is ready. The guess's timer
          // need not keep Node running once the audio wins.
          const ready = await Promise.race([audio, sleepUntil(calledAt + guessFromText(text, index) - lead, { ref: false })])
          if (ready) await sleepUntil(calledAt + wordStart(text, index, ready, rate) - lead)
          // Press as the word is said, and never so early that the line would start before its turn.
          let wordAt
          const pressAt = await click(target, clickOptions, {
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
      const { during, click: target, on, caption, captionText, avoid, focus, cues: requested, ...clickOptions } =
        typeof options === 'function' ? { during: options } : options
      if (typeof text !== 'string' || !text.trim()) throw new TraceframeError('say() needs the text to speak.', { code: 'INVALID_FLOW' })
      if ((target === undefined) !== (on === undefined)) throw new TraceframeError('say() needs both click and on to click as a word is said.', { code: 'INVALID_FLOW' })
      const index = on === undefined ? undefined : wordIndex(text, on)
      if (index < 0) throw new TraceframeError(`say() can click only on a word in the line: "${on}" is not in "${text}".`, { code: 'INVALID_FLOW' })
      if (requested !== undefined && (during !== undefined || target !== undefined)) {
        throw new TraceframeError('Use say() cues without during or a timed click.', { code: 'INVALID_FLOW' })
      }
      const cues = requested === undefined ? undefined : wordCues(text, requested)
      if (![undefined, 'top', 'bottom'].includes(caption)) throw new TraceframeError('say() caption must be top or bottom.', { code: 'INVALID_FLOW' })
      if (captionText !== undefined && (typeof captionText !== 'string' || !captionText.trim())) {
        throw new TraceframeError('say() captionText must be a non-empty string.', { code: 'INVALID_FLOW' })
      }
      const line = turn.then(async () => {
        const subject = await focusBox(focus, flowSignal, checkPage)
        const box = captions && !caption ? await captionSubject(avoid, flowSignal, checkPage) : undefined
        return startLine(text, { during, target, on, index, clickOptions,
          caption, captionText, avoid: box ?? subject, focus: subject, cues })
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
      if (overrun > 0) console.error(`traceframe: ${line.firstCueAt !== undefined ? 'A cue' : 'The during action'} for narration line ${index + 1} finished ${overrun} s after the line ended.`)
      const unchanged = unchangedPage(line, end, trace, pictures)
      if (unchanged) {
        console.error(`traceframe: Narration line ${index + 1} ran an action, but the page did not change from ${Math.max(0, unchanged.from).toFixed(1)} s to ${unchanged.until.toFixed(1)} s. Check that the action worked.`)
      }
      return { text, start, end, overrun, ...(click && { click }), ...(captionText !== undefined ? { captionText } : {}), ...(unchanged && { pageUnchanged: true }) }
    })
    const audio = { path: runFiles(directory).narration, spoken }
    await writeNarration(track, rate, audio.path, signal)
    const focus = spoken.flatMap(({ start, end }, i) => lines[i].focus ? [{ start, end, box: lines[i].focus }] : [])
    const result = { audio, ...(focus.length && { focus }) }
    if (!captions) return result

    const labels = spoken.map((line, i) => ({ ...line, position: lines[i].caption, avoid: lines[i].avoid }))
    const overlays = await renderLabels({ labels, draw: drawCaptions, changes, directory, prefix: 'caption', viewport, scale, trace, signal })
    return { ...result, captions: overlays }
  }

  return { narrator, finish, lines }
}

// One-pass loudnorm starts with the first three seconds, which can be silent. Measure the whole track instead,
// then apply one gain to all the lines. Pad the measurement so the last 400 ms block includes even a short word.
async function writeNarration(track, rate, path, signal) {
  const target = -16, floor = -70
  const raw = ['-f', 'f32le', '-ar', String(rate), '-ac', '1', '-i', 'pipe:0']
  const samples = new Uint8Array(track.buffer)
  const level = await measure(raw, samples)
  const gain = level > floor ? target - level : 0
  await render(gain, 5, 50)
  // Measure the finished WAV separately. Trimming after the meter cuts its final block short.
  const limited = await measure(['-i', path])
  // On short lines, a few peaks can turn down most of the speech. Try once more with a faster limiter and
  // at most 6 dB of extra gain. Never amplify silence (the meter's -70 LUFS floor).
  if (limited > floor && limited < target - 1) await render(gain + Math.min(6, target - limited), 0.5, 5)

  async function measure(source, input) {
    const meter = 'apad=pad_dur=0.4,ebur128=metadata=1,ametadata=mode=print:key=lavfi.r128.I:file=-'
    const { stdout } = await runCommand('ffmpeg', ['-v', 'error', ...source, '-af', meter, '-f', 'null', '-'],
      { signal, input, maxBuffer: Infinity })
    const loudness = Number(stdout.match(/lavfi\.r128\.I=(\S+)\s*$/)?.[1])
    if (!Number.isFinite(loudness)) throw new TraceframeError('FFmpeg did not report the narration loudness.', { code: 'VOICE_FAILED' })
    return loudness
  }

  // Limit peaks at -1.5 dB with 4× oversampling. FFmpeg 5.0 lacks alimiter's latency option. Flush its
  // lookahead and trim the delay (one sample less than the window) to keep the speech on the recording clock.
  function render(db, attack, release) {
    const peakRate = 192000
    const lookahead = peakRate * attack / 1000 - 1
    const length = Math.round(track.length * 48000 / rate)
    const filter = `aresample=${peakRate},volume=${db}dB,apad=pad_len=${lookahead},` +
      `alimiter=limit=${10 ** (-1.5 / 20)}:attack=${attack}:release=${release}:level=0,atrim=start_sample=${lookahead},` +
      `aresample=48000,apad=whole_len=${length},atrim=end_sample=${length}`
    return runCommand('ffmpeg', ['-v', 'error', ...raw, '-af', filter, '-y', path], { signal, input: samples })
  }
}

// When a line's action left the page as it was: no new picture from its first press, or from its first action if it pressed
// nothing, until SETTLE seconds after the line and its action end. A line whose action used a pointer or scroll helper
// but made no pointer press is not judged, since pointing at something need not change the page. Keyboard shortcuts
// don't count as pointer presses. Only actions during the line count; the first picture, from before anything happened,
// never counts.
function unchangedPage(line, end, trace, pictures) {
  if (!line.acted) return undefined
  const actionEnd = Math.max(line.actionEndedAt ?? -Infinity, line.click?.at ?? -Infinity)
  const actionStart = line.firstCueAt ?? line.calledAt
  const during = ({ at }) => at >= actionStart && at <= actionEnd
  const pressed = pointerPresses(trace).find(during)
  if (!pressed && trace.targets.some(during)) return undefined
  const from = pressed?.at ?? actionStart, until = Math.max(end, actionEnd) + SETTLE
  return pictures.some(({ at }, index) => index > 0 && at > from && at <= until) ? undefined : { from, until }
}
