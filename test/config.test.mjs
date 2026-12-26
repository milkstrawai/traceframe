import test from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'

import { createAudioConfig, createConfig, createPageConfig } from '../src/config.mjs'

const base = {
  flow: fileURLToPath(new URL('../examples/fixture-flow.mjs', import.meta.url)),
  url: 'file:///tmp/fixture.html',
}

test('requires MP4 output paths', () => {
  assert.throws(() => createConfig({ ...base, output: 'recording.webm' }), /\.mp4 extension/)
})

test('returns a configuration error when called without options', () => {
  assert.throws(() => createConfig(), /A flow file is required/)
})

test('applies the draft preset', () => {
  const config = createConfig({ ...base, preset: 'draft' })
  assert.deepEqual([config.viewport, config.video, config.scale], [{ width: 1280, height: 800 }, { width: 1280, height: 800, fps: 30 }, 1])
})

test('the 14-inch MacBook Pro preset captures native pixels at 60 FPS', () => {
  const config = createConfig({ ...base, preset: 'macbook-14' })
  assert.deepEqual(config.viewport, { width: 1512, height: 982 })
  assert.deepEqual(config.video, { width: 3024, height: 1964, fps: 60 })
})

test('sizes the video as the viewport times the scale', () => {
  const config = createConfig({ ...base, preset: 'draft', scale: 2 })
  assert.deepEqual(config.video, { width: 2560, height: 1600, fps: 30 })
})

test('rejects unsupported frame rates, negative post-roll lengths, and zero flow timeouts', () => {
  assert.throws(() => createConfig({ ...base, fps: 24 }), /FPS must be 30 or 60/)
  assert.throws(() => createConfig({ ...base, postRoll: -1 }), /Post-roll must be 0 or more seconds/)
  assert.throws(() => createConfig({ ...base, flowTimeout: 0 }), /Flow timeout must be more than 0 seconds/)
})

test('caps ready and flow timeouts at the longest whole-second Node timer', () => {
  const { readyTimeout, flowTimeout } = createConfig({ ...base, readyTimeout: 1e7, flowTimeout: 1e7 })
  for (const seconds of [readyTimeout, flowTimeout]) assert.equal(seconds, Math.floor((2 ** 31 - 1) / 1000))
})

test('rejects preset names that are not presets', () => {
  assert.throws(() => createConfig({ ...base, preset: 'constructor' }), /Unknown preset: constructor/)
})

test('accepts numbers only', () => {
  assert.throws(() => createConfig({ ...base, scale: '2' }), /Scale must be 1 or 2/)
  assert.throws(() => createConfig({ ...base, fps: '60' }), /FPS must be 30 or 60/)
  assert.throws(() => createConfig({ ...base, flowTimeout: '300' }), /Flow timeout must be more than 0 seconds/)
})

test('both recording paths accept an optional app build label', () => {
  for (const configure of [options => createConfig({ ...base, ...options }), options => createPageConfig({ page, ...options })]) {
    assert.equal(configure({}).appBuild, undefined)
    assert.equal(configure({ appBuild: 'demo-42' }).appBuild, 'demo-42')
    for (const appBuild of ['', '  ', 42]) assert.throws(() => configure({ appBuild }), { code: 'INVALID_CONFIG' })
  }
})

test('automatic zoom is opt-in for either recording API', () => {
  for (const configure of [options => createConfig({ ...base, ...options }), options => createPageConfig({ page, ...options })]) {
    assert.equal(configure({}).autoZoom, false)
    assert.equal(configure({ autoZoom: true }).autoZoom, true)
    assert.throws(() => configure({ autoZoom: 'false' }), { code: 'INVALID_CONFIG' })
  }
})

