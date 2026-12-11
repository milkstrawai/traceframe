# Write a recording flow

Use this guide yourself or give it to a coding agent with the journey you want to show. Traceframe provides pointer and scrolling helpers; the supplied Playwright page handles typing, file selection, and application checks.

## Run the example

The [narrated walkthrough](../examples/narrated-flow.mjs) opens a [local conversation demo](../examples/recipes.html). It clicks Send as the voice says “Send,” waits for the first reply to appear, then describes that reply and leaves it on screen to read. Setup happens before capture. The example uses native voice and captions.

After installing the [prerequisites](../README.md#prerequisites), run these commands on macOS or Linux:

```sh
npm install -g traceframe phonon-tts@0.7.1
TRACEFRAME_EXAMPLES="$(npm root -g)/traceframe/examples"
mkdir -p .traceframe
traceframe record \
  --url "file://$TRACEFRAME_EXAMPLES/recipes.html" \
  --flow "$TRACEFRAME_EXAMPLES/narrated-flow.mjs" \
  --out .traceframe/walkthrough.mp4 > .traceframe/walkthrough.json.tmp && \
  mv .traceframe/walkthrough.json.tmp .traceframe/walkthrough.json
```

In a repository clone with the development dependencies installed, use `node src/cli.mjs` in place of `traceframe` and set `TRACEFRAME_EXAMPLES="$PWD/examples"`. For a silent rehearsal with typing, file selection and scrolling, use [recipes-flow.mjs](../examples/recipes-flow.mjs) with the same page and `--preset draft`.

## Prepare the journey

For a walkthrough, start with the managed recorder at its default 2560×1600 and 60 FPS. Use `--preset macbook-14` for the native 14-inch MacBook Pro dimensions, and enable voice and captions when explaining the journey. Reserve `--preset draft` for a quick rehearsal.

On a new recording setup, run one short representative action at the intended settings. Check `recorder`, `width`, `height`, `fps` and `graphics` in the JSON summary, plus a positive `lineCount` for narration. If you launch Chromium yourself, correct its scale and GPU arguments before the full take. Once the setup is verified, record directly. Save the summary with the video so you can check its settings later.

If hardware acceleration was preferred and Chromium used software rendering, mention it once when delivering the video. Name the detected GPU and the cause when known, explain that motion may look less smooth, and offer to help with the next step in `graphics.advice`.

Inspect the running application at the recording viewport. Pick a short journey with a visible result and known demo data. Use role, label, or test-id locators; `locator.describe()` can make errors clearer.

Put setup and page readiness in `ready({ page, signal })`. This runs after initial navigation and before recording. Use `--storage-state` for an existing login, as below. For headers, locale, or themes, see [optional startup settings](#optional-startup-settings).

If your script already owns the page or an extension context, use [`recordPage`](../README.md#record-a-page-you-already-opened) with an inline callback. Prepare the page before calling it; the caller owns navigation and browser cleanup.

For a journey that plays video, also see [checking video playback](#check-video-playback).

## Save and switch login state

Add `.auth/` to your project's `.gitignore`; saved state can grant access to the account. To create it interactively, install full Chromium and open Playwright's login window:

```sh
mkdir -p .auth
npx playwright@1.64.1 install chromium
npx playwright@1.64.1 codegen --save-storage=.auth/first-account.json http://localhost:3000
```

Sign in normally, wait for the authenticated screen, then close the browser window to save the state. This requires a desktop/display; the headless-shell-only installation used for recording is insufficient. Record with the same application origin, including its port:

```sh
npx traceframe record \
  --url http://localhost:3000 --flow ./flow.mjs \
  --storage-state .auth/first-account.json --out ./recording.mp4
```

If a Playwright script already signs in, save state after checking that login finished and before closing its browser:

```js
await page.getByRole('heading', { name: 'Example workspace' }).waitFor()
await page.context().storageState({ path: '.auth/first-account.json', indexedDB: true })
```

Storage state includes cookies and local storage. The scripted `indexedDB: true` also saves IndexedDB, which some apps use for authentication; the codegen command above does not include it.

For a second account, save a separate file from a fresh login. To switch during a flow, first navigate the recorded page to `about:blank` to release its open IndexedDB connections. Apply the second account with Playwright 1.64.1's `setStorageState`, then return to the app on that same page and verify the account:

```js
await page.goto('about:blank')
await page.context().setStorageState('.auth/second-account.json')
await page.goto('http://localhost:3000')
await page.getByRole('heading', { name: 'Second account' }).waitFor()
await page.evaluate(() => document.fonts.ready)
```

Replace the URL and headings with your application's account-specific checks. `setStorageState` replaces cookies and origin storage, including local storage and IndexedDB, rather than just adding cookies. Neither saving nor replacing storage state handles `sessionStorage`; if the app uses it for authentication, restore or clear it separately for the relevant origins and follow the app's login requirements. Opening a replacement page would leave Traceframe recording the original page.

## Choose the right actions

Use Traceframe's `click`, `hover`, and `move` for visible pointer actions. Direct `locator.click()` and `page.mouse` calls move the browser pointer without updating Traceframe's overlay or click pulses. Use Playwright for the other actions below; their page changes appear in the video.

For a target clipped by a scrollable panel or covered by a sticky header, try `await scroll(target)` before the click. For a tooltip, a toast, or a closing dialog, wait until it is gone, or give the click a longer `dwell`. A covered click fails with an error that it "is covered at the click point" (`FLOW_TARGET_OBSCURED`); `hover` does not check for covers. See the [scrolling rules and limits](../README.md#scrolling).

Both automatic scrolling and `scroll(target)` can move the outer page, which closes some lists. For those lists, use their own scrolling container through Playwright, for example `await list.evaluate((element) => element.scrollTo({ top: element.scrollHeight, behavior: 'smooth' }))` to show the final options, then click the option. Wait for any opening animation before scrolling.

To show a result without a pointer action, use `await scroll(result)`. For a result taller than the view, use `await scroll(result, { block: 'start' })` to show its heading or `{ block: 'end' }` to show its final rows.

Pass `duration` in seconds to pace a scroll, for example `await scroll(heading, { block: 'start', duration: 1.2 })`. Zero jumps to the alignment immediately. Omit the option to use Chromium's smooth scroll. The timed movement includes nested scroll panels and same-origin frame ancestors. Chromium controls any movement outside a cross-origin frame. The helper waits for layout to settle after the movement. Timed scrolls on one page run in call order, including when started together with `Promise.all()`.

While rows are arriving, scroll a heading whose size and position stay stable, for example `await scroll(resultHeading, { block: 'start' })`. To align the whole result, wait until its size settles.

Focus a field visibly, then type with a delay in milliseconds:

```js
await click(message)
await message.pressSequentially('A short question', { delay: 45 })
```

For an upload, hover the visible control, set the actual file input, and wait for the application's selected-file feedback. The visible label or drop zone and the input are often different elements:

```js
const dropZone = page.getByText('Choose a file', { exact: true })
const fileInput = page.getByLabel('Choose a file')
await hover(dropZone)
await fileInput.setInputFiles('./sample.txt')
await page.getByText('sample.txt').waitFor()
await wait(0.6)
```

A relative path is resolved from the directory where you run Traceframe. File selection does not show an operating-system file picker. The complete example supplies an in-memory fake file so it can run on its own.

If a control moves away while the pointer is arriving or dwelling, `click()` can aim once more before pressing. A second movement fails the action. Once the mouse is down, Traceframe never retries that submission.

### Recording a popup

Await `switchPage(page)` to follow a popup or another tab in the same browser context. Keep the original page handle to switch back, including after a popup closes. Each page needs the same capture geometry. Finish pointer actions before switching. The recorded pointer and clock carry over, and the last picture stays on screen until the new page delivers its first frame.

```js
export default async function ({ page, click, switchPage }) {
  const opened = page.waitForEvent('popup')
  await click(page.getByRole('button', { name: 'Open preview' }))
  const preview = await switchPage(await opened)
  await click(preview.getByRole('button', { name: 'Save' }))
  await switchPage(page)
}
```

## Wait for the current result

Before a follow-up, wait for the application to show that the current step is complete. For a conversation that appends completed replies, the example waits for the next reply by index. For streamed answers, wait for that request's completion indicator instead; the first visible text or a previous reply is not completion.

Set a Playwright timeout explicitly when an individual operation may exceed its usual 30 seconds, such as `await newReply.waitFor({ timeout: 60_000 })`. Use Traceframe's `wait(seconds)` for reading time. Each helper wait is limited to 30 seconds, and the whole flow has a 120-second timeout that `--flow-timeout` (`flowTimeout` in the API) raises.

## Add captions and reading time

For a narrated video, use [`say()`](../README.md#add-a-voice-over). The speech sets the reading time. Run actions in `during`, and use `captionText` for names that need a different spoken spelling.

In a silent walkthrough, `caption()` burns the text into the export for its `duration`, which defaults to 2 seconds. Allow about 12 characters per second and at least 2.5 seconds to read. When a caption introduces an action, show it, pause for reading, perform the action, then hold the result for 2.5–4 seconds. A caption keeps clear of what changed on the page, such as a menu that opened. Use `avoid` to name the result it should keep clear first, or set an explicit top or bottom position. The summary includes the caption's start and end times.

```js
await click(page.getByRole('button', { name: 'Save' }))
const balance = page.getByTestId('balance')
await balance.waitFor()
await caption('The balance is now zero.', { duration: 3, avoid: balance })
```

To keep a caption visible while an action runs, await both in `Promise.all()`.

Keep captions short. Split longer text into separate captions so each reading pause stays within the helper's 30-second limit. Reading pauses and result holds count toward the flow timeout; for a longer video, raise it with, for example, `--flow-timeout 240` (seconds).

## Optional startup settings

`page.emulateMedia({ colorScheme: 'dark' })` in `ready` updates CSS themes that follow the browser's color scheme. If the app reads the setting only at startup, set it before opening the app, as below.

If the application needs request headers, a browser locale, or a color scheme from startup, record `--url about:blank` and open the application yourself in `ready`. Keep only the lines you need:

```js
export async function ready({ page }) {
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.setExtraHTTPHeaders({ 'x-demo-access': 'demo' })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setLocaleOverride', { locale: 'ar-EG' })
  await cdp.send('Emulation.setUserAgentOverride', { userAgent: '', acceptLanguage: 'ar-EG' })
  await page.goto('http://localhost:3000')
  await page.getByRole('heading', { name: 'Example workspace' }).waitFor()
  await page.evaluate(() => document.fonts.ready)
}
```

The two `Emulation` calls set the locale that `navigator.language`, `Intl`, and the `Accept-Language` header use; the empty `userAgent` keeps Chromium's own user agent and client hints. Traceframe waits for web fonts only on the `--url` page, so the last line waits for the application's fonts.

## Record, inspect, and refine

Use `--preset draft` while writing the flow and the default preset for the final video.

While writing the flow, pass `--run-dir` with an ignored folder, such as `.traceframe/runs/demo`. Use a separate directory for each take. A failed take keeps its partial `capture.mkv` when available, attempts a viewport screenshot, `failure.png`, and saves the error with its diagnostics as `failure.json`. An interrupted capture may be incomplete. The raw capture has no added cursor overlay and may include repeated final frames after the failure time.

A failed take may already have submitted real jobs, so reset demo data before recording again. Check the finished file for decode errors:

```sh
ffmpeg -v error -xerror -i ./recording.mp4 -f null -
```

For a visual overview of the whole recording, sample roughly every two seconds into numbered contact sheets. Add `.traceframe/` to your project's `.gitignore` and use a new inspection directory for each take:

```sh
mkdir -p .traceframe/review/take-1
ffmpeg -i ./recording.mp4 \
  -vf "select='isnan(prev_selected_t)+gte(t-prev_selected_t,2)',scale=640:-1,drawtext=text='%{pts\:hms}':x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.6,tile=4x5:padding=4" \
  -fps_mode vfr .traceframe/review/take-1/sheet-%03d.png
```

Each sheet holds 20 timestamped samples, covering about 40 seconds. The command continues through the entire input; the last sheet may have empty cells. Do not add `-frames:v 1`, which would stop after the first sheet.

On FFmpeg 5.0, replace `-fps_mode vfr` with `-vsync vfr`.

Timestamp labels require FFmpeg's `drawtext` filter and an available font. Homebrew's current standard `ffmpeg` omits that filter; run `brew install ffmpeg-full` and use `"$(brew --prefix ffmpeg-full)/bin/ffmpeg"` in place of `ffmpeg` in the command above. If `drawtext` is available but no default font is found, add `fontfile=/path/to/font.ttf:` before `text=`.

Inspect every sheet, then extract important results, account changes and transitions at the video's full resolution. For example, inspect the frame at 12.4 seconds:

```sh
ffmpeg -ss 00:00:12.400 -i ./recording.mp4 \
  -frames:v 1 -update 1 .traceframe/review/take-1/detail-12.400.png
```

Small text, focus rings and brief glitches can disappear in the reduced samples. Extract nearby frames around a suspicious transition and check caption reading pauses, pointer motion and result holds against the flow's timing. Contact sheets and successful decoding alone do not establish readable pacing or smooth motion. An agent preparing a demonstration should complete these checks before presenting it for the human's feature review. A low `captureStats.receivedFps` does not by itself mean choppy motion: Chromium sends frames only when the page changes, so pauses between changes lower this average and raise `maxFrameGapMs`. For scrolls, read `choppyScrolls` in the summary instead, or the `choppy-scroll` findings of `traceframe review`: they list each `scroll()` that received too few frames while moving, or paused. Check those moments in the export, and if the take used software rendering, mention it with the GPU advice when delivering the video.

## Record several scenes

Use a [scene manifest](#assemble-scenes-and-retake-one-chapter) to resume a recording or replace one chapter. For independently delivered MP4s, start with one scene at a time so capture and export have the machine to themselves. Give each scene its own MP4 and run directory. Save each summary after its recording succeeds. On restart, reuse those completed videos and resume with the first unfinished scene. Independent recordings can run concurrently on separate pages if the machine has enough headroom.

For an API batch, pass one `AbortSignal` to each `record()` or `recordPage()`. Have the runner abort it on interruption and await the current call before exiting. For a CLI subprocess, forward the interrupt to the Traceframe process and wait for it to exit. This lets Traceframe stop its encoder and discard the unfinished output. On POSIX, a custom FFmpeg shell wrapper should use `exec` to launch the encoder so it receives the stop signal. Close any browser you opened and stop external audio recorders in your own `finally` block. A retained raw capture can be partial. Use the successfully returned summary to identify a finished scene.

## Review a narration cue or transition

Save the recording summary alongside the final MP4 as in [the narrated example](#run-the-example). The [cue review script](../examples/review-cue.mjs) lists each spoken line, word-timed click, silent caption, and named mark on the video clock. A relative video path is resolved from the summary’s directory. For an absolute video path, the script first looks beside the summary for an archived copy with the same filename, then tries the original path. Add a `mark()` when your flow observes the page’s visible response.

```sh
node "$TRACEFRAME_EXAMPLES/review-cue.mjs" .traceframe/walkthrough.json
node "$TRACEFRAME_EXAMPLES/review-cue.mjs" .traceframe/walkthrough.json line 3
node "$TRACEFRAME_EXAMPLES/review-cue.mjs" .traceframe/walkthrough.json click 2
node "$TRACEFRAME_EXAMPLES/review-cue.mjs" .traceframe/walkthrough.json mark 1
```

Each selection prints a fresh directory beside the summary. Open `before.png` and `after.png` for the full-size frames on either side of the event, then play `replay.mp4` with sound. A line replay starts one second before speech and ends one second after it, within the available footage. A click uses its line number and centers the replay on the cursor pulse. The page can respond a few frames later. A mark uses its position in the summary's `marks` array.

For the example, check that the click pulse lands on “Send,” the reply is visible when line 3 begins, and the caption leaves it readable. When a result appears late, wait for its specific visible state before calling `say()`. If a screen disappears too quickly, leave a reading hold in the flow and replay that transition after the next export.

## Check video playback

For a video-heavy journey, check playback in your first take at the final recording settings; a separate check before recording is not needed. Record that take with `--capture-diagnostics` (`captureDiagnostics: true` in the API) and [inspect the saved motion](#record-inspect-and-refine) of its video segment. Capture diagnostics count delivered frames, which can contain repeated pictures; a final MP4 reporting 60 FPS does not establish 60 distinct captured images per second, and a 30 FPS source cannot provide 60 distinct video frames per second. If the video looks smooth, later takes need no new playback check until the browser, recording settings or workload changes.

On YouTube, the player's **Settings (gear) → Ambient mode → Off** can reduce expensive background drawing during CPU-only playback. Ambient mode is available only with YouTube's dark theme; check the setting under the theme you will record. Disable this decorative effect only when it is unnecessary for the demonstration, and verify the setting before the take. Use the site's setting in `ready`, or prepare the caller-owned page before `recordPage`; Traceframe does not change it automatically.

If the journey enters fullscreen, wait for the fullscreen layout, not only for `document.fullscreenElement`. On a slower test machine, YouTube sometimes reported fullscreen while keeping its normal page layout. Check that the video's bounding box reaches the viewport's width or height; if it does not within a few seconds, exit fullscreen and enter it again. One retry fixed every such case in those tests.

For video assets you control, matching the source dimensions to the displayed physical pixels can avoid costly browser resizing during CPU-only playback. Physical dimensions include device scale: a video displayed 1512 CSS pixels wide at scale 2 occupies 3024 physical pixels. Preparing another asset can change image quality, so compare it with the original and preserve the intended framing. Do not silently replace third-party media, crop content or lower the required output resolution to claim a performance improvement.

If the video looks choppy:

1. Apply any preparation above that suits the demonstration and make one more take at the same recording settings.
2. Check `graphics.hardwareAccelerated` in the result. For a caller-owned page, launch Chromium with `args: chromiumGpuArgs()` from `traceframe`. If it is `false`, or `graphics.renderer` names a slower GPU than the machine has, see [GPU rendering](../README.md#gpu-rendering) for fixes; most change system settings, so ask the machine's owner first. A managed Linux browser can report `gpu-device-unavailable` when its account cannot open a GPU device. For a caller-owned page, `software-rendering` describes what Chromium reported.
3. If the video is still choppy, or nothing applies, keep the requested output dimensions, playback speed and source quality, finish the requested recording and report the limitation. Mention that a smaller scale usually helps most on a slower machine: `--scale 1` (`scale: 1` in the API) leaves Chromium a quarter of the pixels to capture, while a lower FPS does not reduce capture work.

For optional diagnosis of playback without recording, let buffering and any extension processing warm up, then read the video's `getVideoPlaybackQuality()` counters before and after a representative segment with recording off, for example in `ready` or before `recordPage`. Page preparation can improve playback while capture remains expensive.

## Diagnose a failed take

The CLI keeps the original error message and adds available context on standard error. For example:

```text
traceframe: [FLOW_FAILED] Expected the Saved status.
  Flow: /project/review.mjs:18:9
  Recording time: 12.35 s
  Page at 11.80 s, console error: Failed to load resource: net::ERR_CONNECTION_REFUSED (http://localhost:3000/api/invoices)
  Capture: /project/.traceframe/runs/demo/capture.mkv
  Screenshot: /project/.traceframe/runs/demo/failure.png
  Details: /project/.traceframe/runs/demo/failure.json
```

The `Page` lines are the page's last five console errors and uncaught exceptions, which often explain a step that waited in vain: an API that was not running, or a dev server that refused the page's own connection. Chromium reports each failed load as a console error, which then names its URL. `failure.json` holds the same report for a script to read. Inspect the reported screenshot, then the capture near the reported time if needed. The time is measured from the first captured frame before diagnostic collection; it is not the raw file's duration. Correct the locator or application check and reset demo data before retrying.

Only paths saved for the current attempt are reported. A closed or unresponsive page may prevent a screenshot or capture from being saved. Errors before the first frame have no recording time, and a flow timeout may have no source location. Without `--run-dir`, flow locations and timing are still reported when available, but temporary captures are removed and no failure screenshot is saved. The API exposes the same context through [`error.diagnostics`](../README.md#errors-and-cancellation).

## Align external audio

Capture the application's actual processed output with your own audio recorder, then pass its local file through [`audio`](../README.md#add-audio). Use the same prepared page with `recordPage` when the audio setup needs a caller-owned context. Audio recording remains your script's responsibility; Traceframe aligns and encodes the supplied file in the final MP4.

Playwright mutes Chromium when it runs headless, which is its default and how `record` and the CLI run it, so a recorder hears nothing from the page. To record the page's sound, launch the browser yourself with `ignoreDefaultArgs: ['--mute-audio']` and record with `recordPage`.

On Linux with PipeWire, the default on current Ubuntu and Fedora, the page can play into a virtual speaker of its own. Other sounds stay out of the recording, the take plays silently, and no sound card is needed. Create the speaker once:

```sh
pw-cli create-node adapter '{ factory.name=support.null-audio-sink node.name=traceframe-sound node.description=Traceframe media.class=Audio/Sink object.linger=true audio.position=[FL FR] }'
```

Then send the browser's sound to it, and record it while the take runs:

```js
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, rm } from 'node:fs/promises'
import { chromium } from 'playwright'
import { recordPage } from 'traceframe'

const browser = await chromium.launch({ ignoreDefaultArgs: ['--mute-audio'], env: { ...process.env, PULSE_SINK: 'traceframe-sound' } })
const page = await browser.newPage()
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

A recorder that stops before the take ends fails the take, and an earlier take's recording is never used. On the test machine, the sound landed about 25 ms after its picture; check yours with a marker, as below. Remove the speaker with `pw-cli destroy traceframe-sound`.

Use a distinct sound and visible change as a synchronization marker. If the visible change lands at 2.00 seconds in the video and its sound starts at 2.08 seconds in the audio file, pass `offset: -0.08`. Measure on the actual recorded streams, accounting for capture-device and encoder latency. For a live recorder, the audio supplier's `startedAt` gives the video clock; the recorder's timestamp must refer to its first sample on a shared clock.

Inspect the rendered result with audio enabled, and compare another marker near the end. If the difference grows, a constant offset is insufficient: correct the external recording's rate separately before adding it. Traceframe never changes audio speed or pitch. Trimmed audio ends with the video, including post-roll; shorter audio leaves silence. For independent takes, calculate alignment for each take and close the external recorder in your script's `finally` block.

## Edit the finished video

Edit the finished MP4 with FFmpeg rather than changing the flow. Editing finished frames keeps the page and cursor together. Keep the original, and say when a clip's pacing was edited.

To speed up an idle stretch, mark its start and end in the flow. The recording summary's `marks` array gives both positions in seconds from the first frame. For narrated sections, `lines` gives the start and end of each spoken line on the same clock.

```js
export default async function ({ page, click, mark, signal }) {
  await click(page.getByRole('button', { name: 'Export' }))
  mark('export started')
  await page.getByText('Export complete').waitFor({ signal })
  mark('export finished')
}
```

This command plays seconds 2 to 9 at 4× speed. Set `fps` to the video's frame rate: 60 for the default preset, 30 for draft. It drops the audio track; to keep audio synchronized, apply the same cuts and speed changes to its timeline, including when speeding up silent intervals.

```sh
ffmpeg -i recording.mp4 -filter_complex "[0:v]trim=0:2,setpts=PTS-STARTPTS[a];[0:v]trim=2:9,setpts=(PTS-STARTPTS)/4[b];[0:v]trim=9,setpts=PTS-STARTPTS[c];[a][b][c]concat=n=3,fps=60[v]" -map "[v]" -c:v libx264 -crf 18 -movflags +faststart faster.mp4
```

For an animated preview where an MP4 does not play inline, make a WebP. Not every FFmpeg build includes the WebP encoder.

```sh
ffmpeg -i recording.mp4 -vf "fps=12,scale=1280:-1" -c:v libwebp_anim -quality 75 -loop 0 preview.webp
```

For a smaller MP4 to share, re-encode a copy. Traceframe encodes at high quality, so a one-minute scrolling take at the default preset was 36 MB in tests. This command, which keeps any audio, made that take about 3 times smaller and an app demo about 2 times smaller. Text stayed sharp in still frames and became slightly softer while scrolling:

```sh
ffmpeg -i recording.mp4 -c:v libx264 -crf 28 -c:a copy -movflags +faststart smaller.mp4
```

Where the video will appear at half its size or smaller, replace `-crf 28` with `-vf "scale=trunc(iw/4)*2:-2" -crf 23` for a file about 5 to 7 times smaller. The filter halves both dimensions and keeps them even, as the encoder requires.

## Optional sharing

With push access to a repository, current [GitHub CLI](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli) can attach the MP4 to a comment so it plays there; check `gh pr comment --help` for your version. An MP4 hosted elsewhere shows as a link, not a player, so use the WebP preview there. Upload only when asked and after checking that the recording suits the destination; recording itself uploads nothing.

## Assemble scenes and retake one chapter

Save a JSON manifest next to the flow files. Each scene has a stable ID and a chapter title. Paths in the manifest are relative to the manifest. Use a distinct directory for each project.

```json
{
  "directory": ".traceframe/takes",
  "output": ".traceframe/demo.mp4",
  "defaults": { "preset": "standard", "appBuild": "demo-1" },
  "scenes": [
    { "id": "setup", "title": "Set up the account", "card": { "background": "black" },
      "record": { "url": "./recipes.html", "flow": "./narrated-flow.mjs" } },
    { "id": "result", "title": "Review the reply", "take": "./saved-reply.json" }
  ]
}
```

Run `traceframe scenes demo.json` to record missing scenes sequentially and assemble them. Run `traceframe scenes demo.json --retake setup` to replace just that take. The API is `recordScenes({ manifest, output, retake, signal, onProgress })`. The returned summary includes chapter IDs, source takes, content starts, marks and narration on the assembled timeline. Chapters are embedded in the MP4. Each optional card shows the scene title on a black or white background. Without a `duration`, the card stays up for the title's reading time: about 12 characters per second and at least 2.5 seconds. A `duration` in seconds replaces it.

The manifest can mix new recordings and saved Traceframe summaries with matching dimensions and FPS. Keep an archived MP4 beside its summary. Completed takes survive interruption and failed assembly. Changes to the recording options or the flow file select a fresh take. Change `appBuild` or request a retake when the app, imported helpers or fixtures change. Changing chapter titles or scene order reuses the takes. Older takes remain in the project directory for review. A truthy `record.runDirectory` keeps raw files under that take's own `raw/` directory, including on failure. Set `defaults.crf`, `defaults.encoderPreset` and `defaults.encoderThreads` to control the x264 encoding.

The movie copies each take's video: a whole take, or across a cut, every whole group of pictures between keyframes. Only title cards, holds and the frames between a cut and the nearest keyframe are encoded, with the `crf` and `encoderPreset` in their take's summary, so they join the copied video. When fewer than three frames lie between a cut and that keyframe, the next group is encoded with them. A summary from Traceframe 0.12 or earlier has neither setting, so Traceframe assumes its take used the manifest's settings or, without them, CRF 18 and `fast`, the defaults then. A cut take whose frames are off the frame clock, such as a variable-frame-rate recording from elsewhere, is encoded in full. When codec headers or decode timing still differ, Traceframe joins the decoded frames and encodes the master with the project defaults. The movie's summary gives `crf` and `encoderPreset` when the whole movie has them: the project's when it was encoded in full, or else those every take's summary gives, when they are the same. So a movie used as a take in another assembly is copied too. A movie of takes with different or unknown settings has neither.

### Cut waits and hold the result

Mark the start and end of a backend wait with `mark('waiting')` and `mark('ready')`. Add `"cuts": [["waiting", "ready"]]` to that scene, and optionally `"endHold": 1.5` to freeze the last kept frame in silence for reading. Endpoints can also be times in seconds in the original take. Edits snap to frame boundaries and apply to the finished picture and its audio together, including the cursor and captions. The output summary moves retained cues onto the new clock. A caption that spans a cut keeps one cue. A caption visible on the frozen frame extends through the hold. A cut can remove a complete line of speech. A cut through part of a line is refused. Adjust edits and reassemble using the same saved take.

### Inspect a complete export

Run `traceframe review .traceframe/walkthrough.json` or call `reviewTake({ summary, signal })` for a JSON cue list and intervals to inspect. Review compares the movie against the summary’s duration on the frame clock, its recorded dimensions and FPS when supplied, and any promised audio stream. A mismatch returns a `media-mismatch` finding with an empty cue list. A mismatch or decode error gives the CLI a failing exit status.

Review decodes the matched MP4 and flags these:

- Near-black or near-white pictures that last 0.3 seconds: at least 99.8% of the picture, so a sparse page is not one.
- Flashes, `white-flash` or `black-flash`: from 2 frames to a second whose near-white or near-black share of the picture rises at least 50 points above the frame before them, then falls at least 50 points below their highest. A dark page that shows white between pages is one.
- Audio below −40 dB for four seconds while the picture also stays still, since a flow may type or point without narration.

It also flags chapters with less than 1.5 seconds of reading time after a caption appears, narration ends, or a click or mark occurs, whichever comes last. Time on a held caption counts. A `short-title-card` finding marks a title card shown for less than its title's reading time, with that `minimum` in seconds. A `choppy-scroll` finding repeats each entry of the summary's `choppyScrolls`, and a `page-unchanged` finding each narration line marked `pageUnchanged`, with its `line` number; assembled scenes carry them on the movie's timeline. Title cards are left out: a blank picture or silence that runs on past a card counts from the card's edge, if it still lasts that long. Intentional pauses and nearly empty pages can still meet the thresholds. Use the cue number with the cue review example to see the neighboring frames and hear the transition.
