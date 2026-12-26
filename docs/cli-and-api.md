# Commands and JavaScript API

[Install](../README.md#install) · [Record options](#record-options) · [Summary](#the-recording-summary) · [Scenes](#scenes) · [Review](#review-a-video) · [JavaScript](#javascript-api) · [Audio](#add-audio) · [Errors](#errors-and-cancellation)

## Commands

```text
traceframe record --url <url> --flow <flow.mjs> [--out <video.mp4>] [options]
traceframe scenes <manifest.json> [--out <video.mp4>] [--retake <scene-id> ...] [--progress]
traceframe review <summary.json>
traceframe prepare-voice
```

`record` saves a single take. `scenes` records missing takes and assembles a chaptered movie. Both print a JSON summary on success. Pass its **file path** to `review` to check the video. The [recording guide](recording-flows.md) shows how to save and use these files.

`prepare-voice` downloads and loads the [voice model](flow-api.md#voice-over). With `npx`, use `npx -y -p traceframe -p phonon-tts@0.7.1 traceframe prepare-voice`. Use the same prefix for narrated recordings and their review.

Use `-h` or `--help` for usage and defaults, and `-v` or `--version` for the package version.

## Record options

CLI paths and paths passed to `record()` resolve from the working directory. For `scenes`, put recording options in the [manifest](#scenes) using their JavaScript names.

Unknown option names fail before capture. Traceframe checks **every scene** before recording or reusing the first take. Keep your own metadata separate from the options and manifest.

| CLI | JavaScript | Meaning |
| --- | --- | --- |
| `--url <url>` | `url` | Required. Initial page URL. Use a `file://` URL for a local file. |
| `--flow <path>` | `flow` | Required. Path to a [flow module](flow-api.md). |
| `--out <path>` | `output` | Must end in `.mp4`. Defaults to `traceframe.mp4`. |
| `--app-build <label>` | `appBuild` | Nonempty string identifying the app build. Changing it invalidates saved scene takes. |
| `--preset <name>` | `preset` | [Viewport, scale, and FPS](#presets). Defaults to `standard`. |
| `--viewport-width <pixels>`, `--viewport-height <pixels>` | `viewportWidth`, `viewportHeight` | Positive whole CSS pixels. Both must be even at scale 1. |
| `--scale <1\|2>` | `scale` | Multiply the viewport dimensions by this factor. |
| `--fps <30\|60>` | `fps` | Encoded frames per second. |
| `--storage-state <path>` | `storageState` | [Playwright login state](recording-flows.md#save-and-switch-login-state). |
| `--browser <path>` | `browser` | Chromium executable. Overrides `CHROME_PATH` and Playwright’s bundled browser. Use Chrome 150+ for reliable scrolling in panels. |
| `--gpu <auto\|off>` | `gpu` | [Try hardware acceleration](performance.md#gpu-rendering) with software fallback (`auto`, default), or force software rendering (`off`). |
| `--ready-timeout <seconds>` | `readyTimeout` | Playwright timeout for navigation and individual operations in `ready`. Positive, default 30. |
| `--flow-timeout <seconds>` | `flowTimeout` | Total time for the flow, including waits and speech. Positive, default 120. |
| `--post-roll <seconds>` | `postRoll` | Extra recording after the flow. Zero or more, default 0.3. Even at zero, Traceframe allows up to 100 ms for a [final paint](performance.md#how-capture-works) and one frame to show it. |
| `--run-dir <path>` | `runDirectory` | Keep [raw capture and diagnostics](#run-directory). |
| `--audio <path>`, `--audio-offset <seconds>` | `audio` | [External audio](#add-audio) and its start time. Offset defaults to 0. |
| `--crf <0–51>` | `crf` | x264 quality. Lower values give higher quality. Default 16. |
| `--encoder-preset <name>` | `encoderPreset` | x264 speed. Default `veryfast`. |
| `--encoder-threads <count>` | `encoderThreads` | 0–256 threads. Default 0 selects automatically. |
| `--capture-quality <1–100>` | `captureQuality` | Chromium JPEG quality. Default 85. |
| `--auto-zoom` | `autoZoom` | [Zoom in on clicks](recording-flows.md#automatic-zoom) during export. Off by default. |
| `--keep-loading-flashes` | `keepLoadingFlashes` | Show [brief blank screens during navigation](recording-flows.md#loading-flashes) as captured. Off by default. |
| `--adaptive-cursor` | `adaptiveCursor` | [Enlarge the pointer](recording-flows.md#cursor-and-click-effects) by up to 40% in wide shots. Off by default. |
| `--hide-idle-cursor` | `hideIdleCursor` | Fade the pointer out during long pauses. Off by default. |
| `--click-sound` | `clickSound` | Add sounds to [clicks and drags](flow-api.md#pointer), [keyboard commands](flow-api.md#keyboard-shortcuts) and [typing](flow-api.md#typing). Off by default. |
| `--click-volume <0–2>` | `clickVolume` | Gain for mouse and keyboard sounds. Defaults to 1. Use 0.5 for half the amplitude or 0 to mute. |
| `--capture-diagnostics` | `captureDiagnostics` | Include [`captureStats`](performance.md#capture-diagnostics) in the summary. |
| `--progress` | `onProgress` | [Progress events](#progress) on stderr or a synchronous callback. |
| — | `signal` | An `AbortSignal` for [cancellation](#errors-and-cancellation). |

Numeric flags require a value. An empty string is an error. Traceframe caps both timeouts at 2,147,483 seconds (about 25 days), the longest whole-second delay Node can schedule.

CRF, thread count, and JPEG quality are integers. Encoder presets from fastest to slowest are `ultrafast`, `superfast`, `veryfast`, `faster`, `fast`, `medium`, `slow`, `slower`, `veryslow`, and `placebo`. See [quality and performance](performance.md#settings) for the tradeoffs.

### Presets

| Preset | CSS viewport | Scale | Output |
| --- | --- | --- | --- |
| `standard` | 1280×800 | 2 | 2560×1600 at 60 FPS |
| `macbook-14` | 1512×982 | 2 | 3024×1964 at 60 FPS |
| `draft` | 1280×800 | 1 | 1280×800 at 30 FPS |

Explicit viewport, scale, and FPS options override the preset. `recordPage()` uses the existing viewport and has [its own defaults](#record-a-page-you-already-opened).

## Progress

`--progress` sends phases, elapsed capture time, scene IDs, and encoded seconds to stderr. Reserve standard output for JSON. In flow files, use `console.error()` for debugging. During `scenes`, the scene ID prefixes recording warnings. In JavaScript, pass `onProgress(event)` to `record`, `recordPage`, or `recordScenes`.

## Run directory

By default Traceframe removes temporary files when the take ends. To keep them, pass `--run-dir` with a fresh, ignored directory to `record`. For `scenes`, set [`"runDirectory": true`](#scenes) in the scene’s `record` object.

| File | When available |
| --- | --- |
| `capture.mkv` | Raw frames including loading flashes, before overlays. Can be incomplete after interruption. |
| `render.filter` | FFmpeg filters for video and overlays. |
| `audio.filter` | FFmpeg filters for the audio mix, when the take includes sound. |
| `narration.wav` | Synthesized voice track. |
| `clicks.pcm` | Mouse and keyboard sounds before volume adjustment, when used. Signed 16-bit little-endian mono at 48 kHz. |
| `caption-<n>.png`, `silent-caption-<n>.png` | Burned-in caption images for spoken and silent lines. |
| `command-<n>.png` | Labels for shortcuts and special clicks. |
| `failure.png` | Best-effort screenshot if navigation, setup, or capture fails and the page can still respond. |
| `failure.json` | Error and [diagnostics](#errors-and-cancellation) for a failed attempt, when writing succeeds. |

Cancellation skips the failure report. Invalid settings, flow loading errors, and missing static audio can fail before directory creation. See [diagnosing a failed take](recording-flows.md#diagnose-a-failed-take).

## The recording summary

`record` and `recordPage` check the first frame’s dimensions before running the flow. Before replacing the output they verify dimensions, FPS, duration, and any requested audio stream. The CLI prints the same object the API returns. Treat it as private, since it can contain absolute paths, narration, and labels.

| Field | Contents |
| --- | --- |
| `recorder`, `appBuild` | Traceframe package and version, plus the app build label if supplied. |
| `output`, `width`, `height`, `fps`, `duration` | MP4 path, encoded dimensions, frame rate, and length in seconds. |
| `crf`, `encoderPreset` | x264 export settings. |
| `startedAt` | First frame’s timestamp in epoch milliseconds. Cue times are seconds from this frame. |
| `marks` | Named [timestamps](flow-api.md#timing-and-limits) as `{ name, at }`. |
| `moveCount`, `clickCount`, `dragCount` | Recorded pointer moves, clicks and drags. A double-click counts as two clicks. A drag counts as one or two moves and zero clicks. |
| `hiddenFlashes` | Each hidden loading flash as `{ start, end, color }` in seconds, with `color` set to `"white"` or `"black"`. Omitted when none were hidden. |
| `zooms` | With automatic zoom or [narration focus](flow-api.md#narration-focus), each close-up as `{ start, end }` in seconds, including the approach and return. Empty when the whole take stays wide. |
| `captions` | Silent captions, when present, as `{ text, start, end }`. |
| `lineCount`, `lines` | With voice enabled, the number and timing of [spoken lines](flow-api.md#spoken-lines-in-the-summary). |
| `audio` | `true` when the file has an audio track. |
| `graphics` | [Chromium’s renderer and any fallback advice](performance.md#the-graphics-report). |
| `choppyScrolls` | [Scroll warnings](flow-api.md#choppy-scrolls), when detected. |
| `captureStats`, `runDirectory` | Frame statistics and retained file location, each when requested. |

When reading a saved summary, Traceframe resolves a relative `output` from the summary’s directory, including any subdirectories. For an absolute path, it first looks beside the summary for a copy with the same filename, then at the original location. Archive the MP4 and JSON together.

## Scenes

Start with the [two-scene example](recording-flows.md#record-several-scenes). A manifest is a JSON file. Paths inside it resolve from its directory, including local paths used as URLs. An output override passed on the command line or to `recordScenes` resolves from the working directory.

| Manifest key | Meaning |
| --- | --- |
| `directory` | Take storage. Defaults to `.traceframe/scenes`. Use a distinct directory per project. |
| `output` | Final MP4. Defaults to `walkthrough.mp4`. Keep it distinct from all sources. |
| `defaults` | Shared [record options](#record-options), such as `appBuild`, `storageState`, and `browser`. |
| `scenes` | Nonempty array in chapter order. |

Each scene needs a unique `id` matching `^[a-z0-9][a-z0-9_-]*$`, a single-line `title`, and exactly one source.

- `record` supplies options that override `defaults`. Together they must specify `url` and `flow`. Set `runDirectory: true` inside `record` to retain files in the take’s own `raw/` directory.
- `take` points to a **summary JSON file** for an existing video. Every source must match the first take’s dimensions and FPS.

Traceframe chooses each take’s output path. Set `output` at the top level for the movie. In a manifest, [external audio](#add-audio) takes a file `path` and optional `offset`. Pass `signal` and `onProgress` to [`recordScenes()`](#javascript-api) directly.

Recording runs sequentially. Completed takes survive interruption and failed assembly. Traceframe reuses a take while the scene ID, flow file, and recording settings match. It doesn’t track the running app, imported files, or fixtures. When those change, repeat `--retake <id>` for the affected scenes. Changing `defaults.appBuild` refreshes every recorded scene that inherits it. Old takes remain on disk.

### Cut waits and hold the result

Edit a scene’s title, order, or these fields without recording it again.

| Scene field | Effect |
| --- | --- |
| `"card": {}` | Show the title on black at the start of the chapter. Omit `card` to start directly on the footage. |
| `"card": { "background": "white", "duration": 4 }` | Override either the color (`black` or `white`) or the duration in positive seconds, or both. |
| `"cuts": [["waiting", "ready"], [12, 14]]` | Remove intervals between unique marks or times in the original take, in seconds. |
| `"endHold": 1.5` | Freeze the last kept frame in silence for 1.5 seconds. |

Automatic card duration allows 12 visible characters per second, rounded up to a tenth of a second, with a 2.5-second minimum. To cut a wait, call `mark('waiting')` and `mark('ready')` around it. Cuts snap to frame boundaries, must be disjoint, and must remove at least one frame each. Keep at least one frame in the scene. A cut can remove a whole line of speech but cannot split it.

Edits move picture, pointer, captions, and audio together. A caption spanning a cut remains one cue. A caption on the frozen frame stays visible through the hold.

### Movie summary

Each MP4 chapter has a corresponding `chapters` entry with `id`, `title`, `start`, `contentStart` (after any card), `end`, and `take` (the source MP4 path). The movie summary puts retained marks, speech, captions, and scroll warnings on the edited timeline and identifies their scene.

Chapters made from individual recordings include the take’s [`graphics` report](performance.md#the-graphics-report) when available. The movie’s `graphics.advice` lists each distinct message once, one per line. Check each take’s summary for `recorder` and capture statistics.

When you use a saved movie as a take, the new chapter’s `graphics` contains only `advice` for the frames you keep. The chapter omits `graphics` if no advice applies. Each `graphicsRanges` entry gives the `advice` and its `start` and `end` in seconds on the edited timeline.

### How takes are joined

Traceframe copies compatible video and encodes cards, holds, and partial groups of frames around cuts. If the source timing or codec settings prevent a clean join, it can re-encode the movie using `defaults.crf`, `defaults.encoderPreset`, and `defaults.encoderThreads`. This can happen when mixing new takes with older FFmpeg 9 takes that label colour samples differently.

The movie summary reports the project’s `crf` and `encoderPreset` after a full re-encode. Otherwise it includes those settings only when every take explicitly reports the same pair.

## Review a video

`traceframe review .traceframe/review/review.json` returns `{ output, duration, cues, findings }`. Use the recording or assembly summary as input. The result includes the measured duration and numbered cues for [replaying a moment](recording-flows.md#review-a-narration-cue-or-transition).

**Read `findings` even on success.** Of the findings below, only `media-mismatch` and `decode-error` set a failing CLI exit status.

| `kind` | What triggered it |
| --- | --- |
| `media-mismatch` | Duration disagrees on the frame clock, supplied dimensions or FPS differ, or promised audio is missing. The cue list is empty. Intentional silent recordings are valid. |
| `decode-error` | FFmpeg or ffprobe couldn’t read the media. |
| `black-screen`, `white-screen` | At least 99.8% of the picture stays near black or near white for 0.3 seconds or more. |
| `black-flash`, `white-flash` | The near-black or near-white share jumps at least 50 percentage points above the previous frame, then drops at least 50 points from its peak. The flash lasts 2 frames to 1 second. |
| `silence` | Audio stays below −40 dB for at least 4 seconds while the picture stays still. |
| `short-hold` | Less than 1.5 seconds remain in a chapter or single take after the latest caption **start**, narration end, word-timed click, or mark. Time reading a frozen caption counts. |
| `short-title-card` | A title card ends before its calculated reading time. `minimum` gives the recommended seconds. |
| `choppy-scroll` | A [scroll warning](flow-api.md#choppy-scrolls) from the summary. |
| `page-unchanged` | A [narrated action](flow-api.md#spoken-lines-in-the-summary) had no detected visual response. `line` gives its number. |

Title cards are excluded from blank screens, flashes, and silence. A problem extending beyond a card must meet the threshold outside it. Check intentional pauses and sparse pages before deciding to retake.

## JavaScript API

Use `npm install traceframe` in the calling project. Add `phonon-tts@0.7.1` for narration and `playwright@1.64.1` if your script launches Chromium. Import named exports from `traceframe`.

| Export | Use |
| --- | --- |
| `record(options)` | Launch Chromium, open the URL, run a flow file, and return the [take summary](#the-recording-summary). |
| `recordPage(options)` | Record an existing Playwright page with an inline callback. |
| `recordScenes({ manifest, output, retake, signal, onProgress })` | Assemble a movie from a manifest **path**. Optional `retake` is an array of scene IDs. |
| `reviewTake({ summary, signal })` | Check a video using its summary **path**. |
| `prepareVoice({ browser, signal })` | Download and load the voice model. Both options are optional. |
| `chromiumGpuArgs(mode)` | Get Chromium launch flags for `'auto'` (default) or `'off'`. |
| `TraceframeError` | Traceframe’s error class. |

```js
import { record } from 'traceframe'

const take = await record({
  url: 'http://localhost:3000/team',
  flow: '.traceframe/review/invite.mjs',
  output: '.traceframe/review/invite.mp4',
})
console.log(take.duration)
```

### Record a page you already opened

Use `recordPage` when you own the page or a persistent extension context. Your script handles navigation, login, fonts, readiness, timeouts, and cleanup. Traceframe leaves the browser, context, and page open on success, failure, and cancellation.

```js
import { recordPage } from 'traceframe'

const send = page.getByRole('button', { name: 'Send', exact: true })
const take = await recordPage({
  page,
  scale: 2,
  fps: 60,
  output: '.traceframe/reply.mp4',
  flow: async ({ click, wait, signal }) => {
    await click(send)
    await page.getByText('Reply complete.', { exact: true }).waitFor({ signal })
    await wait(2)
  },
})
```

This snippet assumes a prepared 2× page with a message ready to send. For a complete example, run `node examples/existing-page.mjs` in a checkout. The [example](../examples/existing-page.mjs) saves `.traceframe/existing-page.mp4`.

**Options.** Supply `page` and a `flow` function. The function receives the same [helpers](flow-api.md#helpers) as a flow module. Pass `initialPointer` and `voice` directly. The viewport comes from the page. Defaults are `scale: 1` and `fps: 30`. Other [record options](#record-options) apply except `url`, `browser`, `gpu`, `storageState`, `readyTimeout`, `viewportWidth`, `viewportHeight`, and `preset`. There is no `ready` hook.

**Browser setup**

- Use Chromium with a fixed viewport, 100% zoom, and no page scaling. For 2× capture, launch with `args: [...chromiumGpuArgs(), '--force-device-scale-factor=2']`, set `deviceScaleFactor: 2` on the context, and pass `scale: 2` to `recordPage`. Setting the context scale alone can yield the wrong frame size.
- For DOM fullscreen, add the output size in physical pixels, e.g. `--window-size=2560,1600`. The headless shell otherwise uses an 800×600 window. For extensions use full Chromium with `launchPersistentContext`.
- Traceframe checks the page geometry and first JPEG before calling the flow (`CAPTURE_SIZE_MISMATCH` on failure). It moves the pointer after the first frame. To show a hover state immediately, position the mouse at `initialPointer` before calling `recordPage`.

**During capture**

Keep the page open and its size fixed until the call settles. A changed frame size stops capture with `CAPTURE_SIZE_CHANGED`. A crash stops it with `PAGE_CRASHED`. If you close a recorded popup, call [`switchPage()`](recording-flows.md#recording-a-popup) to return to an open tab. Continuing on a closed page or ending the take there fails with `PAGE_CLOSED`. Overlapping recordings on the same page fail with `PAGE_RECORDING_ACTIVE`. Disable other screencasts, context video, and tracing screenshots to avoid stale or incorrectly sized frames.

Await each helper and pass `signal` to operations that support cancellation. Traceframe releases a pressed button and stops further helper actions. An issued action or arbitrary callback code can still finish after a timeout. You can reuse the page after a successful screencast stop, even following a flow failure. If startup or shutdown fails, you may need a fresh page or context.

## Add audio

Browser capture is silent. Traceframe can mix a [voice-over](flow-api.md#voice-over), [mouse and keyboard sounds](recording-flows.md#cursor-and-click-effects) and one local audio file. Capture tab or microphone sound separately. See [browser audio on Linux](#record-browser-sound-on-linux-with-pipewire) for an example.

Pass `audio: { path: '.traceframe/sound.wav', offset: 0.5 }` to either recording API, or append `--audio .traceframe/sound.wav --audio-offset 0.5` to `record`.

- `offset` is the first audio sample’s position in seconds from the first video frame. A positive value adds leading silence. A negative value trims the start, as in `--audio-offset=-0.25`. Trimming the whole source leaves silence.
- The track ends with the video, including post-roll. Traceframe pads short audio and trims long audio without looping or stretching it. It encodes the first audio stream as stereo AAC at 48 kHz and 192 kb/s.
- Use a local file such as WAV, MP3, M4A, or audio WebM. Static inputs are checked before capture (`AUDIO_INVALID`). A start at or beyond the video’s end fails with `AUDIO_OUTSIDE_VIDEO`.
- Keep inputs separate from the MP4 and [run files](#run-directory), including the reserved legacy name `capture.webm`.

For live audio, pass an async supplier. Traceframe calls it once after successful capture and post-roll, before export. Your script’s `finishAudioRecording` should return the path and timestamp of the first sample, on the same clock as the first frame (`startedAt` in epoch milliseconds).

```js
await recordPage({
  page, flow, output: '.traceframe/demo.mp4',
  audio: async ({ startedAt, signal }) => {
    const sound = await finishAudioRecording({ signal })
    return { path: sound.path, offset: (sound.startedAt - startedAt) / 1000 }
  },
})
```

Handle `signal` and close the recorder in your own `finally` block. Capture failure skips the supplier.

### Check synchronization

Use a visible change with a distinct sound. If the picture changes at 2.00 seconds and the sound starts at 2.08 seconds in the audio file, pass `offset: -0.08`. Compare a second marker near the end. If the difference grows, correct the audio’s speed separately. Measure each take independently.

### Record browser sound on Linux with PipeWire

To record tab audio, launch Chromium yourself and use `recordPage`. Playwright mutes headless Chromium by default. Remove `--mute-audio` from the launch arguments to let sound reach the recorder.

<details>
<summary>Capture only the browser’s sound with a virtual speaker</summary>

On a Linux desktop running PipeWire, create a virtual speaker once. This keeps other applications out of the recording.

```sh
pw-cli create-node adapter '{ factory.name=support.null-audio-sink node.name=traceframe-sound node.description=Traceframe media.class=Audio/Sink object.linger=true audio.position=[FL FR] }'
```

Launch the browser with that sink and record the monitor stream. Supply your own page setup and `flow` callback.

```js
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, rm } from 'node:fs/promises'
import { chromium } from 'playwright'
import { recordPage } from 'traceframe'

const browser = await chromium.launch({
  ignoreDefaultArgs: ['--mute-audio'],
  env: { ...process.env, PULSE_SINK: 'traceframe-sound' },
})
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
// ...open and prepare the page, and write the flow...
const sound = '.traceframe/sound.wav'
await mkdir('.traceframe', { recursive: true })
// Remove the last take's recording, so it cannot pass for this one.
await rm(sound, { force: true })
const recorder = spawn('pw-record', ['--target', 'traceframe-sound', '-P', '{ stream.capture.sink=true }', sound])
const recorderStartedAt = Date.now()
try {
  await recordPage({
    page, flow, output: '.traceframe/demo.mp4',
    audio: async ({ startedAt }) => {
      // pw-record runs until it is stopped, so one that already exited has failed.
      if (!recorder.kill('SIGINT')) throw new Error('pw-record stopped before the take ended.')
      await once(recorder, 'exit')
      return { path: sound, offset: (recorderStartedAt - startedAt) / 1000 }
    },
  })
} finally {
  recorder.kill('SIGINT')
  await browser.close()
}
```

Remove the virtual speaker with `pw-cli destroy traceframe-sound` when finished. The example estimates the first sample’s timestamp from recorder launch. Check the actual sync before sharing the video.

</details>

## Errors and cancellation

An unknown option reports its name and where it appeared. In a manifest, look for the file and the affected scene or `defaults`. An empty or malformed JSON file reports `INVALID_FILE` with its path. An empty summary usually means the recording failed, so read that error first.

`TraceframeError` has a `code` such as `READY_FAILED` or `FLOW_TARGET_OBSCURED`. Other errors thrown by the flow become `FLOW_FAILED`. In `record()` and `recordPage()`, `cause` holds the original exception. For a failed scene recording, use `code`, `message`, and any `diagnostics` returned by `recordScenes()`.

The CLI and recorded scenes report an unhandled promise rejection during a take as `FLOW_FAILED`. For example, a forgotten Playwright event wait can reject when the browser closes. If a step already failed, Traceframe keeps that original error. Direct calls to `record()` and `recordPage()` leave process-wide rejection handling to your application.

When available, `error.diagnostics` includes the following fields.

| Field | Meaning |
| --- | --- |
| `flowLocations` | Matching stack frames as `{ file, line, column }` with absolute paths and 1-based positions. May be empty for inline callbacks or timeouts. |
| `recordingTime` | Seconds from the first frame to a capture failure, before collecting diagnostics. Omitted before capture and during export. |
| `pageMessages` | Up to five recent console errors and uncaught exceptions, oldest first. Each has `kind` (`console` or `exception`), `text`, and `at` in seconds when capture has started. |
| `capturePath`, `screenshotPath`, `failurePath` | Absolute paths of [retained files](#run-directory) saved for this attempt. The JSON report contains `code`, `message`, and diagnostics. |

Page errors can include URLs. Traceframe strips queries and fragments from URL-like words, hides credentials after a scheme when it sees `@` (except path segments like `/@vite/client`), and truncates messages at `data:`, even within `metadata:`.

When Playwright includes a call log in a setup or flow error, Traceframe keeps the summary, the initial locator and common reasons an action failed, such as a disabled button. The same URL filtering can shorten a locator, including an XPath starting with `//`. Check the reported flow line for the full selector.

Traceframe omits the remaining log and response body from the error message, CLI and `failure.json` because they can contain form values, headers and cookies. It also removes input quoted by JSON parsing errors.

**Treat logs and screenshots as private.** Log `error.message` if you need the summary. Printing the whole error can expose the original exception through `error.cause`. Page text, selectors and your own errors can still contain sensitive data. Screenshot collection has a five-second budget. Diagnostic errors never replace the original failure.

Pass an `AbortSignal` to cancel. The API cleans up before rejecting with the signal’s reason. When supplying a signal, handle process interrupts yourself. For batches, share the signal and await the active call before exiting. Forward interrupts to CLI subprocesses.

If you launch FFmpeg through a POSIX shell script, use `exec` so the stop signal reaches FFmpeg directly. Otherwise, the script can exit while FFmpeg keeps running after cancellation.

The first Ctrl-C stops the encoder and requests cleanup. Traceframe treats stop signals within 100 ms of the first as a single request. Flushing a partial capture has no fixed deadline and can stall on slow storage. After 100 ms, another Ctrl-C exits immediately and may lose pending writes.

For a hard shutdown deadline, isolate the recorder in a POSIX process group or Windows job object. Request cancellation first. If necessary, terminate the whole group to avoid leaving FFmpeg running. Once all processes exit, inspect and remove only that take’s unfinished `.traceframe-<uuid>.tmp.mp4` and temporary `traceframe-<suffix>` directory. With `--run-dir` the raw capture is in the specified directory instead.
