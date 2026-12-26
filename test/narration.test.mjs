import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import { runCommand } from '../src/ffmpeg.mjs'
import { createTrace, secondsSince } from '../src/flow.mjs'
import { createNarration } from '../src/narration.mjs'
import { noise } from './helpers.mjs'

const RATE = 8000
const LINE = 'Open the settings, then press Save.'
const clip = (...seconds) => noise(RATE, ...seconds)
// Timers can end a millisecond before they are due by the clock, and tens of milliseconds after on a busy machine.
const EARLY = 0.002
const LATE = 0.15

function assertStartTime(start, calledAt) {
  // Round to the clock's millisecond precision after subtracting the word offset.
  const offset = Math.round((start - calledAt) * 1000) / 1000
  assert.ok(offset >= -EARLY && offset < LATE, `started ${offset} s after the call`)
}

// A narration whose clips come from `clips` by text, after `latency` seconds, with a flow clock that started
// `elapsed` seconds ago (negative: still to come). click() moves for `move` seconds (its duration unless set),
// dwells, waits for its line's `beforePress`, and returns when it pressed, as the flow's click does.
function setup({ clips, latency = 0, elapsed = 0, move, drawCaptions } = {}) {
  const narration = createNarration({ rate: RATE, speak: async (text) => { await delay(latency * 1000); return clips[text] }, drawCaptions })
  const clock = Date.now() - elapsed * 1000
  const clicks = []
  const click = async (target, { duration = 0.5, dwell = 0.25 }, line) => {
    const setOff = secondsSince(clock)
    await delay(((move ?? duration) + dwell) * 1000)
    await line.beforePress()
    line.signal.throwIfAborted()
    clicks.push({ target, setOff, at: secondsSince(clock) })
    return clicks.at(-1).at
  }
  return { narration, clock, clicks, say: narration.narrator({ clock, click }) }
}

test('speaks from the call and returns after the speech, a short gap and the actions alongside', async () => {
  const { narration, say, clock } = setup({ clips: { 'Hello.': clip(0, 0.4), 'Next.': clip(0, 0.2) } })
  await say('Hello.')
  const afterFirst = secondsSince(clock)
  assert.ok(afterFirst >= 0.7 - EARLY && afterFirst < 1.2, `returned after ${afterFirst}`)
  assert.ok(narration.lines[0].start < LATE)
  await say('Next.', () => delay(600))
  assert.ok(secondsSince(clock) - afterFirst >= 0.6 - EARLY)
  assert.ok(Math.abs(narration.lines[1].start - afterFirst) < LATE)
})

// "then" starts 1.35 seconds into this clip, about where the text alone puts it.
const THEN_AT_1_35 = clip(0.25, 0.8, 0.3, 0.9, 0.4)

test('compares the action completion with the mixed audio interval, even during the gap or a slow synthesis', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-timing-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const warn = t.mock.method(console, 'error', () => {})
  const { narration, say, clock } = setup({ clips: { 'Short.': clip(0, 0.1) }, latency: 0.6 })
  let finished
  await say('Short.', async () => { await delay(220); finished = secondsSince(clock) })
  await say('Short.', () => {})
  // The synced click delays this line well past the end of its during action.
  await say('Short.', { click: {}, on: 'Short', duration: 0.4, during: () => delay(220) })
  await say('Short.', { cues: [{ on: 'Short', run: () => delay(220) }] })
  // The page changed throughout, so only the overrun is reported.
  const pictures = Array.from({ length: 50 }, (_, index) => ({ at: index / 10 }))
  const { audio: { spoken } } = await narration.finish({ directory, trace: createTrace({ x: 0, y: 0 }), pictures, captions: false })
  assert.equal(spoken.length, 4)
  assert.ok(spoken[0].overrun > 0.1)
  assert.ok(Math.abs(spoken[0].end + spoken[0].overrun - finished) < 0.02)
  assert.equal(spoken[1].overrun, 0)
  assert.equal(spoken[2].overrun, 0)
  assert.ok(spoken[3].overrun > 0.1)
  assert.equal(warn.mock.callCount(), 2)
  assert.match(warn.mock.calls[0].arguments[0], /during action for narration line 1/)
  assert.match(warn.mock.calls[1].arguments[0], /A cue for narration line 4/)
})