test('capture quality and diagnostics are explicit settings for both recording APIs', () => {
  for (const configure of [(options) => createConfig({ ...base, ...options }), (options) => createPageConfig({ page, ...options })]) {
    assert.equal(configure({}).keepLoadingFlashes, false)
    assert.equal(configure({ keepLoadingFlashes: true }).keepLoadingFlashes, true)
    assert.throws(() => configure({ keepLoadingFlashes: 'false' }), { code: 'INVALID_CONFIG' })
    assert.equal(configure({}).captureQuality, 85)
    assert.equal(configure({}).captureDiagnostics, false)
    assert.equal(configure({ captureQuality: 80, captureDiagnostics: true }).captureQuality, 80)
    assert.equal(configure({ captureDiagnostics: true }).captureDiagnostics, true)
    for (const captureQuality of [0, 101, 80.5, '80', NaN]) {
      assert.throws(() => configure({ captureQuality }), { code: 'INVALID_CONFIG' })
    }
    assert.throws(() => configure({ captureDiagnostics: 'true' }), { code: 'INVALID_CONFIG' })
  }
})

const page = { viewportSize: () => ({ width: 640, height: 480 }), screencast: {}, isClosed: () => false }

test('both recording APIs reject unknown options and name the key without its value', () => {
  assert.throws(() => createConfig({ ...base, viewportWidht: 300 }),
    { code: 'INVALID_CONFIG', message: 'Unknown option "viewportWidht" in record() options.' })
  assert.throws(() => createPageConfig({ paeg: page }),
    { code: 'INVALID_CONFIG', message: 'Unknown option "paeg" in recordPage() options.' })
  assert.throws(() => createConfig({ ...base, audio: { path: 'audio.wav', ofset: 2 } }),
    { code: 'INVALID_CONFIG', message: 'Unknown option "ofset" in audio.' })
})

test('existing-page settings use the caller viewport with explicit scale and fps', () => {
  const config = createPageConfig({ page })
  assert.deepEqual(config.video, { width: 640, height: 480, fps: 30 })
  assert.deepEqual(createPageConfig({ page, scale: 2, fps: 60 }).video, { width: 1280, height: 960, fps: 60 })
})

test('existing-page settings reject implicit browser setup and unfixed viewports', () => {
  assert.throws(() => createPageConfig(), { code: 'INVALID_CONFIG' })
  assert.throws(() => createPageConfig({ page: { ...page, viewportSize: () => null } }), /fixed viewport/)
  assert.throws(() => createPageConfig({ page: { ...page, isClosed: () => true } }), /closed/)
  assert.doesNotThrow(() => createPageConfig({ page, preset: undefined }))
  for (const key of ['url', 'browser', 'gpu', 'storageState', 'readyTimeout', 'viewportWidth', 'viewportHeight', 'preset']) {
    assert.throws(() => createPageConfig({ page, [key]: 'unused' }), { code: 'INVALID_CONFIG', message: new RegExp(`does not accept ${key}`) })
  }
})

test('at scale 1, refuses an odd viewport, which the video encoder cannot take', () => {
  assert.throws(() => createConfig({ ...base, scale: 1, viewportWidth: 641 }), { code: 'INVALID_CONFIG', message: /must be even/ })
  assert.throws(() => createConfig({ ...base, scale: 1, viewportHeight: 401 }), { code: 'INVALID_CONFIG', message: /must be even/ })
  assert.throws(() => createPageConfig({ page: { ...page, viewportSize: () => ({ width: 641, height: 480 }) } }), { code: 'INVALID_CONFIG', message: /must be even/ })
  // At scale 2, the video is twice the viewport, so it is even either way.
  assert.deepEqual(createConfig({ ...base, scale: 2, viewportWidth: 641, viewportHeight: 401 }).video, { width: 1282, height: 802, fps: 60 })
})

test('GPU mode defaults to auto and accepts only auto or off', () => {
  assert.equal(createConfig(base).gpu, 'auto')
  assert.equal(createConfig({ ...base, gpu: 'off' }).gpu, 'off')
  for (const gpu of [true, false, 'on', '', 1]) assert.throws(() => createConfig({ ...base, gpu }), { code: 'INVALID_CONFIG' })
})

