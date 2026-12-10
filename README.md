# Traceframe

Traceframe records a scripted Chromium flow and renders an MP4 with a smooth cursor and click pulse. Everything runs locally: pages, flows, videos, and authentication state stay on your machine.

Browser capture is silent by default. A flow can [narrate itself](#add-a-voice-over) with a local text-to-speech model, and you can add an [external audio file](#add-audio) with explicit timing, such as a recording of the page's sound; tab audio and microphones are not captured automatically.

https://github.com/user-attachments/assets/c9799dc4-f667-4f71-a7bf-49c76d9c0daf

## Prerequisites

Traceframe requires Node.js 22+ and system FFmpeg 5+ with `ffprobe`, `libx264`, the `lavfi` input device and the `movie` filter. For example, install FFmpeg with `brew install ffmpeg` or `sudo apt install ffmpeg`. Install Chromium with the exact Playwright version Traceframe uses; other cached versions are not used:

```sh
npx playwright@1.64.1 install --only-shell chromium
```

To use system Chrome 150 or later, pass `--browser` or set `CHROME_PATH`. Older Chrome versions can fail to scroll targets inside panels. Recording uses Playwright's frame callback and does not require its separate FFmpeg executable.

In a sandbox, such as a coding agent's, allow Playwright's browser download and let Chromium start. For a [voice-over](#add-a-voice-over), also allow its model download from Hugging Face on first use.

To record pages behind a login, pass a Playwright storage-state file with `--storage-state`. See [creating saved login state and switching accounts](docs/recording-flows.md#save-and-switch-login-state), and keep state in `.auth/` or another ignored location.

## Record a video

Run Traceframe with `npx` without adding it to your project's dependencies. Pass your application URL and your own [flow file](#write-a-flow):

```sh
npx traceframe record \
  --url http://localhost:3000 \
  --flow ./flow.mjs \
  --out ./recording.mp4
```

For regular use, you can install the command globally:

```sh
npm install -g traceframe
traceframe record --url http://localhost:3000 --flow ./flow.mjs --out ./recording.mp4
```

To check installation before touching your application, save this as `smoke.mjs`:

```js
export default async function ({ wait }) {
  await wait(0.2)
}
```

```sh
npx traceframe record \
  --url 'data:text/html,<h1>Traceframe smoke</h1>' \
  --flow ./smoke.mjs --out ./smoke.mp4 \
  --preset draft
```

For a walkthrough with voice and captions, run the [narrated example](docs/recording-flows.md#run-the-example). It clicks a button on its spoken name and waits for the result before describing it. The guide also covers authentication, form input and recording review.

Use `standard` (the default) for a 2560×1600, 60 FPS walkthrough. For a 14-inch MacBook Pro recording use `--preset macbook-14`, which gives 3024×1964 at 60 FPS from a 1512×982 CSS viewport. `draft` gives 1280×800 at 30 FPS. The output dimensions are the viewport times `--scale`. Without `--out`, the video is saved as `traceframe.mp4` in the current directory.

The CLI prints one JSON summary on success. The CLI, `record()` and `recordPage()` identify the recorder and package version in `recorder`, and the export's x264 settings in `crf` and `encoderPreset`. Pass `--app-build <label>` (`appBuild` in either API) to identify the application build in that summary. Traceframe checks the first capture frame's dimensions before running the flow and verifies the encoded dimensions, frame rate, duration and requested audio stream before replacing the output file. For a narrated walkthrough, check that `lineCount` is positive. A voice-enabled flow that speaks no lines gives a warning on stderr.

For capture quality, slower machines, GPU rendering and temporary storage, see [capture quality and performance](#capture-quality-and-performance).

### Record a walkthrough in scenes

Use a scene manifest to assemble matching takes into a chaptered MP4. The manifest gives each scene a stable ID and can add a title card, remove a marked wait, or hold the result for reading. A second run reuses completed takes. To replace just the checkout scene and review the rebuilt movie:

```sh
mkdir -p .traceframe
traceframe scenes demo.json --retake checkout --progress > .traceframe/walkthrough.json.tmp && \
  mv .traceframe/walkthrough.json.tmp .traceframe/walkthrough.json
traceframe review .traceframe/walkthrough.json
```

`recordScenes({ manifest, output, retake, onProgress, signal })` and `reviewTake({ summary, signal })` provide the same operations in JavaScript. The review lists cues and timestamps for blank screens and flashes, silence over a still picture, short reading holds, title cards too brief to read, choppy scrolls and narrated actions that left the page unchanged. Title cards themselves are not reported as blank or silent. See the [scene manifest example](docs/recording-flows.md#assemble-scenes-and-retake-one-chapter).

Pass `--progress` to `record` or `scenes` to see the current phase, elapsed capture time, scene ID during a batch, and encoded seconds during export on stderr. Standard output remains the JSON result. During `scenes`, warnings from a scene's recording start with its ID, such as `traceframe: checkout: The scroll at 2.4 s received …`. The recording and scene APIs accept a synchronous `onProgress(event)` callback. Before recording on a new machine, `traceframe prepare-voice` (`prepareVoice({ signal })` in JavaScript) downloads and loads the pinned voice model and exits.

### Keep run files and diagnose failures

Use `--run-dir .traceframe/runs/name` (`runDirectory` in the API) to keep the raw capture (including a partial capture if the flow fails during recording) and the FFmpeg filter file. A narrated take also keeps its narration (`narration.wav`) and caption images (`caption-<n>.png`). An interrupted or failed capture can be incomplete; a retained file is not proof that recording finalized successfully. On a preparation or recording failure, Traceframe also tries to save a viewport screenshot as `failure.png`. On any failure but cancellation, it saves the error and its [diagnostics](#errors-and-cancellation) as `failure.json`. A failure found before the run directory is made saves none, such as an invalid option, a flow file that does not load or a missing audio file. Keep that directory out of Git, because captures, screenshots and `failure.json` can contain private page data.

When available, failure output includes the error code, flow-file locations, elapsed recording time, and paths to artifacts saved for that attempt. Without `--run-dir`, temporary captures are removed and no failure screenshot is saved. See [diagnosing a failed take](docs/recording-flows.md#diagnose-a-failed-take).

Since v0.6.0, the retained raw file is `capture.mkv` instead of `capture.webm`; update scripts that inspect it. Final output remains MP4.

## Write a flow

The flow module exports a default function. Timing values are seconds:

```js
export async function ready({ page }) {
  await page.getByRole('heading', { name: 'Example workspace' }).waitFor()
}

export default async function ({ page, click, wait }) {
  await click(page.getByRole('button', { name: 'Open settings' }), { duration: 0.8 })
  await wait(1)
}
```

The optional `ready({ page, signal })` hook runs after initial navigation and before recording starts. Export `initialPointer = { x, y }` to choose where the cursor starts; by default it starts near the lower left.

### Helpers

The default function receives a Playwright `page`, an `AbortSignal` named `signal`, and these helpers:

| Helper | Use |
| --- | --- |
| `move({ x, y }, { duration })` | Move the pointer to viewport coordinates. |
| `hover(locator, { duration })` | Move the pointer to a locator. |
| `click(locator, { duration, dwell })` | Move, pause, and click a locator. |
| `scroll(locator, { block, duration })` | Scroll a target into view over the requested seconds. |
| `switchPage(page)` | Continue the same take in another tab or popup in the same context. |
| `caption(text, { duration, position, avoid })` | Show a caption without speaking. |
| `mark(name)` | Save a named timestamp in the recording summary. |
| `wait(seconds)` | Pause for reading time. |
| `say(text, options)` | Speak a line and caption it; see [voice-over](#add-a-voice-over). |

Captions keep clear of what changed on the page while they show and just before; see [Add a voice-over](#add-a-voice-over). Use `avoid: resultLocator` with `say()` or `caption()` to keep a particular result visible. Caption placement uses the result’s bounds at the start of the line.

A move takes 0.5 seconds by default. A click pauses on the target for 0.25 seconds (`dwell`) before pressing, and waits for a disabled target to become enabled. `click` and `hover` leave the pointer in place if it is already inside the target's box.

Error messages name the locator; give it a clearer name with Playwright's `locator.describe('Save settings')`.

### Scrolling

`click` and `hover` scroll automatically only when their aim point starts outside the viewport. They scroll smoothly through the page, scrollable containers, and iframes, and wait for scrolling to stop before moving the pointer.

`scroll(target)` smoothly centers the target vertically, even if it is already visible, and waits for scrolling to stop without moving the pointer. Pass `{ block: 'start' }` to frame a section's beginning or `{ block: 'end' }` to frame its ending. The default is `'center'`. The available scroll range can limit alignment near a page or panel boundary. A sticky header can cover a start-aligned heading. Set `scroll-margin-top` on the heading when you control the page. Use `scroll` to show a result or before clicking a target clipped by a scrollable panel or covered by a sticky header. Wait for a dialog or toast to close instead.

A layout change after the smooth scroll settles can require an immediate adjustment. If the page keeps moving or replacing the target during these adjustments, `scroll()` stops with `FLOW_TARGET_MOVED`.

Centering can leave a target partly visible or covered, for example by a sticky bar taller than half the height of the viewport or its scrolling panel. It cannot reveal content hidden by `overflow: clip`. `click` fails with `FLOW_TARGET_OBSCURED` if the target is still covered when it presses.

Traceframe checks how smoothly each `scroll()` was captured, from when its scroll starts in the page until it settles. If Chromium delivered frames at less than three quarters of the output frame rate while the page moved, for example 27 per second in a 60 FPS video, or none for a quarter of a second or more, the summary lists that scroll in `choppyScrolls` as `{ start, end, motionFps, longestFreezeMs }` and Traceframe writes a warning to stderr. Scrolls that move less than 60 video pixels, for under 0.25 seconds, or by under 2 video pixels per output frame are not judged: too little moves for the frame rate to show. Neither are instant jumps (`duration: 0`), the wait for the target, or adjustments after the scroll settles. One new picture set apart before the movement, such as a caret blink, and short bursts of up to three pictures after it, such as a chart drawn or a clock ticking once the scroll stops, are left out. So a stall right after the first step is not counted, even when the scroll then jumps ahead. Neither is a scroll that turns choppy partway and moves only in short bursts from then on: once the movement has had a run of more than three new pictures in a row, later short bursts are left out. On a page whose main thread stays busy, an animation that starts soon after the scroll stops can be counted as a pause in it. Software rendering, scale 2 and other work on the machine are the usual causes; see [GPU rendering](#gpu-rendering). Click and hover scrolls are not checked. The check counts frames for the whole viewport, so an animation elsewhere on the page can make a choppy scroll look smooth to it.

### Timing and limits

The recording summary includes `startedAt`, the first frame's timestamp in epoch milliseconds. Call `mark('Settings opened')` in a flow to save a chapter or editing point. The summary's `marks` array contains `{ name, at }` entries in call order, with `at` in seconds from the first frame. Repeated names are kept. Marks close when a synchronous flow returns or throws, when Traceframe observes an asynchronous flow's promise settle, or when the take is cancelled.

`--ready-timeout` (default: 30 seconds) sets Playwright's default timeout during initial navigation and `ready`, for operations that accept a timeout. It does not set a deadline for the whole hook.

The default function may run for 120 seconds, including waits for your backend. For longer flows, pass `--flow-timeout 300` (`flowTimeout: 300` in the API). This does not change Playwright's action timeouts. Helper calls stop promptly when the flow timeout is reached.

A flow may contain at most 100 moves and 100 clicks, and each `duration`, `dwell`, and `wait` is at most 30 seconds.

### What appears in the video

Playwright typing and scrolling appear in the captured page. Direct `page.mouse`, `locator.click()`, and dragging calls bypass Traceframe's cursor trace and click pulses, so use its pointer helpers for visible interactions. Recording starts on the supplied page. Await `switchPage(popup)` to follow another tab in the same context.

### Have an agent create the flow

You can ask a coding agent to inspect your running UI and write the flow from a journey:

```text
Create a Traceframe flow for this user journey: open Settings, change the theme, and save it.
Follow the Traceframe recording guide: https://github.com/milkstrawai/traceframe/blob/main/docs/recording-flows.md
Inspect the running application, use stable role or test-id locators, add a ready hook,
and use Traceframe's click, hover, move, scroll, and wait helpers for visible interactions.
Write the result to flow.mjs and explain how to run it.
```

## Add a voice-over

A flow can narrate itself. Traceframe speaks each line with [Phonon](https://huggingface.co/gradium/phonon-31m-en), a small English text-to-speech model that runs on your machine, and captions it in the video. The speech runs in the `phonon-tts` package, installed beside Traceframe rather than in your project. With `npx`, name both packages:

```sh
npx -p traceframe -p phonon-tts@0.7.1 traceframe record \
  --url http://localhost:3000 \
  --flow ./flow.mjs \
  --out ./demo.mp4
```

With a global Traceframe, install both once with `npm install -g traceframe phonon-tts@0.7.1`.

In the flow, export `voice` and call `say()`:

```js
export const voice = true

export default async function ({ page, click, say }) {
  const open = page.getByRole('button', { name: 'Open settings' })
  await say('This is the example workspace.')
  await say('First, open the settings panel.', () => click(open))
  await say('Then press Save to keep the change.', {
    click: page.getByRole('button', { name: 'Save', exact: true }),
    on: 'Save',
  })
}
```

`say(text)` speaks from the moment it is called and returns 0.3 seconds after the line ends. Await each line.

| Option | Use |
| --- | --- |
| `during` | A function to run while the line is spoken, such as `() => click(open)`. Pass it as the second argument or as `{ during }`. `say()` returns when both are done, and rejects as soon as it fails; a line still being spoken is then left out. Lines are spoken one at a time, so a `say()` inside it is spoken after this line. |
| `click`, `on` | Click a locator as the line says `on`: the first match of that word or words, ignoring case. `duration` and `dwell` work as for `click()`. |
| `captionText` | Display different text while speaking the original line, for example `say('sixty-three cents', { captionText: '$0.63' })`. Word-synced clicks still match the spoken text. |
| `avoid` | A visible result locator whose bounds the caption should keep clear when the line begins. It comes before what changed on the page; an explicit caption position takes precedence. |
| `caption` | `'top'` or `'bottom'`, to fix where this line's caption goes. |

Phonon gives no word timings, so Traceframe estimates where the word starts (within about 0.15 seconds in tests) and presses as it is said. If the pointer needs longer to reach the target than the line takes to reach the word, the line starts that much later.

Phonon reads numbers and common abbreviations; if it mispronounces a name, spell it the way it sounds in the spoken line and use `captionText` for the correct spelling. Speech counts toward the flow timeout. The first narrated take downloads the 65 MB model into `~/.cache/traceframe` (`$XDG_CACHE_HOME/traceframe` when set); later takes need no network. `phonon-tts` is MIT or Apache-2.0, and the model is Apache-2.0.

Each caption shows while its line is spoken, in the [recording guide's caption style](docs/recording-flows.md#add-captions-and-reading-time). It sits at the bottom, unless the top would cover less of, in turn:

1. what changed on the page while it shows, such as a menu that opened or a list that filtered;
2. what changed in the 3 seconds before, such as a toast;
3. the element the pointer is using or heading for, or the moving pointer.

A change too small to matter, such as a blinking caret, does not decide it, and neither does a change of about as much at either edge, such as a new page. Content that disappeared counts as a change too. A long line gets smaller type; one too long to fit even then stops the recording with `INVALID_FLOW`. To turn captions off, export `voice = { captions: false }`.

With `recordPage`, pass `voice: true` or `voice: { captions: false }`. Voice uses Playwright's Chromium, or `CHROME_PATH` when set.

With voice enabled, the CLI, `record()` and `recordPage()` include `lineCount` and a `lines` array in their recording summaries. The entries are in spoken order. Each contains `{ text, start, end, overrun }` and the supplied `captionText` when present. A word-timed click also includes `click: { word, at }` with the timestamp of the exported cursor pulse, sampled as Traceframe sends the press. Use these timestamps to [replay a cue from the exported MP4](docs/recording-flows.md#review-a-narration-cue-or-transition). Start and end are seconds from the first video frame and cover the synthesized audio, excluding the trailing pause. If a `during` action finishes after its line, `overrun` gives the extra seconds and Traceframe writes a warning to stderr. Otherwise `overrun` is zero. A line whose action left the page unchanged gets `pageUnchanged: true`, with a warning: no new page picture from its first press, or from its start if it pressed nothing, until a second after the line and its action end. That catches a step that silently failed, such as a shortcut the app ignored, while the narration says what should have happened. A line whose action used a pointer or scroll helper but clicked nothing is not judged, even if it also pressed keys: pointing at something need not change the page. A blinking caret or another steady animation hides a failure, since the page never stays unchanged, and so does a change from the next action within that second. A `during` that only waits for or checks a result already on screen is flagged; wait for it before the line instead. The warning numbers lines within the take; review numbers them across an assembled movie, as its cues do. The summary includes `audio: true` once a line was spoken.

With [`audio`](#add-audio) as well, such as the page's own sound, the narration plays over it. While each line is spoken, the audio is turned down just enough to sit 18 dB below the voice, and stays down between lines less than a second apart. Audio already that quiet is left as it is, and audio is never turned up.

Without `phonon-tts` beside it, or with another version of it, Traceframe stops before recording with `VOICE_RUNTIME_MISSING` and the commands to install it. A failed model download or speech failure stops with `VOICE_FAILED`.

## Programmatic usage

To call Traceframe from JavaScript, install it in your project:

```sh
npm install traceframe
```

For a [voice-over](#add-a-voice-over), also run `npm install phonon-tts@0.7.1` there.

```js
import { record } from 'traceframe'

await record({
  url: 'http://localhost:3000',
  flow: './flow.mjs',
  output: './recording.mp4',
  preset: 'standard',
})
```

### Record a page you already opened

Use `recordPage` when your script already owns a Playwright page, including a page in a persistent extension context. Prepare navigation, authentication, application readiness and fonts before calling it. For 2560×1600 at 60 FPS, prepare a 1280×800 page with the 2× context and launch settings in the [existing-page example](examples/existing-page.mjs). On that page:

```js
import { recordPage } from 'traceframe'

const save = page.getByRole('button', { name: 'Save', exact: true })
await recordPage({
  page,
  scale: 2, fps: 60,
  output: './recording.mp4',
  flow: async ({ click, wait, signal }) => {
    await click(save)
    await page.getByText('Saved', { exact: true }).waitFor({ signal })
    await wait(3)
  },
})
```

The callback receives the same `page`, `signal` and helpers as a flow file. It can close over your script's locators and state. See the [runnable existing-page example](examples/existing-page.mjs); in a clone, run `node examples/existing-page.mjs` to save `.traceframe/existing-page.mp4` using synthetic local content.

Use Playwright 1.64.1 with Chromium, a fixed viewport, 100% browser zoom and an unscaled page. Traceframe checks the page's inner dimensions and visual viewport before starting capture, rejecting unsupported geometry with `CAPTURE_SIZE_MISMATCH`. `recordPage` keeps the page, context and browser open on success, failure and cancellation. It does not navigate, resize, run a `ready` hook, or change page timeouts. Your script owns setup and shutdown. The CLI and `record` continue to create and close their own browser.

`page` and a function `flow` are required. `output`, `audio`, `postRoll`, `flowTimeout`, `runDirectory` and `signal` have the same meaning as in `record`, and the return value is the same recording summary. Set `initialPointer: { x, y }` to choose the starting cursor position, and `voice: true` to narrate with `say()`. The page's viewport determines the dimensions; `scale` defaults to 1 and accepts 1 or 2, and `fps` defaults to 30 and accepts 30 or 60. Use these explicit settings instead of a preset. Browser setup options such as `url`, `browser`, `gpu`, `storageState`, viewport dimensions and `readyTimeout` are rejected.

To enable GPU rendering on a browser you launch, import `chromiumGpuArgs` from `traceframe` and pass `args: chromiumGpuArgs()` to `chromium.launch` or `chromium.launchPersistentContext`. Use `chromiumGpuArgs('off')` for software rendering. Combine the returned flags with any window or scale arguments your page needs. Before the first frame, `recordPage` checks the running browser and reports `graphics` in the result. If the check is unavailable, recording continues on the same browser with `fallbackReason: 'graphics-check-unavailable'`.

Traceframe moves the caller's pointer only after validating the first frame. To show the starting hover state from frame 0, move the page's mouse to your chosen `initialPointer` before calling `recordPage`.

For 2× frames, launch the caller's browser with `chromium.launch({ args: ['--force-device-scale-factor=2'] })`, create its context with `deviceScaleFactor: 2`, and pass `scale: 2` to `recordPage`. The same launch argument works with `launchPersistentContext`. Setting `deviceScaleFactor` alone does not ensure 2× screencast frames. Traceframe checks the first JPEG's actual dimensions before running the callback and rejects mismatches with `CAPTURE_SIZE_MISMATCH`.

If the page uses DOM fullscreen, such as a video player's fullscreen button, Chromium's default headless shell sizes it from the browser window, 800 × 600 pixels unless set. Launch that browser with the recording's pixel size too, for example `--window-size=3024,1964` for a 1512 × 982 viewport at scale 2. Browsers launched by `record` and the CLI already use the recording size.

Keep the viewport, zoom and visual scale fixed and the page open until `recordPage` settles. Page geometry is checked at startup. During the take, a frame whose size differs from the first stops recording with `CAPTURE_SIZE_CHANGED`. Capture follows the active recording page. To record another tab and return, await [switchPage()](docs/recording-flows.md#recording-a-popup). Use the page exclusively for recording: concurrent screencasts, context `recordVideo` and tracing with screenshots can change frame dimensions or supply stale frames. A size check cannot detect every conflict. Overlapping `recordPage` calls on the same page reject with `PAGE_RECORDING_ACTIVE`.

Await each asynchronous helper. The `mark()` helper is synchronous. Helpers observe cancellation before further pointer or scroll actions, and release a mouse button that was already pressed; an already-issued action may still complete. Arbitrary callback code must cooperate with `signal`, including passing it to supported Playwright operations. A flow timeout does not forcibly terminate that code. Sequential takes are supported after a successful screencast stop, including ordinary flow failures and cooperative cancellation. Startup or stop failures may need a new page or context; Traceframe leaves that recovery to the caller and does not stop a pre-existing caller screencast.

Traceframe removes its temporary capture unless `runDirectory` is supplied. For extension pages, use full Chromium; the headless shell alone does not load extensions. This path was checked on Linux with Playwright 1.64.1 and its bundled full Chromium using a synthetic extension.

### Add audio

Both `record` and `recordPage` accept `audio: { path: './sound.wav', offset: 0 }`. The CLI accepts the same settings:

```sh
npx traceframe record --url http://localhost:3000 --flow ./flow.mjs \
  --audio .traceframe/sound.wav --audio-offset 0.5 --out .traceframe/demo.mp4
```

`offset` is seconds from the first video frame to the first audio sample. Positive values add leading silence; negative values discard the beginning of the audio (in the CLI, use e.g. `--audio-offset=-0.25`). The default is 0. Short audio is padded with silence, and longer audio is trimmed to the video's end. Nothing is looped or stretched. The first audio stream is encoded as stereo AAC at 48 kHz, 192 kb/s; system FFmpeg must provide its standard `aac` encoder. Successful summaries include `audio: true`. Under a [voice-over](#add-a-voice-over), the audio is turned down while each line is spoken.

The input must be a local file, such as WAV, MP3, M4A or audio WebM. Static inputs are checked before browser recording, so a missing file or missing audio stream cannot waste a take (`AUDIO_INVALID`). After capture, an audio start at or after the video's end rejects with `AUDIO_OUTSIDE_VIDEO`. A negative offset that discards the entire source produces a silent audio track.

Traceframe reads the file without modifying or deleting it; use an input path different from the output and the reserved files in `runDirectory` (`capture.mkv`, legacy `capture.webm`, `render.filter`, `failure.png`, `failure.json`, `narration.wav`). Keep recordings in an ignored directory.

For audio recorded alongside the flow, supply an async function instead. It runs once after successful capture and post-roll, before rendering, so it can finalize the external recorder and return its file. `startedAt` is the first video frame's timestamp in epoch milliseconds:

```js
await recordPage({
  page,
  output: '.traceframe/demo.mp4',
  flow,
  audio: async ({ startedAt, signal }) => {
    const { path, startedAt: audioStartedAt } = await finishAudioRecording({ signal })
    return { path, offset: (audioStartedAt - startedAt) / 1000 }
  },
})
```

Here `finishAudioRecording` belongs to your script and reports the timestamp of its first recorded sample. Use timestamps on a shared clock, or determine the offset using an audiovisual marker. An offset corrects a constant alignment difference; it does not correct clock drift. Check markers near both ends of longer takes. See the [audio workflow](docs/recording-flows.md#align-external-audio).

Your script owns the external recorder and its cleanup, including on flow failure or cancellation. The audio function is skipped if capture fails and must cooperate with `signal` when supplied. It may finish writing after capture; a static input must already exist before recording. Neither form captures browser or system sound by itself; the recording guide shows [how to record the page's sound](docs/recording-flows.md#align-external-audio).

### Errors and cancellation

Traceframe's own errors are `TraceframeError` instances (exported by the package) with a `code`, such as `READY_FAILED` or `FLOW_TARGET_OBSCURED`. Other exceptions thrown by the flow become `FLOW_FAILED`, with the original thrown value in `cause`; existing Traceframe error codes and causes are preserved.

When available, `error.diagnostics` contains:

| Field | Meaning |
| --- | --- |
| `flowLocations` | Locations in the supplied flow file, as `{ file, line, column }` objects with an absolute path and 1-based line/column. Empty for a callback or when the error stack has no matching frame. |
| `recordingTime` | Elapsed seconds from the first captured frame for a capture-stage failure, measured before collecting failure artifacts. Omitted before the first frame and for later rendering failures. |
| `pageMessages` | The page's last five console errors and uncaught exceptions before a capture-stage failure, oldest first, as `{ kind, text, at }` objects. `kind` is `console` or `exception`. Chromium logs each failed load, HTTP error and refused connection as a console error, and the text then names its URL. In each word that holds a colon or a slash, as a URL does, everything after the first `?` or `#` is removed, since a query or fragment can hold a token. With an `@`, as before a user name and password, everything after the scheme is removed, unless the `@` starts a path segment, as in `/@vite/client`. The text ends at `data:`, where a data URL starts, since its data can hold anything; a word such as `metadata:` ends it too. `at` is seconds from the first captured frame, omitted before it. Omitted when there were none. |
| `capturePath` | Absolute path to the retained raw capture, only when `runDirectory` was supplied and saving succeeded. |
| `screenshotPath` | Absolute path to the saved failure screenshot, only when `runDirectory` was supplied and the screenshot succeeded. |
| `failurePath` | Absolute path to `failure.json`, which holds the error's `code`, `message` and these diagnostics, only when `runDirectory` was supplied and saving succeeded. |

A flow timeout may have no flow location because it is raised outside the blocked operation. Screenshots are best effort and have a five-second collection budget. Partial captures are flushed before browser shutdown, with no fixed time limit so slower storage can finish. Diagnostic failures do not replace the original error.

Pass `signal` to stop a recording early. Traceframe stops its recording/rendering work and removes its temporary files before rejecting with the signal's reason. `record` also closes its browser; `recordPage` leaves the caller's browser open. When you pass a signal, Traceframe leaves Ctrl-C and other termination signals to you. The CLI does this for you: the first Ctrl-C stops and cleans up, and a second one exits at once.

A stalled storage device can delay flushing and cancellation. A second Ctrl-C forces the CLI to exit and can discard unfinished writes. For a hard shutdown deadline, run the take in its own process group on POSIX or job object on Windows. Request cancellation first. If you must force termination, stop the entire group or job. Killing just the runner can leave FFmpeg running. After its processes exit, remove any unfinished `.traceframe-<uuid>.tmp.mp4` belonging to that take from the output directory. A hard kill can also leave the raw capture in the take’s `traceframe-<suffix>` directory under the system temp directory. Remove that directory once you have finished inspecting the take. If you supplied `--run-dir`, the raw capture is there instead.

## Capture quality and performance

The cursor and click pulses are always drawn at the full frame rate. All overlays, including captions, are drawn in the video's own 4:2:0 color format, which places each on the nearest even pixel. Chromium may capture page changes, such as scrolling and animations, at a lower rate at 2560×1600, depending on the machine. The video repeats the last page frame until the next one arrives. If the workload cannot sustain the desired cadence, increasing the encoded FPS repeats existing frames.

On a slower machine, smaller dimensions help most, so choose them explicitly if that tradeoff suits your recording: `--scale 1` leaves Chromium a quarter of the pixels to capture. In full-screen 4K60 video tests on a 2017 4-core laptop with GPU rendering, it saved about 60 distinct pictures per second, against 24–30 at scale 2. A lower encoded FPS shortens export but does not reduce capture work, and on a machine that cannot keep up, 60 FPS saves more distinct pictures than 30. Traceframe preserves your requested resolution and quality.

Use `--crf 16`, `--encoder-preset veryfast` and `--encoder-threads 0` to control the x264 export (API options `crf`, `encoderPreset`, `encoderThreads`). These are the defaults. In tests with 2560×1600 and 3024×1964 recordings, they gave about the quality and file size of CRF 18 with `fast`, the defaults before 0.13.0, and took 25–38% less time to export. Lower CRF gives higher quality and larger files. A slower preset spends more CPU time on compression. A positive thread count limits the video encoder's threads. Chromium capture quality is controlled separately.

`--capture-quality <1–100>` (`captureQuality` in either API) controls the JPEG frames exported by Chromium; the default is 85. In 3024 × 1964 tests with software rendering, 85 made captured frames about a third smaller than 95, with slightly lower CPU use and no visible difference in the exported MP4, and quality did not change how many frames Chromium captured. In [GPU rendering](#gpu-rendering) tests on machines whose CPU was the limit, 85 worked best: higher quality captured fewer pictures, and lower quality stalled video playback. Otherwise, use 95 for maximum detail, or a lower setting such as 75 for smaller temporary captures with softer fine detail. This is separate from the final MP4 encoder. Check representative moving content and text at the intended resolution before choosing a non-default value.

Use `--capture-diagnostics` (`captureDiagnostics: true` with `record` or `recordPage`) to include `captureStats` in the result. It reports received frames, their timestamp span and rate, the largest forward timestamp jumps and delivery gaps, and out-of-order timestamps. `lateFrames` counts frames older than the first received frame or the last written frame; `overflowFrames` counts frames dropped at the 64 MiB capture-buffer limit, and `maxBufferedBytes` reports its peak use. `writeWaitMs` and `maxWriteWaitMs` measure total and maximum time waiting for frame-write callbacks, including the final static frame; they do not measure durable disk writes. Slow writes can delay frame acknowledgments and reduce what Chromium sends, even when the writer drop counters stay at zero. For each explicit `scroll()`, `captureStats.scrolls` gives the start and end in seconds of its scroll, from when it starts in the page until it settles, the number of saved Chromium JPEGs that differ from the preceding picture (`changedFrames`), and that count per second of that time (`changedFps`). It also gives how far the target moved in CSS pixels (`distance`, omitted for instant jumps), the time from the first to the last new picture, leaving out a few set apart at either end such as a caret blink (`motionSeconds`), the frames Chromium delivered per second over that time, including identical ones across a plain area (`motionFps`), and the longest wait between them (`longestFreezeMs`). The choppy-scroll check uses `distance`, `motionSeconds`, `motionFps` and `longestFreezeMs`. This measures changes anywhere in the viewport, including unrelated animations. A stationary page can have zero changes, and export may repeat source pictures to reach its configured FPS.

When measuring performance, use an otherwise idle machine, keep the browser version, source codec, viewport and device scale fixed, and compare recorded image updates and audio timing as well as file metadata. Start performance comparisons with the Chromium build bundled with Playwright. A custom `--browser` executable can have different screencast performance even when recording succeeds.

For video-heavy flows, see [checking video playback](docs/recording-flows.md#check-video-playback), including optional page effects and media sizing.

### GPU rendering

By default, the CLI and `record()` try hardware rendering (`--gpu auto` or `gpu: 'auto'`). Before navigation, it checks Chromium's compositing status and renderer. If acceleration is unavailable or the GPU browser fails to start, it closes that attempt and uses software rendering instead. Navigation, `ready` and the flow run only on the selected browser; a later recording failure is not retried. Use `--gpu off` (`gpu: 'off'`) to render in software without trying the GPU.

Auto mode uses ANGLE's EGL backend on Linux and Chromium's platform backend elsewhere (Metal on the tested Mac). GPU access and driver support depend on the environment. These launch configurations were tested on Linux Intel/Mesa, Linux NVIDIA, Apple M3 Pro, and Windows with both NVIDIA GeForce RTX 3050 and Intel Arc graphics using Direct3D 11.

Both recording APIs include `graphics` in the result. When Chromium confirms hardware rendering, `hardwareAccelerated` is `true` and `renderer` names the GPU. Otherwise `hardwareAccelerated` is `false`. The graphics check reports `fallbackReason` as `software-rendering` when Chromium reports disabled GPU compositing or a software GL renderer, `gpu-device-unavailable` when a managed Linux browser draws in software with no accessible `/dev/dri/renderD*` device, or `graphics-check-unavailable` when Chromium's graphics status is unavailable. A managed launch can also report `gpu-launch-failed`. The check runs before capture. If the recording shows black or garbled areas, try software rendering with `--gpu off` or launch the caller's browser with `chromiumGpuArgs('off')`.

When a preferred GPU is unavailable, recording continues at the requested dimensions and output FPS. Read `graphics.advice` in the summary and mention the fallback once when delivering the video. The optional `graphics.adapter` names an identifiable device or vendor. On managed Linux launches, `graphics.deviceAccess` is `permission-denied` when access to every visible render device was denied. For example, if access was denied, offer to help grant the recording account GPU access and verify it with a short take. Scrolling can look less smooth even though the file is 60 FPS. An inconclusive check on a caller-owned browser leaves acceleration unverified. Managed `--gpu off` omits fallback advice. For a caller-owned browser, `recordPage()` can observe the graphics configuration but cannot infer why it was chosen. If you deliberately launched with `chromiumGpuArgs('off')`, skip the troubleshooting suggestion.

Traceframe does not change GPU drivers or permissions. On Linux, Chromium usually needs to open the GPU device (`/dev/dri/renderD*`), which the `render` group allows. That access is often missing over SSH, in services and in containers, so auto mode falls back to software and reports `gpu-device-unavailable`. An administrator can add the account to the group with `sudo usermod -aG render <user>`. New login sessions and restarted system services get the group, but running programs and anything they start keep their old groups. That includes `systemd --user` services: restarting one is not enough, so restart their manager with `sudo systemctl restart user@<uid>.service`, which stops everything else that manager runs, or restart the machine. To use the group right away for a single command, run it as `sg render -c '<command>'`. In Docker, pass the device with `--device` and, for a non-root user, its group ID with `--group-add`.

On a Linux laptop with Intel and NVIDIA GPUs, auto mode can pick the Intel one; `graphics.renderer` names the GPU used. To use the faster NVIDIA GPU, install NVIDIA's EGL library for the installed driver if it is missing (on Ubuntu, `libnvidia-gl-<driver version>`) and run Traceframe with `__EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/10_nvidia.json`.

With GPU rendering on macOS, Chromium can also decode video on the GPU: on the tested Mac, a 4K60 video took about 1.4 fewer processor cores, though no more pictures were recorded. Traceframe's launch flags keep video decoding in software on Linux and Windows. Headless Chromium on Linux cannot use GPU-decoded video. Hardware video decoding on Windows is untested. JPEG capture and final MP4 encoding still use the CPU; GPU rendering is not hardware video encoding. Smoother capture can store more frames and increase temporary storage and export time.

GPU rendering matters most for video-heavy pages. In full-screen 4K60 video tests at 3024 × 1964, it recorded several times more distinct pictures per second than software rendering. With spare CPU, a local 4K60 test video reached about 60 pictures per second, while YouTube's player settled at about 45; Chromium's screencast has no setting to raise that. On slower machines, video decoding and Chromium's JPEG capture compete for the CPU. Full Chromium, which extensions need, captured noticeably fewer pictures than the default headless shell on Linux, so use the default shell unless the flow needs extensions.

### Raw capture and temporary storage

Traceframe saves Chromium's JPEG frames and presentation timestamps directly into a temporary `capture.mkv`, then encodes the final MP4 after the flow ends. This avoids a live intermediate video encode and works with CPU or GPU browser rendering. Chromium frame timestamps are retained with microsecond precision; a 150 ms buffer orders delayed arrivals. The first received frame establishes the audio clock, so subsequently delivered frames older than that origin are dropped. Slow storage applies backpressure. The final renderer supplies the requested frame rate while keeping cursor animations smooth.

Moving content needs more temporary space than an inter-frame codec: at high resolution, allow hundreds of megabytes for short takes and potentially gigabytes for longer ones. Full-screen video recorded at 3024 × 1964 with GPU rendering took about 20–35 MB per second, roughly 1–2 GB per minute. Static pages need only a few stored frames. Captures are written to the system temporary directory, or to `--run-dir` (`runDirectory` in the API) when supplied.

SSD wear is usually a minor concern for occasional recordings; no special storage setup is needed. For frequent recording batches, you can optionally use an existing RAM-backed temporary directory to reduce SSD writes, provided it can hold the complete capture and leave ample memory for Chromium and export. If RAM-backed temporary storage is too small for a take, choose a disk-backed `--run-dir` and remove it afterward.

## Sample output

The video at the top is a narrated walkthrough of a made-up reports app, recorded in three scenes with the `standard` preset (2560×1600 at 60 FPS) and about 44 seconds long. It shows clicks timed to the spoken words, typing, captions placed clear of the result, timed scrolls, title cards between scenes, and a cut that removes most of a slow step's wait. The page, its synthetic data, the flows and the [scene manifest](examples/sample-video/scenes.json) are in `examples/sample-video/`.

The cursor and click-pulse artwork and the icons on the fixture and sample pages were made for Traceframe and are distributed under this repository's MIT license.

The fixture and sample pages use the [Inter](https://github.com/rsms/inter) font, included under the SIL Open Font License in `examples/fonts/OFL.txt`.

## Development

```sh
npm ci
npm test
npm run test:smoke
TRACEFRAME_PRESET=standard npm run test:smoke
npm run test:package
```

To release, set the version in `package.json` and `package-lock.json`, push all release changes to `main`, and publish a GitHub Release with the tag `v<version>` on the final tested commit containing those changes. The Release workflow reruns CI and stages the package on npm. A maintainer downloads it with `npm stage download <stage-id>`, checks that its files match `npm pack` at the tag, and approves it on npmjs.com with 2FA.

After editing an SVG in `src/assets`, run `npm run build:assets` to rebuild its 1× and 2× PNGs.

To re-record the sample video:

```sh
node src/cli.mjs scenes examples/sample-video/scenes.json
```

It is saved as `examples/sample-video/.traceframe/sample.mp4`, which Git ignores. Saved takes are reused until a flow or its recording settings change, so after editing only `reports.html`, or to record with a newer Traceframe, change `appBuild` in the manifest. The README plays a copy uploaded to the [v0.11.0 release notes](https://github.com/milkstrawai/traceframe/releases/tag/v0.11.0). To replace it, upload the new recording to a release's notes and update the link at the top of this file.