test('focus measures the visible group before the action and follows the speech even without captions', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-focus-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { narration, say } = setup({ clips: { 'Compare.': clip(0, 0.2) } })
  for (const focus of [[], [null], 'invalid']) {
    await assert.rejects(say('Compare.', { focus }), { code: 'INVALID_FLOW' })
  }
  const hidden = { boundingBox: () => null, toString: () => "locator('li:has(#balance)')" }
  await assert.rejects(say('Compare.', { focus: [hidden] }), { code: 'FLOW_TARGET_MISSING', message: /focus.*#balance.*before this line/ })
  let offset = 0
  const target = x => ({ boundingBox: async () => ({ x: x + offset, y: 60, width: 80, height: 30 }) })
  await say('Compare.', { focus: [target(100), target(260)], during: () => { offset++ } })
  const { focus, audio } = await narration.finish({ directory, trace: createTrace({ x: 0, y: 0 }), pictures: [{ at: 0 }, { at: 0.1 }], captions: false })
  const [{ start, end }] = audio.spoken
  assert.deepEqual(focus, [{ start, end, box: { x: 100, y: 60, width: 240, height: 30 } }])
  assert.equal(audio.spoken[0].focus, undefined)
})

test('presses as the clicked word is said', async () => {
  const { narration, say, clicks, clock } = setup({ clips: { [LINE]: THEN_AT_1_35 }, elapsed: 5 })
  const calledAt = secondsSince(clock)
  await say(LINE, { click: 'Save button', on: 'then', duration: 0.2, dwell: 0 })
  const [line] = narration.lines
  assert.equal(clicks[0].target, 'Save button')
  assert.ok(Math.abs(line.start + 1.35 - clicks[0].at) < 1e-9)
  assertStartTime(line.start, calledAt)
})

test('starts callbacks at successive spoken words even during a slow first callback', async () => {
  const text = 'Go now, go now.'
  const { narration, clock, say } = setup({ clips: { [text]: clip(0.05, 0.25, 0.2, 0.3) }, latency: 0.25 })
  const times = []
  const done = Promise.withResolvers()
  await say(text, { captionText: 'Twice', cues: [
    { on: 'GO NOW', run: () => { times.push(secondsSince(clock)); return done.promise } },
    { on: 'go', run: () => { times.push(secondsSince(clock)); done.resolve() } },
  ] })
  const [line] = narration.lines
  assert.ok(line.start >= 0.2 - EARLY)
  assert.equal(times.length, 2)
  for (const [i, offset] of [0.05, 0.5].entries()) {
    assert.ok(Math.abs(times[i] - line.start - offset) < LATE, `cue ${i} at ${times[i] - line.start}`)
  }
})

test('rejects invalid or out-of-order cues before starting speech or callbacks', async () => {
  const say = createNarration({ rate: RATE, speak: () => assert.fail('synthesized') }).narrator({ clock: Date.now() })
  const cue = { on: 'Save', run: () => assert.fail('ran') }
  for (const cues of [null, [], {}, [null], [{ on: 'Save' }], [{ ...cue, run: true }], [{ ...cue, on: ' ' }],
    [cue, cue], [cue, { ...cue, on: 'Open' }], [{ ...cue, on: 'Apply' }], [{ ...cue, hover: 'selector' }]]) {
    await assert.rejects(say(LINE, { cues, captionText: 'Apply' }), { code: 'INVALID_FLOW' })
  }
  await assert.rejects(say(LINE, { cues: [cue], click: {}, on: 'Open' }), { code: 'INVALID_FLOW' })
  await assert.rejects(say(LINE, { cues: [cue], during() {} }), { code: 'INVALID_FLOW' })
})

test('cancelling a cued line prevents later moves and callbacks', async () => {
  const controller = new AbortController()
  const { narration, clock } = setup({ clips: { [LINE]: clip(0, 0.3) } })
  const events = []
  const say = narration.narrator({ clock, signal: controller.signal, point: () => events.push('hover') })
  await assert.rejects(say(LINE, { cues: [
    { on: 'Open', run: () => controller.abort() },
    { on: 'settings', hover: { boundingBox() {} }, run: () => events.push('run') },
    { on: 'Save', hover: { boundingBox() {} }, run: () => events.push('run') },
  ] }), { name: 'AbortError' })
  await delay(350)
  // The first approach can begin before "Open", but the second must never start.
  assert.ok(events.length <= 1 && !events.includes('run'))
  assert.equal(narration.lines.length, 0)
})

test('a cue failure cancels later cues and a caught failure leaves the next line usable', async () => {
  const { narration, say } = setup({ clips: { [LINE]: clip(0, 0.24), 'Next.': clip(0, 0.08) } })
  const failure = new Error('animation failed')
  let fired = false
  await assert.rejects(say(LINE, { cues: [
    { on: 'Open', run: async () => { throw failure } },
    { on: 'Save', run: () => { fired = true } },
  ] }), error => error === failure)
  await say('Next.')
  assert.equal(fired, false)
  assert.deepEqual(narration.lines.map(line => line.text), ['Next.'])
})

test('sets off for a clicked word by the text guess while the audio is not ready yet', async () => {
  const { narration, say, clicks, clock } = setup({ clips: { [LINE]: THEN_AT_1_35 }, latency: 1.5, elapsed: 5 })
  const calledAt = secondsSince(clock)
  await say(LINE, { click: {}, on: 'then', duration: 0.2, dwell: 0 })
  assert.ok(clicks[0].setOff - calledAt < 1.4)
  // The press waits for the audio, so the line starts a little after the call.
  assert.ok(Math.abs(narration.lines[0].start + 1.35 - clicks[0].at) < 1e-9)
  assert.ok(clicks[0].at - calledAt >= 1.49)
})

test('waits on the target when the pointer is already there', async () => {
  const { narration, say, clicks, clock } = setup({ clips: { 'First.': clip(0, 0.5), [LINE]: THEN_AT_1_35 }, elapsed: 5, move: 0 })
  await say('First.')
  const calledAt = secondsSince(clock)
  await say(LINE, { click: {}, on: 'then', duration: 0.8 })
  const [first, second] = narration.lines
  assertStartTime(second.start, calledAt)
  assert.ok(second.start >= first.start + 0.5)
  assert.ok(Math.abs(second.start + 1.35 - clicks[0].at) < 1e-9)
})

test('speaks one line at a time, even when a say() is not awaited', async () => {
  const { narration, say } = setup({ clips: { 'One.': clip(0, 0.5), [LINE]: THEN_AT_1_35 }, elapsed: 5 })
  const first = say(LINE, { click: {}, on: 'then', duration: 0.2, dwell: 0 })
  await Promise.all([first, say('One.')])
  const [clicked, plain] = narration.lines
  assert.equal(clicked.text, LINE)
  assert.ok(plain.start >= clicked.start + THEN_AT_1_35.length / RATE + 0.3 - EARLY)
})

test('refuses a say() it cannot follow', async () => {
  const { say } = setup({ clips: {} })
  await assert.rejects(say(''), { code: 'INVALID_FLOW', message: /needs the text/ })
  await assert.rejects(say(LINE, { on: 'Save' }), { code: 'INVALID_FLOW', message: /both click and on/ })
  await assert.rejects(say(LINE, { click: {} }), { code: 'INVALID_FLOW', message: /both click and on/ })
  await assert.rejects(say(LINE, { click: {}, on: 'Cancel' }), { code: 'INVALID_FLOW', message: /"Cancel" is not in/ })
  for (const captionText of ['', ' ', null, 5]) {
    await assert.rejects(say(LINE, { captionText }), { code: 'INVALID_FLOW', message: /captionText/ })
  }
  await assert.rejects(say(LINE, { captionText: 'Apply change', click: {}, on: 'Apply' }), { code: 'INVALID_FLOW', message: /is not in/ })
  await assert.rejects(say(LINE, { caption: 'left' }), { code: 'INVALID_FLOW', message: /top or bottom/ })
})

test('rejects at once with a failing action, before the audio is ready', async () => {
  const { say, clock } = setup({ clips: { 'Hello.': clip(0, 0.2) }, latency: 0.5 })
  const failure = new Error('action failed')
  await assert.rejects(say('Hello.', async () => { throw failure }), (error) => error === failure)
  assert.ok(secondsSince(clock) < 0.3)
})

test('a failing action stops the click its line planned', async () => {
  const { say, clicks, clock } = setup({ clips: { [LINE]: THEN_AT_1_35 } })
  const failure = new Error('action failed')
  await assert.rejects(say(LINE, { click: {}, on: 'then', duration: 0.2, dwell: 0, during: async () => { await delay(100); throw failure } }), (error) => error === failure)
  assert.ok(secondsSince(clock) < 0.5)
  await delay(1500)
  assert.deepEqual(clicks, [])
})

for (const [kind, options] of [['plain', {}], ['clicked', { click: {}, on: 'Failing' }]]) {
  test(`after a failed ${kind} line that the flow catches, the next line waits for its audio and replaces it`, async () => {
    const { narration, say, clock } = setup({ clips: { 'Failing.': clip(0, 0.4), 'Next.': clip(0, 0.2) }, latency: 0.5 })
    const failure = new Error('action failed')
    await assert.rejects(say('Failing.', { ...options, during: async () => { throw failure } }), (error) => error === failure)
    await say('Next.')
    assert.deepEqual(narration.lines.map((line) => line.text), ['Next.'])
    assert.ok(narration.lines[0].start >= 0.45, `next line at ${narration.lines[0].start}`)
    assert.ok(secondsSince(clock) >= 1 - EARLY)
  })
}

test('a line whose action fails while it is spoken is left out, and the next line takes its place', async () => {
  const { narration, say } = setup({ clips: { 'Failing.': clip(0, 2), 'Next.': clip(0, 0.2) } })
  const failure = new Error('action failed')
  await assert.rejects(say('Failing.', async () => { await delay(300); throw failure }), (error) => error === failure)
  await say('Next.')
  assert.deepEqual(narration.lines.map((line) => line.text), ['Next.'])
  assert.ok(narration.lines[0].start < 0.3 + LATE, `next line at ${narration.lines[0].start}`)
})

test('lays the lines out on one track and places each caption', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-narration-'))
  try {
    const bottom = (x, width) => ({ box: { x, y: 715, width, height: 53 }, image: { x: x - 24, y: 691 } })
    let drawn
    const drawCaptions = async (options) => {
      drawn = options
      return [bottom(400, 480), bottom(500, 280), bottom(500, 280)]
    }
    const clips = { 'One.': clip(0.1, 0.3, 0.1), 'Two.': clip(0.1, 0.3, 0.1), 'Three.': clip(0.1, 0.3, 0.1) }
    const { narration, say, clock } = setup({ clips, drawCaptions })
    const trace = createTrace({ x: 20, y: 20 })
    await say('One.')
    // Then an element in use sits where the captions would go at the bottom: the third moves to the top, but the
    // flow asks for the bottom for the second.
    trace.targets.push({ at: secondsSince(clock), box: { x: 560, y: 690, width: 160, height: 40 } })
    await say('Two.', { caption: 'bottom', captionText: '2' })
    await say('Three.')
    const viewport = { width: 1280, height: 800 }
    // Where the page changed is asked for each caption whose position is not fixed.
    let asked
    const changes = async (intervals) => { asked = intervals; return intervals.map(() => undefined) }
    const { audio, captions } = await narration.finish({ directory, trace, changes, viewport, scale: 2, captions: true })
    assert.deepEqual(asked, [{ start: audio.spoken[0].start, end: audio.spoken[0].end }, undefined, { start: audio.spoken[2].start, end: audio.spoken[2].end }])

    assert.deepEqual(drawn, { texts: ['One.', '2', 'Three.'], viewport, scale: 2, paths: captions.map((caption) => caption.path) })
    assert.deepEqual(captions.map(({ x, y }) => ({ x, y })), [{ x: 752, y: 1382 }, { x: 952, y: 1382 }, { x: 952, y: 16 }])
    // The camera needs the final top position with 12 CSS pixels of clearance, even at scale 2.
    assert.deepEqual(captions[2].box, { x: 488, y: 20, width: 304, height: 77 })
    assert.ok(captions.every(({ start, end }) => Math.abs(end - start - 0.5) < 1e-9))
    // The track says when each line is spoken, for turning other audio down under it.
    assert.deepEqual(audio.spoken.map(({ start, end }) => ({ start, end })), captions.map(({ start, end }) => ({ start, end })))
    assert.equal(audio.spoken[1].text, 'Two.')
    assert.equal(audio.spoken[1].captionText, '2')
    // Each line is loud where it was placed and the track is quiet between the lines.
    const pcm = join(directory, 'narration.pcm')
    await runCommand('ffmpeg', ['-v', 'error', '-i', audio.path, '-ac', '1', '-ar', String(RATE), '-f', 's16le', pcm])
    const samples = new Int16Array((await readFile(pcm)).buffer)
    const loudness = (from, to) => Math.max(...samples.subarray(Math.round(from * RATE), Math.round(to * RATE)).map(Math.abs))
    for (const line of narration.lines) assert.ok(loudness(line.start + 0.15, line.start + 0.35) > 3000)
    assert.ok(loudness(narration.lines[0].start + 0.55, narration.lines[1].start + 0.05) < 300)
    assert.deepEqual(await narration.finish({ directory, trace, viewport, scale: 2, captions: false }), { audio })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('levels narration to -16 LUFS even after a silent opening, without clipping or shifting the speech', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-level-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  // At the voice's sample rate, a quiet tone with one peak, then several peaks that turn down much of the line.
  // The short lines end on sound, so the meter needs its full tail to decide whether to retry after limiting.
  const rate = 24000
  for (const [start, duration, level, peaks] of [
    [0, 2, 0.04, [1]],
    [3.5, 2, 0.04, [1]],
    [3.5, 2, 0.01, [0.25, 0.75, 1.25, 1.75]],
    [0, 0.25, 0.04, [0.125]],
    [3.5, 0.25, 0.04, [0.125]],
    [3.5, 0.08, 0.04, []],
  ]) {
    const samples = Float32Array.from({ length: duration * rate }, (_, i) => level * Math.sin(2 * Math.PI * 440 * i / rate))
    for (const at of peaks) samples[at * rate] = 0.8
    const narration = createNarration({ rate })
    narration.lines.push({ text: LINE, start, samples })
    const { audio } = await narration.finish({ directory })
    // Give the meter a full block after the last sound, as in a take with post-roll.
    const { stderr, stdout } = await runCommand('ffmpeg', ['-nostats', '-i', audio.path,
      '-af', 'apad=pad_dur=0.4,ebur128=peak=true:framelog=verbose', '-f', 's16le', '-'], { encoding: 'buffer' })
    const loudness = Number(stderr.toString().match(/I:\s+(-?[\d.]+) LUFS/)[1])
    const peak = Number(stderr.toString().match(/Peak:\s+(-?[\d.]+) dBFS/)[1])
    assert.ok(Math.abs(loudness + 16) < 1, `${loudness} LUFS after ${start} s`)
    assert.ok(peak <= -1, `peak ${peak} dBFS`)
    assert.equal(stdout.length / 2, Math.round((start + duration + 0.4) * 48000))
    for (const at of peaks) assert.ok(stdout.readInt16LE((start + at) * 48000 * 2) > 24000)
  }
})

test('flags a line whose action left the page unchanged, from its first press until a second after it', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-unchanged-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const warn = t.mock.method(console, 'error', () => {})
  const texts = ['Press a key.', 'Press the next.', 'Point at it.', 'Click it.', 'Turn it blue.', 'Just talk.', 'Wait for it.', 'Wait longer.']
  const { narration, say, clock } = setup({ clips: Object.fromEntries(texts.map(text => [text, clip(0, 0.1)])) })
  const trace = createTrace({ x: 0, y: 0 })
  const now = () => secondsSince(clock)
  await say(texts[0], () => {})
  await say(texts[1], () => {})
  await delay(1000)
  // Pointing at something, with or without moving the pointer, is not judged.
  await say(texts[2], () => { trace.targets.push({ at: now(), box: { x: 0, y: 0, width: 10, height: 10 } }) })
  await say(texts[3], async () => { await delay(50); trace.clicks.push({ at: now() }) })
  await delay(1000)
  await say(texts[4], () => {})
  // A click after the line is not its own.
  trace.clicks.push({ at: now() })
  // A line with no action is not judged.
  await say(texts[5])
  await say(texts[6], () => {})
  await delay(1000)
  await say(texts[7], () => {})
  const [first, , , click, blue, , slow, slower] = narration.lines
  const end = line => line.start + line.samples.length / RATE
  const pictures = [
    // The first frame, before anything happened.
    0,
    // The second line's result, after the first line's second is up.
    end(first) + 1.2,
    // A hover change just before the press, and nothing after it.
    trace.clicks[0].at - 0.01,
    // The blue page, before the click that followed its line.
    blue.calledAt + 0.05,
    // Results 0.8 and 1.5 seconds after their lines.
    end(slow) + 0.8, end(slower) + 1.5,
  ].map(at => ({ at }))
  assert.ok(click.calledAt <= pictures[2].at && pictures[3].at < trace.clicks[1].at)
  const { audio: { spoken } } = await narration.finish({ directory, trace, pictures, captions: false })
  assert.deepEqual(spoken.map(line => line.pageUnchanged), [true, undefined, undefined, true, undefined, undefined, undefined, true])
  assert.deepEqual(warn.mock.calls.map(call => call.arguments[0].match(/line (\d+) ran an action, but the page did not change/)?.[1]), ['1', '4', '8'])
})

test('a change after a drag counts even if a click follows on the same line', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-drag-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const { narration, say, clock } = setup({ clips: { 'Move and confirm.': clip(0, 0.2) } })
  const trace = createTrace({ x: 0, y: 0 })
  await say('Move and confirm.', async () => {
    trace.drags.push({ at: secondsSince(clock) })
    await delay(50)
    trace.clicks.push({ at: secondsSince(clock) })
  })
  const pictures = [{ at: 0 }, { at: trace.drags[0].at + 0.02 }]
  const { audio: { spoken } } = await narration.finish({ directory, trace, pictures, captions: false })
  assert.equal(spoken[0].pageUnchanged, undefined)
})

