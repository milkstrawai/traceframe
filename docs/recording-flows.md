# Record a walkthrough

[Example](#run-the-example) · [Write a flow](#write-a-flow) · [One flow](#record-one-flow) · [Several scenes](#record-several-scenes) · [Review](#check-the-recording) · [Common tasks](#common-recording-tasks) · [Troubleshoot](#diagnose-a-failed-take) · [Sharing](#edit-and-share-a-copy)

For one task, [write a flow](#write-a-flow), [record it](#record-one-flow), then [check the result](#check-the-recording). For chapters or a before-and-after comparison, [use scenes](#record-several-scenes) so you can retake just the part that changed.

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

Open `.traceframe/walkthrough.mp4`. The JSON file records the timing of each line and word-timed click. Writing to a temporary file first keeps the last good summary if a retake fails.

- **From a Traceframe checkout** — After `npm ci`, skip the install, set `TRACEFRAME_EXAMPLES="$PWD/examples"`, and use `node src/cli.mjs` for both commands.
- **Without narration** — Try [recipes-flow.mjs](../examples/recipes-flow.mjs) with the same page. It types, selects a file, and scrolls.

## Write a flow

Choose a starting state, one task, and a visible result. Inspect the running app at the [recording viewport](cli-and-api.md#presets), 1280×800 CSS pixels by default. Use Playwright locators based on roles, labels, or test IDs. Use demo data and reset any state the flow changes before a retake.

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

- **Keep the result clear.** Use `avoid` to keep captions off the reply. Both `avoid` and [`focus`](flow-api.md#narration-focus) measure the element before the line starts. If a click reveals it, wait for it and use the option on the next line.
- **Check the pointer.** If a status replaces the button under the arrow, use [`move()`](flow-api.md#pointer) to park it in nearby empty space while describing the result. The arrow extends down and right from its tip.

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

The default output is 2560×1600 at 60 FPS. Rehearse with `--preset draft` for 1280×800 at 30 FPS and use separate draft filenames. Record separate clips one at a time with a unique name for each MP4 and summary. If your script already owns a page, use [`recordPage()`](cli-and-api.md#record-a-page-you-already-opened).

### Loading flashes

When the current tab navigates, reloads or changes routes in a single-page app, Chromium can briefly show a blank white or black screen. Traceframe holds the last visible picture through that gap in the MP4. The next page appears at its original time. The cursor, captions and audio continue normally.

The gap must last at most one second, with a distinct picture on each side. It can overlap navigation or start within a second afterwards. Text, spinners and loading skeletons stay visible. The first load of a new tab is outside this check.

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

Nearby clicks share a steady shot when the controls and their results fit together. If the action moves across the screen, the camera can pan to the next control. In a tall menu it prioritizes the rows you visit, so the ends of the list may be out of view.

Give the pointer time to travel. A fast jump between distant controls can keep the view wide. With a longer pause, Traceframe can leave at least 0.6 seconds at full size between close-ups. Check what stays in frame as a dialog closes.

The camera stays wide for hovers alone, clicks too early to ease in, and shots that overlap a drag, scroll or page switch. An animation elsewhere on the page can also keep the view wide. Use a caption’s [`avoid` locator](flow-api.md#captions) for detail the camera might miss, and check that delayed messages stay visible. Leave zoom off for an overview or to minimize motion.

If you [cut a scene](cli-and-api.md#cut-waits-and-hold-the-result), place both ends of the cut outside the `zooms` intervals in the [take summary](cli-and-api.md#the-recording-summary) so the framing matches. For takes recorded by `scenes`, look for `summary.json` beside the `take.mp4` listed in `chapters[].take`.

To zoom, Traceframe crops and scales the captured frames during export. It uses FFmpeg’s `perspective` filter when a crop would shift the view or the faster filters are unavailable. Zooming can [increase export time and file size](performance.md#settings), especially on otherwise static pages. The browser viewport, caption size, audio and timing stay the same.

## Record several scenes

Use `scenes` to combine several flows into one MP4 with a chapter per flow. Write one flow file per scene and give each its own setup. For example, a scene that changes a member’s role needs an existing member even if the invitation scene never ran.

Save this template as `.traceframe/review/scenes.json` beside your flow files, with your own filenames, URLs, and build label.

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

For a long walkthrough, run the commands below with just the first scene and [review that chapter](#check-the-recording) before adding the rest.

```sh
npx -y -p traceframe -p phonon-tts@0.7.1 traceframe scenes .traceframe/review/scenes.json \
  --progress > .traceframe/review/review.json.tmp && \
  mv .traceframe/review/review.json.tmp .traceframe/review/review.json && \
  npx -y -p traceframe -p phonon-tts@0.7.1 traceframe review .traceframe/review/review.json
```

Open `.traceframe/review/review.mp4`. On a rerun, Traceframe reuses finished takes when the scene ID, flow file, and recording settings match. If the takes are still accurate after a new commit, keep the same `appBuild` label.

**Traceframe can’t detect changes to the running app, data, or imported helpers.** After such a change, compare every scene with the app, including the narration, dates, and demo values. A scene can show the change even if its flow file never mentions it. Update the flows, then record the affected scenes again.

- **One or a few scenes** — Leave `defaults.appBuild` unchanged and add `--retake roles` to the `scenes` command. Repeat `--retake <id>` for each affected scene.
- **Full refresh** — Change `defaults.appBuild`. Every scene that inherits that label gets a new take.

Check the end of the previous scene and the start of the next one. If you change an invitee’s name, the next scene may still open on the old name. For a PR walkthrough, never paste corrected values over the recorded UI.

To cut a wait or freeze the final picture, [edit the manifest](cli-and-api.md#cut-waits-and-hold-the-result) and rerun the same command. These edits reuse the footage.

### Show a bug before and after a fix

Use the same demo data, actions, dimensions, and FPS for both takes. `--app-build` only labels a recording. Verify the build before each take and reset any data changed by the check.

1. Run the base version. Write `.traceframe/review/before.mjs` to show the bug. Use the [`record` command](#record-one-flow) with `--app-build main` and replace `send` with `before` in all paths. Keep `before.mp4` and `before.json` together.
2. Start the fixed app. Write `after.mjs` beside `before.mjs` to show the corrected result. In the [manifest above](#record-several-scenes), set `defaults.appBuild` to the fixed build and replace the `scenes` array.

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

Use `cues[].at` in the review report to find a line, click, caption, or mark in seconds. To see the full-size frame at 12.4 seconds, run the following from the project root.

```sh
video=.traceframe/review/review.mp4
mkdir -p .traceframe/inspection-1
ffmpeg -ss 12.4 -i "$video" -frames:v 1 -update 1 .traceframe/inspection-1/detail.png
```

For an overview, sample every two seconds into sheets of 20 frames. Use a fresh directory for each inspection.

```sh
video=.traceframe/review/review.mp4
mkdir -p .traceframe/inspection-1
ffmpeg -i "$video" \
  -vf "select='isnan(prev_selected_t)+gte(t-prev_selected_t,2)',scale=640:-1,drawtext=text='%{pts\:hms}':x=8:y=8:fontsize=20:fontcolor=white:box=1:boxcolor=black@0.6,tile=4x5:padding=4" \
  -fps_mode vfr .traceframe/inspection-1/sheet-%03d.png
```

FFmpeg 5.0 needs `-vsync vfr` in place of `-fps_mode vfr`. If your build lacks `drawtext` or a font, remove the `drawtext` filter or insert `fontfile=/path/to/font.ttf:` before `text=`.

### Review a narration cue or transition

To replay an event with sound, use the [cue review script](../examples/review-cue.mjs) from the [example installation](#run-the-example). List the cues, then pick a type and number.

```sh
TRACEFRAME_EXAMPLES="$PWD/.traceframe/tools/node_modules/traceframe/examples"
summary=.traceframe/review/review.json
node "$TRACEFRAME_EXAMPLES/review-cue.mjs" "$summary"
node "$TRACEFRAME_EXAMPLES/review-cue.mjs" "$summary" line 1
```

Each selection prints a new directory with `before.png`, `after.png`, and `replay.mp4`. Word-timed clicks use their line number. Silent captions and marks each have their own numbering.

## Common recording tasks

[Logins](#save-and-switch-login-state) · [Typing and uploads](#type-and-upload-files) · [Clipped targets](#reveal-a-clipped-target) · [Popups](#recording-a-popup) · [Word cues](#point-to-items-by-name) · [Captions](#add-captions-and-reading-time) · [Startup settings](#set-the-theme-headers-or-locale-before-startup) · [Video playback](performance.md#check-video-playback) · [Page audio](cli-and-api.md#add-audio)

### Save and switch login state

Treat saved state like a password. Keep it in an ignored directory and use a demo account. To sign in interactively, use full Chromium on a machine with a display.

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

For a second account, save another file from a fresh login and prefer a separate scene. To switch mid-take, leave the app first to release IndexedDB connections.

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

When the narrator lists several columns or controls, pair each name with its locator using [word cues](flow-api.md#word-cues). A single `hover()` leaves the pointer on one item for the whole line. If the pointer rushes through the list, give the names more space in the narration.

### Add captions and reading time

[`say()`](flow-api.md#voice-over) captions each line while it plays. In a silent flow, use `caption()`. Budget about 12 characters per second and at least 2.5 seconds to read. The default is only 2 seconds, so set `duration` for longer text.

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

The two Chromium overrides cover `Intl`, `navigator.language`, and `Accept-Language`. The empty `userAgent` keeps Chromium’s own user agent and client hints. Wait for fonts after navigating away from the initial URL.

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

Here the page couldn’t reach the API. Open the screenshot and inspect the raw capture near the reported time. It has no cursor or captions and may run past the failure.

## Edit and share a copy

To shorten a wait, [cut it in the manifest](cli-and-api.md#cut-waits-and-hold-the-result) and rerun `scenes`. For previews, work on a copy of the finished MP4.

### Make a smaller MP4 or animated preview

```sh
video=.traceframe/review/review.mp4
ffmpeg -i "$video" -c:v libx264 -crf 28 -c:a copy -movflags +faststart .traceframe/smaller.mp4
ffmpeg -i "$video" -vf "fps=12,scale=1280:-1" -c:v libwebp_anim -quality 75 -loop 0 .traceframe/preview.webp
```

In tests, the smaller MP4 took about half to a third of the space, with slightly softer text during scrolling. For half-size playback, replace `-crf 28` with `-vf "scale=trunc(iw/4)*2:-2" -crf 23`. WebP requires an FFmpeg build with `libwebp_anim`.

Traceframe doesn’t upload recordings. For an approved GitHub upload, check that your [GitHub CLI supports attachments](https://docs.github.com/en/github-cli/github-cli/attaching-files-with-github-cli) with `gh pr comment --help`. With push access you can attach an MP4 for inline playback. For a video hosted elsewhere, use a link with a WebP preview. Mention any edits to the pace.