test('both recording paths normalize external audio with an explicit offset', () => {
  for (const configure of [(options) => createConfig({ ...base, ...options }), (options) => createPageConfig({ page, ...options })]) {
    assert.deepEqual(configure({ audio: { path: 'sound.wav' } }).audio, { path: resolve('sound.wav'), offset: 0 })
    assert.deepEqual(configure({ audio: { path: 'sound.wav', offset: -0.125 } }).audio, { path: resolve('sound.wav'), offset: -0.125 })
    const audio = () => ({ path: 'sound.wav' })
    assert.equal(configure({ audio }).audio, audio)
    for (const invalid of [null, true, 'sound.wav', {}, { path: '' }, { path: 4 }, { path: 'sound.wav', offset: '1' }, { path: 'sound.wav', offset: NaN }, { path: 'sound.wav', offset: Infinity }]) {
      assert.throws(() => configure({ audio: invalid }), { code: 'INVALID_CONFIG' })
    }
    assert.throws(() => configure({ output: 'same.mp4', audio: { path: 'same.mp4' } }), /different paths/)
    for (const name of ['capture.mkv', 'capture.webm', 'render.filter', 'audio.filter', 'failure.png', 'failure.json', 'narration.wav', 'clicks.pcm']) {
      assert.throws(() => configure({ runDirectory: 'take', audio: { path: `take/${name}` } }), /reserved recording file/)
    }
  }
})

test('callback audio cannot use a reserved file in a relative temporary directory', () => {
  // record() checks callback audio against its temporary directory, which is relative when TMPDIR is.
  for (const name of ['capture.mkv', 'capture.webm', 'render.filter', 'audio.filter', 'failure.png', 'failure.json', 'narration.wav', 'clicks.pcm']) {
    assert.throws(() => createAudioConfig({ path: `traceframe-take/${name}` }, resolve('video.mp4'), 'traceframe-take'), /reserved recording file/)
  }
})

test('both recording APIs validate the x264 quality, speed and thread budget', () => {
  for (const config of [opts => createConfig({ ...base, ...opts }), opts => createPageConfig({ page, ...opts })]) {
    const defaults = config({})
    assert.deepEqual([defaults.crf, defaults.encoderPreset, defaults.encoderThreads], [16, 'veryfast', 0])
    const chosen = config({ crf: 22, encoderPreset: 'slow', encoderThreads: 2 })
    assert.deepEqual([chosen.crf, chosen.encoderPreset, chosen.encoderThreads], [22, 'slow', 2])
    for (const bad of [{ crf: 52 }, { encoderPreset: 'quick' }, { encoderThreads: -1 }]) {
      assert.throws(() => config(bad), { code: 'INVALID_CONFIG' })
    }
  }
})

test('pointer effects are independent and opt-in for both recording APIs', () => {
  for (const configure of [options => createConfig({ ...base, ...options }), options => createPageConfig({ page, ...options })]) {
    const defaults = configure({})
    assert.deepEqual([defaults.adaptiveCursor, defaults.hideIdleCursor, defaults.clickVolume], [false, false, 0])
    const enabled = configure({ adaptiveCursor: true, hideIdleCursor: true, clickSound: true })
    assert.deepEqual([enabled.adaptiveCursor, enabled.hideIdleCursor, enabled.clickVolume], [true, true, 1])
    for (const key of ['adaptiveCursor', 'hideIdleCursor', 'clickSound']) {
      assert.throws(() => configure({ [key]: 'false' }), { code: 'INVALID_CONFIG' })
    }
    assert.equal(configure({ clickVolume: 1 }).clickVolume, 0)
    for (const clickVolume of [0, 0.5, 2]) assert.equal(configure({ clickSound: true, clickVolume }).clickVolume, clickVolume)
    for (const clickVolume of [-1, 2.1, '1', NaN, null]) assert.throws(() => configure({ clickVolume }), { code: 'INVALID_CONFIG' })
  }
})