test('a page change before the first cue cannot hide a missing animation', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-unchanged-cue-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  t.mock.method(console, 'error', () => {})
  const { narration, say } = setup({ clips: { 'Now.': clip(0.2, 0.15) } })
  await say('Now.', { cues: [{ on: 'Now', run() {} }] })
  const pictures = [{ at: 0 }, { at: narration.lines[0].start + 0.1 }]
  const { audio: { spoken } } = await narration.finish({ directory, trace: createTrace({ x: 0, y: 0 }), pictures, captions: false })
  assert.equal(spoken[0].pageUnchanged, true)
})

test("the first frame is never a change, even when the take's clock runs ahead of Node's", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-unchanged-first-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  t.mock.method(console, 'error', () => {})
  // The first frame's time is Chromium's, here 50 ms ahead, so the first line is called "before" it.
  const { narration, say } = setup({ clips: { 'Press a key.': clip(0, 0.1) }, elapsed: -0.05 })
  await say('Press a key.', () => {})
  assert.ok(narration.lines[0].calledAt < 0)
  const { audio: { spoken } } = await narration.finish({ directory, trace: createTrace({ x: 0, y: 0 }), pictures: [{ at: 0 }], captions: false })
  assert.equal(spoken[0].pageUnchanged, true)
})

test('a line said as the take begins starts at the first frame, even when that frame came from a clock ahead of Node', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-narration-'))
  try {
    // The first frame's time is Chromium's, here 50 ms ahead of Node's clock, so the line is said "before" it.
    const { narration, say } = setup({ clips: { 'One.': clip(0.1, 0.3, 0.1) }, elapsed: -0.05 })
    await say('One.')
    const { audio } = await narration.finish({ directory, captions: false })
    assert.deepEqual(audio.spoken, [{ text: 'One.', start: 0, end: 0.5, overrun: 0 }])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('stops drawing captions when the recording is cancelled', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-narration-'))
  try {
    // The recording is cancelled once drawing has started, and drawing never ends by itself.
    const cancel = new AbortController()
    const drawCaptions = () => {
      cancel.abort()
      return new Promise(() => {})
    }
    const { narration, say } = setup({ clips: { 'One.': clip(0, 0.2) }, drawCaptions })
    await say('One.')
    const changes = async (intervals) => intervals.map(() => undefined)
    const finishing = narration.finish({ directory, trace: createTrace({ x: 0, y: 0 }), changes, viewport: { width: 320, height: 240 }, scale: 1, captions: true, signal: cancel.signal })
    await assert.rejects(finishing, { name: 'AbortError' })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('reports a voice-enabled flow that spoke no lines and makes no track', async (t) => {
  const warning = t.mock.method(console, 'error', () => {})
  const { narration } = setup({ clips: {} })
  assert.deepEqual(await narration.finish({ directory: tmpdir(), captions: true }), {})
  assert.match(warning.mock.calls[0].arguments[0], /flow spoke no lines/)
})

test('names a timed-out caption subject, keeping URL parameters private and other locator errors intact', async () => {
  const { say } = setup()
  const timeout = Object.assign(new Error('Timeout exceeded'), { name: 'TimeoutError' })
  for (const href of ['/order?token=private', 'order?token=private', '?token=private', 'order#token=private', 'order?ids[]=1&token=private']) {
    const avoid = { boundingBox: () => { throw timeout }, toString: () => `locator('a[href="${href}"]')` }
    await assert.rejects(say('Saved.', { avoid }), error => {
      assert.equal(error.code, 'FLOW_TARGET_MISSING')
      assert.equal(error.cause, timeout)
      assert.match(error.message, /avoid.*href/)
      assert.doesNotMatch(error.message, /private/)
      return true
    })
  }
  const button = { boundingBox: () => null, toString: () => "getByRole('dialog', { name: 'Discard changes?' }).locator('[data-action=discard]')" }
  await assert.rejects(say('Saved.', { avoid: button }), /Discard changes\?.*data-action=discard/)
  const strict = new Error('strict mode violation')
  await assert.rejects(say('Saved.', { avoid: { boundingBox: () => { throw strict } } }), error => error === strict)
})

test('checks avoidance on the active page only for automatic caption placement', async () => {
  const { narration, clock } = setup({ clips: { 'Saved.': clip(0, 0.01) } })
  const avoid = { boundingBox: () => assert.fail('inactive page measured') }
  const checkPage = () => { throw new Error('inactive page') }
  const say = narration.narrator({ clock, checkPage })
  await assert.rejects(say('Saved.', { avoid }), /inactive page/)
  await say('Saved.', { avoid, caption: 'top' })
  await narration.narrator({ clock, captions: false, checkPage })('Saved.', { avoid })
})
