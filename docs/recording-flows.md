# Record a walkthrough

[Example](#run-the-example) · [Write a flow](#write-a-flow) · [One flow](#record-one-flow) · [Several scenes](#record-several-scenes) · [Review](#check-the-recording) · [Common tasks](#common-recording-tasks) · [Troubleshoot](#diagnose-a-failed-take) · [Sharing](#edit-and-share-a-copy)

## Prepare the project

Follow the [installation instructions](../README.md#install). Run the shell examples from the project root on macOS or Linux.

Keep flows, recordings, and summaries in `.traceframe/` and login state in `.auth/`. Check that Git ignores both directories before saving anything private. If needed, add `.traceframe/` and `.auth/` on separate lines to the file printed by `git rev-parse --git-path info/exclude`. This also works in linked worktrees and leaves the project’s tracked files unchanged.

## Run the example

The [example flow](../examples/narrated-flow.mjs) clicks **Send** as the voice says “Send,” then waits for the reply before describing it. The [demo page](../examples/recipes.html) runs locally. No messages leave the page.

These commands install the example files and CLI under `.traceframe/tools/`. If you’re recording your own app with `npx`, skip to [Write a flow](#write-a-flow).

```sh
mkdir -p .traceframe
npm install --prefix .traceframe/tools traceframe phonon-tts@0.7.1
TRACEFRAME_EXAMPLES="$PWD/.traceframe/tools/node_modules/traceframe/examples"
demo_url=$(node -p 'require("node:url").pathToFileURL(process.argv[1]).href' "$TRACEFRAME_EXAMPLES/recipes.html")
.traceframe/tools/node_modules/.bin/traceframe record \
  --url "$demo_url" \
  --flow "$TRACEFRAME_EXAMPLES/narrated-flow.mjs" \
  --out .traceframe/walkthrough.mp4 > .traceframe/walkthrough.json.tmp && \
  mv .traceframe/walkthrough.json.tmp .traceframe/walkthrough.json && \
  .traceframe/tools/node_modules/.bin/traceframe review .traceframe/walkthrough.json
```

Open `.traceframe/walkthrough.mp4`. The JSON file records the timing of each line and word-timed click. Writing to a temporary file first preserves the last successful summary if a retake fails.

- **From a Traceframe checkout** — After `npm ci`, skip the example install, set `TRACEFRAME_EXAMPLES="$PWD/examples"`, and use `node src/cli.mjs` for both commands.
- **With a global install** — Run `npm install -g traceframe phonon-tts@0.7.1` once, set `TRACEFRAME_EXAMPLES="$(npm root -g)/traceframe/examples"`, and use `traceframe` directly.
- **Without narration** — Try [recipes-flow.mjs](../examples/recipes-flow.mjs) with the same page. It types, selects a file, and scrolls.
- **For a complete walkthrough** — [Recreate the three-scene README demo](https://github.com/milkstrawai/traceframe/blob/main/CONTRIBUTING.md#recreate-the-readme-demo) in a Traceframe checkout.

<details>
<summary>Check the browser and FFmpeg without installing the voice runtime</summary>

```sh
mkdir -p .traceframe
printf '%s\n' 'export default async function ({ wait }) { await wait(0.2) }' > .traceframe/smoke.mjs
npx -y traceframe record --url 'data:text/html,<h1>Traceframe smoke</h1>' \
  --flow .traceframe/smoke.mjs --out .traceframe/smoke.mp4 --preset draft
```

</details>

## Write a flow

Choose a starting state, one task, and a visible result. Inspect the running app at the [recording viewport](cli-and-api.md#presets) and use Playwright locators based on roles, labels, or test IDs. Use demo data and reset any state the flow changes before a retake.

Traceframe opens a fresh browser. For pages behind a login, [save a demo session](#save-and-switch-login-state) and pass `--storage-state .auth/account.json` to `record` or set `storageState` in your scene manifest.

Run `mkdir -p .traceframe/review` and save this short flow as `.traceframe/review/send.mjs`. It works with the conversation demo above. For your app, change the locators, actions, and expected result together.

```js
export const voice = true

export async function ready({ page }) {
  await page.getByRole('textbox', { name: 'Message' }).fill('When does the workshop start?')
}

export default async function ({ page, say, wait }) {
  const send = page.getByRole('button', { name: 'Send', exact: true })
  const reply = page.getByText('Reply 1: When does the workshop start?', { exact: true })
  await say('Choose Send to ask the question.', {
    click: send, on: 'Send', during: () => reply.waitFor(),
  })
  await say('The reply appears below the form.', { avoid: reply })
  await wait(1.5)
}
```

`ready` runs before capture. The default function runs on camera. Use Traceframe’s [pointer helpers](flow-api.md#pointer) for visible clicks. Here, [`during`](flow-api.md#voice-over) starts waiting before the click, and `say()` waits for the reply before the next line. For a streaming reply, wait for that request’s completion indicator.

Keep standard output free for the JSON summary. Use `console.error()` for debug messages in a flow.

## Record one flow

Use `record` for a single demo. If you need a chapter marker, title card, cut, or end hold, use [`scenes`](#record-several-scenes) even for one flow.

Run the flow above with your app’s URL or the `demo_url` from [Run the example](#run-the-example).

```sh
npx -y -p traceframe -p phonon-tts@0.7.1 traceframe record \
  --url http://localhost:3000 \
  --flow .traceframe/review/send.mjs \
  --out .traceframe/review/send.mp4 > .traceframe/review/send.json.tmp && \
  mv .traceframe/review/send.json.tmp .traceframe/review/send.json && \
  npx -y -p traceframe -p phonon-tts@0.7.1 traceframe review .traceframe/review/send.json
```

For a rehearsal, add `--preset draft` and use separate draft filenames. If your script already owns a page, use [`recordPage()`](cli-and-api.md#record-a-page-you-already-opened).

If the user requests separate clips, run `record` once per flow, one at a time. Give each MP4 and its summary a unique name.

### Loading flashes

When the current tab navigates, reloads or changes routes in a single-page app, Chromium can briefly show a blank white or black screen. Traceframe holds the last visible picture through that gap in the MP4. The next page appears at its original time. The cursor, captions and audio continue normally.

The whole gap must last at most one second, with a distinct picture on each side. It can overlap the navigation or start within a second afterwards. Traceframe checks the original pixels, so text, spinners and loading skeletons stay visible. The first load of a new tab is outside this check.

The [take summary](cli-and-api.md#the-recording-summary) lists the intervals in `hiddenFlashes`, split by color if the blank changes from white to black or vice versa. Black includes Chromium’s dark-mode background.

To demonstrate loading behavior or an intentional blank transition, use `--keep-loading-flashes` or set `keepLoadingFlashes: true` in the recording or scene settings. The raw capture always keeps the original frames. Use `--retake` to apply the feature to a previously recorded scene.

### Cursor and click effects

Use [`press('ControlOrMeta+k')`](flow-api.md#keyboard-shortcuts) when a shortcut opens a menu. Show a right-click with `click(row, { button: 'right' })`, a double-click with `click(row, { clickCount: 2 })`, or a range selection with `click(lastRow, { modifiers: ['Shift'] })`. Brief labels identify these gestures when there’s space clear of captions and subjects. Use a locator for the specific heading or cell you want to point to. On wide elements the cursor looks for the visible text.

For a walkthrough people will watch in a small player, try adding `--adaptive-cursor --hide-idle-cursor --click-sound` to `record`. All three are optional and work independently, with or without [automatic zoom](#automatic-zoom).

- **Adaptive cursor** makes the arrow 40% larger in a wide shot. As the camera moves in, it gradually removes the extra enlargement. At 1.4× zoom and above, you see the usual zoomed cursor. The tip stays on the same point.
- **Hide idle cursor** fades the arrow out after two seconds of inactivity. If you point at something during or just before a spoken line, the two seconds start when the line ends. The arrow stays visible while waiting to press and skips short gaps. It returns for the next move, click or automatic click zoom. Narration focus alone leaves it hidden. The page can still show a tooltip or hover style.
- **Click sound** adds a tap on mouse-down and a softer sound on release, including for word-timed clicks. On a [drag](flow-api.md#dragging), the second sound plays when the item drops. Each [`press()`](flow-api.md#keyboard-shortcuts) plays one quiet keystroke. [`type()`](flow-api.md#typing) adds lighter taps as characters appear. Try `--click-volume 0.5` to lower all these sounds. Traceframe limits peaks when mixing with narration or external audio. A take without these actions gets no extra audio track.

In `record()`, `recordPage()` or a scene manifest’s `defaults` or `record` settings, use the [JavaScript options](cli-and-api.md#record-options).

```json
{ "adaptiveCursor": true, "hideIdleCursor": true, "clickSound": true, "clickVolume": 1 }
```

### Automatic zoom

Add `--auto-zoom` to `record` to let Traceframe choose which clicks to show up close. A take can stay wide throughout. In JavaScript, pass `autoZoom: true` to `record()` or `recordPage()`. In a scene manifest, put `"autoZoom": true` in `defaults` or one scene’s `record` settings. Importing an existing MP4 as a take keeps its original framing.

Keep a specific click wide with `await click(settingsButton, { zoom: false })`. For an explanation without a click, use [narration focus](flow-api.md#narration-focus). For example, `await say('Compare these totals.', { focus: [lastMonth, thisMonth] })` keeps both totals in view. The agent names the subjects in the flow and Traceframe handles the camera during export.

Traceframe starts moving 0.75 seconds before a [helper click](flow-api.md#pointer), including one timed to a spoken word. It covers most of the distance by the press, then slows to a stop as the result appears. It usually starts pulling back one second after the last press. Typing does not extend the hold. When a click changes most of the page, the camera can pull back sooner to show the result. Leave at least two seconds after the last click to finish wide. With less time, the take can end on the close-up.

A small control can get a close-up of up to 1.8×. The camera makes room for the response, the control’s table row, list item or associated label, and nearby blocks of text. For example, clicking a message in a split inbox can leave the view wide so the message itself stays visible.

Nearby clicks share a steady shot when the controls and their results fit together. If the action moves across the screen, the camera can pan to the next control. For example, it can follow a click on Export into the settings dialog. In a tall menu, the camera prioritizes the rows you visit, so the ends of the list may be out of view.

Give the pointer time to travel. A fast jump between distant controls can keep the view wide. With a longer pause, Traceframe can pull back and start a separate close-up, leaving at least 0.6 seconds at full size in between. After a pause, even a dialog’s Close button can get its own close-up. Check what stays in frame as the dialog disappears.

The camera stays wide for hovers alone, clicks too early to ease in, and shots that overlap a drag, scroll or page switch. An animation elsewhere on the page can also keep the view wide. Traceframe estimates which details belong together from the page layout. Use a caption’s [`avoid` locator](flow-api.md#captions) for detail it might miss, and check that delayed messages stay visible. Leave zoom off for an overview or to minimize motion.

For scene cuts, check `zooms` in the [take summary](cli-and-api.md#the-recording-summary). For takes recorded by `scenes`, look for `summary.json` beside the `take.mp4` listed in `chapters[].take`. Place both ends of a cut outside those intervals so the framing matches across the cut.

To zoom, Traceframe crops and scales the captured frames during export. It uses FFmpeg’s `perspective` filter when a crop would shift the view or the faster filters are unavailable. Zooming can [increase export time and file size](performance.md#settings), especially on otherwise static pages. The browser viewport, caption size, audio and timing stay the same.

## Record several scenes

Use `scenes` at the default preset to combine several flows into one MP4 with a chapter per flow. If a step needs debugging, [try that flow alone](#record-one-flow) with `--preset draft`.

Write one flow file per scene. Give each its own setup. For example, a scene that changes a member’s role needs an existing member even if the invitation scene never ran.

Save this template as `.traceframe/review/scenes.json` beside your flow files. Replace `invite.mjs` and `roles.mjs` with your filenames, and set the URLs and build label for your app.

```json
{
  "directory": "takes",
  "output": "review.mp4",
  "defaults": { "appBuild": "team-1" },
  "scenes": [
    {
      "id": "invite",
      "title": "Invite a teammate",
      "record": { "url": "http://localhost:3000/team", "flow": "./invite.mjs" }
    },
    {
      "id": "roles",
      "title": "Change a member’s role",
      "card": {},
      "record": { "url": "http://localhost:3000/team", "flow": "./roles.mjs" }
    }
  ]
}
```

The first chapter opens on the app. `"card": {}` introduces the second with its title on black, long enough to read. Paths inside the manifest are relative to the manifest. For a saved login in the project root’s `.auth/` directory, add `"storageState": "../../.auth/account.json"` to `defaults`.

For a long walkthrough, run the commands below with just the first scene in the manifest. [Review that chapter](#check-the-recording) for pacing, detail, and readability before adding the remaining scenes.

```sh
npx -y -p traceframe -p phonon-tts@0.7.1 traceframe scenes .traceframe/review/scenes.json \
  --progress > .traceframe/review/review.json.tmp && \
  mv .traceframe/review/review.json.tmp .traceframe/review/review.json && \
  npx -y -p traceframe -p phonon-tts@0.7.1 traceframe review .traceframe/review/review.json
```

Open `.traceframe/review/review.mp4`. On a rerun, Traceframe reuses finished takes when the scene ID, flow file, and recording settings match.

Traceframe can’t detect changes to the running app, data, or imported helpers. Before reusing a take, compare the recorded steps and results with the running app. Check the narration, dates, and demo values too. If the take is still accurate after a new commit, keep the same `appBuild` label to reuse it.

If anything is out of date, update the flow and its setup as needed, then record the affected scenes again.

- **One or a few scenes** — Leave `defaults.appBuild` unchanged and add `--retake roles` to the `scenes` command. Repeat `--retake <id>` for each affected scene.
- **Full refresh** — Change `defaults.appBuild`. Every scene that inherits that label gets a new take.

Check the end of the previous scene and the start of the next one. If you change an invitee’s name, the next scene may still open on the old name. Update that scene’s setup and record it again. For a PR walkthrough, never paste corrected values over the recorded UI.

To cut a wait or freeze the final picture, [edit the manifest](cli-and-api.md#cut-waits-and-hold-the-result) and rerun the same command. These edits reuse the footage.

### Show a bug before and after a fix

Before each take, verify the build at the recording URL. Check a version number or a behavior that distinguishes the two builds. If the check changes demo data, restore it before recording. `--app-build` and `appBuild` label the recording but don’t verify what the server is running.

**Record the bug once.** Run the base version with demo data. Write `.traceframe/review/before.mjs` to wait for the visible bug. Substitute your app’s URL in this command.

```sh
npx -y -p traceframe -p phonon-tts@0.7.1 traceframe record \
  --url http://localhost:3000/team --app-build main \
  --flow .traceframe/review/before.mjs \
  --out .traceframe/review/before.mp4 > .traceframe/review/before.json.tmp && \
  mv .traceframe/review/before.json.tmp .traceframe/review/before.json
```

**Prepare the fix.** Keep `before.mp4` and `before.json` together. Start the fixed app with the same initial data. Write `after.mjs` beside `before.mjs` to follow the same actions and wait for the correct result.

**Build the comparison.** In the [manifest above](#record-several-scenes), set `defaults.appBuild` to the fixed build, replace the `scenes` array with the one below, and adjust the URL. Use the same dimensions and FPS as the base take.

```json
[
  { "id": "before", "title": "Before the fix", "card": {}, "take": "./before.json" },
  { "id": "after", "title": "After the fix", "card": {},
    "record": { "url": "http://localhost:3000/team", "flow": "./after.mjs" } }
]
```

Run the [`scenes` and `review` commands](#record-several-scenes) with the fixed app running. `take` reuses the saved “before” recording. `record` captures the “after” scene.

## Check the recording

1. Read every [finding](cli-and-api.md#review-a-video) from `review`, even if it succeeds. In the same report, check the `line` entries in `cues` for the expected narration in each scene. A silent chapter can pass review.
2. Inspect the important clicks, transitions, and results. Is the result visible when the voice describes it? Does the caption leave it readable? Watch with sound when possible. If playback is unavailable, [inspect frames with FFmpeg](#inspect-frames-with-ffmpeg) and tell the viewer which checks you couldn’t perform. Still frames alone can’t establish smooth motion or audio sync.
3. Check [`graphics.advice`](performance.md#the-graphics-report) in the `record` or `scenes` summary. For a movie, look at `chapters[].graphics` to identify the affected scenes.

The examples below use the chaptered video. For the [single flow](#record-one-flow), use `.traceframe/review/send.mp4` and `.traceframe/review/send.json`.

### Inspect frames with FFmpeg

This works with the `npx` workflow. Use `cues[].at` in the review report to find a line, click, caption, or mark in seconds. Choose a time just before or after that event to inspect the full-size frame. For example, to see a result at 12.4 seconds, run the following from the project root.

```sh
video=.traceframe/review/review.mp4
mkdir -p .traceframe/inspection-1
ffmpeg -ss 12.4 -i "$video" -frames:v 1 -update 1 .traceframe/inspection-1/detail.png
```

For an overview, sample every two seconds into sheets of 20 frames. Use a fresh directory for each inspection. The last sheet may have empty cells.

```sh
video=.traceframe/review/review.mp4
mkdir -p .traceframe/inspection-1
ffmpeg -i "$video" \
  -vf "select='isnan(prev_selected_t)+gte(t-prev_selected_t,2)',scale=640:-1,drawtext=text='%{pts\:hms}':x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.6,tile=4x5:padding=4" \
  -fps_mode vfr .traceframe/inspection-1/sheet-%03d.png
```

FFmpeg 5.0 needs `-vsync vfr` in place of `-fps_mode vfr`. For timestamps, use a build with `drawtext` and a font. If necessary, install `brew install ffmpeg-full` and use `"$(brew --prefix ffmpeg-full)/bin/ffmpeg"` on macOS. To specify a font, insert `fontfile=/path/to/font.ttf:` before `text=`.

If you only have the MP4, `ffmpeg -v error -xerror -i .traceframe/review/review.mp4 -f null -` checks decoding.

### Review a narration cue or transition

Optionally, use the [cue review script](../examples/review-cue.mjs) to replay an event with sound. The commands below use the [example installation](#run-the-example). For a checkout or global install, adjust `TRACEFRAME_EXAMPLES` as described there. For an `npx`-only setup, the FFmpeg commands above require no extra install.

List the available cues first, then pick a type and number from that list.

```sh
TRACEFRAME_EXAMPLES="$PWD/.traceframe/tools/node_modules/traceframe/examples"
summary=.traceframe/review/review.json
node "$TRACEFRAME_EXAMPLES/review-cue.mjs" "$summary"
node "$TRACEFRAME_EXAMPLES/review-cue.mjs" "$summary" line 1
```

Each selection prints a new directory containing `before.png`, `after.png`, and `replay.mp4`. The frames bracket the cue’s start. The clip includes up to a second on either side of the cue. Word-timed clicks use their line number. Silent captions and marks each have their own numbering.

For the bundled demo, use `summary=.traceframe/walkthrough.json`. Check the pulse on **Send** with `click 2`, the reply appearing with `mark 1`, and the description of the reply with `line 3`.

## Common recording tasks

[Logins](#save-and-switch-login-state) · [Typing and uploads](#type-and-upload-files) · [Clipped targets](#reveal-a-clipped-target) · [Popups](#recording-a-popup) · [Word cues](#point-to-items-by-name) · [Captions](#add-captions-and-reading-time) · [Startup settings](#set-the-theme-headers-or-locale-before-startup) · [Video playback](performance.md#check-video-playback) · [Page audio](cli-and-api.md#add-audio)

### Save and switch login state

Treat saved state like a password. Keep it in an ignored directory and use an account suitable for a demo. To sign in interactively, use full Chromium on a machine with a display.

```sh
mkdir -p .auth
npx playwright@1.64.1 install chromium
npx playwright@1.64.1 codegen --save-storage=.auth/account.json http://localhost:3000
```

Sign in, wait for the account page, then close the browser to save the session. Use the same origin, including the port, with `record --storage-state .auth/account.json` or [set `storageState` in the manifest](#record-several-scenes).

If an existing Playwright script signs in, save the state there. Include IndexedDB if the app stores login data there. The codegen command above saves cookies and local storage only.

```js
await page.getByRole('heading', { name: 'Example workspace' }).waitFor()
await page.context().storageState({ path: '.auth/account.json', indexedDB: true })
```

For a second account, save another file from a fresh login. Prefer a separate scene per account. To switch mid-take, leave the app to release IndexedDB connections, replace the context’s cookies and origin storage, and return on the same page.

```js
await page.goto('about:blank')
await page.context().setStorageState('.auth/second-account.json')
await page.goto('http://localhost:3000')
await page.getByRole('heading', { name: 'Second account' }).waitFor()
await page.evaluate(() => document.fonts.ready)
```

Playwright storage state excludes `sessionStorage`. Restore or clear it separately if your app needs it.

### Type and upload files

Use `click()` to show the pointer focusing a field, then `type()` to enter text one character at a time. Add `--click-sound` to hear the click and the typing. For an instant, silent fill, use Playwright’s `message.fill(text)`.

```js
const message = page.getByRole('textbox', { name: 'Message' })
await click(message)
await type(message, 'When does the workshop start?', { delay: 45 })
```

For an upload, hover over the visible label, then set the file on the input. This example uses the demo page and an in-memory file. Only the page’s feedback appears in the recording.

```js
await hover(page.getByText('Choose a sample file', { exact: true }))
await page.getByLabel('Choose a sample file').setInputFiles({
  name: 'example.txt', mimeType: 'text/plain', buffer: Buffer.from('Demo file'),
})
await page.getByText('Selected: example.txt').waitFor()
```

File paths passed to `setInputFiles()` resolve from the directory where you run Traceframe.

### Reveal a clipped target

Try `await scroll(target)` before clicking inside a panel or under a sticky header. For a tall result, scroll its heading into view with `await scroll(heading, { block: 'start', duration: 1.2 })`. If rows are still loading, choose a stable heading or wait for the layout to settle.

If moving the page closes a list, wait for it to open, then scroll just the list with `await list.evaluate(el => el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }))`. For a toast or closing dialog, wait for it to disappear before clicking. See [scrolling](flow-api.md#scrolling) for alignment and timing.

### Recording a popup

Start listening for the popup before clicking, then switch to the new page in the same context. Both pages need the same capture dimensions. Finish pointer actions before switching.

```js
export default async function ({ page, click, switchPage, wait }) {
  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    click(page.getByRole('button', { name: 'Open preview' })),
  ])
  const preview = await switchPage(popup)
  await click(preview.getByRole('button', { name: 'Save' }))
  await switchPage(page)
  await page.getByText('Saved', { exact: true }).waitFor()
  await wait(2)
}
```

The pointer and clock carry over. The last picture stays on screen until the new page sends a frame. Switch back explicitly even if the popup closes.

If the popup opens at a different size, call `await popup.setViewportSize(page.viewportSize())` before switching. Traceframe gives Chromium up to two seconds to replace a stale frame from before the resize. Keep the viewport fixed once recording starts on that tab.

To open a tab yourself, use `await page.context().newPage()`, load the page, then switch to it. With `recordPage()`, create your original page through `browser.newContext()` and `context.newPage()` so the context can own multiple tabs.

### Point to items by name

When the narrator lists several columns or controls, pair each name with its locator using [word cues](flow-api.md#word-cues). A single `hover()` leaves the pointer on one item for the whole line. Use `run` on a cue to reveal or animate something on that word. Watch the result at normal speed. If the pointer rushes through the list, give the names more space in the narration.

### Add captions and reading time

For narration, [`say()`](flow-api.md#voice-over) captions each line while it plays. In a silent flow, use `caption()` without installing the voice runtime. Budget about 12 characters per second and at least 2.5 seconds to read. The default is only 2 seconds, so set `duration` for longer text.

```js
const reply = page.getByRole('list', { name: 'Replies' }).getByRole('listitem').first()
await reply.waitFor()
await caption('The reply appears below the form.', { duration: 3, avoid: reply })
```

To show text during an action, await both with `Promise.all()`. Leave the result visible for 2.5–4 seconds. Split long captions into shorter ones. Each helper wait is limited to 30 seconds. For a slow request, use a Playwright wait such as `await reply.waitFor({ timeout: 60_000 })` and raise the overall [flow timeout](flow-api.md#timing-and-limits) if needed.

### Set the theme, headers, or locale before startup

For a CSS theme that responds to changes, call `page.emulateMedia()` in `ready`. If the app reads settings at startup, pass `--url about:blank` and navigate in `ready` after applying the settings you need.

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

The two Chromium overrides cover `Intl`, `navigator.language`, and `Accept-Language`. The empty `userAgent` keeps Chromium’s own user agent and client hints. Traceframe waits for fonts on the initial URL. Wait for them yourself after navigating elsewhere.

## Diagnose a failed take

Read the CLI error first. It includes the flow location, recording time, and recent page errors [when available](cli-and-api.md#errors-and-cancellation). If you need a screenshot or raw capture, reset the demo data before retrying.

- **`scenes`** — Set `"runDirectory": true` inside the failing scene’s `record` object and rerun the manifest. The take keeps its files in `raw/`.
- **`record`** — Add `--run-dir .traceframe/runs/demo-1` and use a fresh directory for each attempt.

```text
traceframe: [FLOW_FAILED] Expected the Saved status.
  Flow: /project/review.mjs:18:9
  Recording time: 12.35 s
  Page at 11.80 s, console error: Failed to load resource: net::ERR_CONNECTION_REFUSED (http://localhost:3000/api/invoices)
  Capture: /project/.traceframe/runs/demo-1/capture.mkv
  Screenshot: /project/.traceframe/runs/demo-1/failure.png
  Details: /project/.traceframe/runs/demo-1/failure.json
```

Here the page couldn’t reach the API. Open the screenshot and inspect the raw capture near the reported time. The raw video lacks Traceframe’s overlays and may run past the failure. A closed page can prevent a screenshot.

## Edit and share a copy

For a chaptered walkthrough, [cut waits in the manifest](cli-and-api.md#cut-waits-and-hold-the-result) and rerun `scenes`. Traceframe updates the chapter times, audio, and cues together. For previews, work on a copy of the finished MP4 so the pointer stays aligned with the page.

### Speed up a wait

This **silent preview** plays seconds 2–9 at 4×. It drops the original chapter markers with `-map_chapters -1` because they would point to the wrong times after the edit. Keep the original summary with the original MP4.

To find the interval, call `mark('export started')` and `mark('export finished')` around the wait and look up those timestamps in `marks`. Adjust the trim times below and match `fps` to the source (60 for standard, 30 for draft).

```sh
video=.traceframe/review/review.mp4
ffmpeg -i "$video" -filter_complex \
  "[0:v]trim=0:2,setpts=PTS-STARTPTS[a];[0:v]trim=2:9,setpts=(PTS-STARTPTS)/4[b];[0:v]trim=9,setpts=PTS-STARTPTS[c];[a][b][c]concat=n=3,fps=60[v]" \
  -map "[v]" -map_chapters -1 -c:v libx264 -crf 18 -movflags +faststart .traceframe/faster.mp4
```

### Make a smaller MP4 or animated preview

```sh
video=.traceframe/review/review.mp4
ffmpeg -i "$video" -c:v libx264 -crf 28 -c:a copy -movflags +faststart .traceframe/smaller.mp4
ffmpeg -i "$video" -vf "fps=12,scale=1280:-1" -c:v libwebp_anim -quality 75 -loop 0 .traceframe/preview.webp
```

In tests, the smaller MP4 took about half to a third of the space, with slightly softer text during scrolling. For half-size playback, replace `-crf 28` with `-vf "scale=trunc(iw/4)*2:-2" -crf 23`. That brought the test files down to about one fifth to one seventh of the originals. WebP requires an FFmpeg build with `libwebp_anim`.

Traceframe doesn’t upload recordings. For an approved GitHub upload, check that your [GitHub CLI supports attachments](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli) with `gh pr comment --help`. With push access you can attach an MP4 for inline playback. For a video hosted elsewhere, use a link with a WebP preview. Mention any edits to the pace.
