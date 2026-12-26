# Flow API

[Exports](#exports) · [Helpers](#helpers) · [Timing](#timing-and-limits) · [Captions](#captions) · [Voice-over](#voice-over)

Traceframe runs a JavaScript module for each recorded flow. See the [recording guide](recording-flows.md#write-a-flow) for a complete example. Traceframe times are in seconds. Playwright timeouts and typing delays use milliseconds.

## Exports

| Export | When Traceframe uses it |
| --- | --- |
| `export default async function (helpers) { … }` | Required. Runs during capture. |
| `export async function ready({ page, signal }) { … }` | Runs after the initial navigation, before capture. Set up the page and wait for it to be ready here. |
| `export const initialPointer = { x, y }` | Starting cursor position in viewport CSS pixels. Defaults to a point near the lower left. |
| `export const voice = true` | Enables `say()` with captions. Use `{ captions: false }` for voice alone. Voice is off by default. |

`--ready-timeout` sets Playwright’s default timeout for individual operations during navigation and `ready` (30 seconds by default). The hook itself has no overall deadline. For a page you already opened, pass a function to [`recordPage()`](cli-and-api.md#record-a-page-you-already-opened) and do the setup yourself.

## Helpers

The default function receives a Playwright `page`, an `AbortSignal` named `signal`, and these helpers. Await every helper except `mark()`. Missing an `await` between steps can make them overlap.

When the flow returns, Traceframe waits for any helpers still running, within the flow timeout. This keeps a forgotten final click or spoken line in the video. It also means that a helper that loses a `Promise.race()` can extend the recording. Use Playwright’s own timeout options when waiting for a page event.

| Helper | Effect |
| --- | --- |
| `move({ x, y }, { duration })` | Move to a point inside the viewport. |
| `hover(locator, { duration })` | Move to an element. |
| `click(locator, options)` | Move, pause, and [click](#pointer), including right-clicks and double-clicks. |
| `press(shortcut)` | Send a [keyboard shortcut](#keyboard-shortcuts) and show its keys. |
| `type(locator, text, { delay })` | [Type into a field](#typing) with optional key sounds. |
| `drag(source, destination, { duration, dwell })` | [Drag an element](#dragging) to another element or a viewport point. |
| `scroll(locator, { block, duration })` | Bring an element into view without moving the pointer. |
| `switchPage(page)` | Continue in another tab or [popup](recording-flows.md#recording-a-popup) in the same context. Returns the active page. |
| `wait(seconds)` | Hold the current view while the page keeps running. |
| `mark(name)` | Save a named timestamp for editing or review. |
| `caption(text, { duration, position, avoid })` | Burn [text](#captions) into the video without speaking. |
| `say(text, options)` | Speak a [line](#voice-over), optionally during an action. |

Options objects are optional. Use locators from the active page after `switchPage()`. `locator.describe('Send message')` gives a target a readable name in errors.

### Pointer

Use Traceframe’s pointer helpers for visible movement and click pulses. Direct Playwright calls such as `locator.click()`, `page.mouse.move()`, and `locator.dragTo()` bypass the pointer overlay, [click sounds](recording-flows.md#cursor-and-click-effects) and [automatic zoom](recording-flows.md#automatic-zoom). The resulting page changes appear in the video.

- Moving takes 0.5 seconds by default. Set `duration` to change it. On wide elements such as headings, cells and buttons, `hover`, `click` and word cues aim at the first visible label when the center would land in empty space. For rows with nested controls, target the specific button or link. The helpers skip the move when the pointer is already on the label or, for other targets, inside the target’s box.
- `click` waits for the target to be enabled and pauses on it for `dwell` (default 0.25 seconds). If it moves during approach or dwell, Traceframe aims once more. It never retries a press after mouse-down.
- If navigation invalidates a target during a click approach, hover or scroll, Traceframe looks it up again. Use a locator that uniquely identifies the intended control on the destination page.
- Await each pointer helper. If another Traceframe helper moves the pointer or switches pages before a press, the click stops. Direct Playwright mouse movements bypass this check.
- A covered click fails with `FLOW_TARGET_OBSCURED`. `hover` doesn’t check for covers. Wait for a dialog to close or [scroll the target clear](recording-flows.md#reveal-a-clipped-target).

Use the same helper for special clicks. A short label identifies the gesture, just like a [keyboard shortcut](#keyboard-shortcuts).

```js
await click(lastRow, { modifiers: ['Shift'] })
await click(selection, { button: 'right' })
await press('Escape')
await click(documentTitle, { clickCount: 2 })
await click(pinButton, { zoom: false })
```

Right-click works for a page’s own context menu. Chromium’s native menus are outside the recording. A double-click sends two left presses with separate pulses and optional sounds. Traceframe stops before the second press if the first disables or replaces the control. Pass `zoom: false` to keep a click wide even with [automatic zoom](recording-flows.md#automatic-zoom) enabled.

### Keyboard shortcuts

`await press('ControlOrMeta+k')` opens a command palette in apps that bind it. The helper sends the shortcut to the active page and returns as soon as the keys are released. Leave a short pause if viewers need time to read the result.

The keys appear for up to 1.4 seconds or until the next command. Repeating the same command keeps its label visible. Traceframe looks for a spot away from the pointer and the response. If every position would cover a caption or its subject, it skips the label.

Use `Control`, `Meta`, `Shift`, `Alt` or `ControlOrMeta` (Command on macOS, Control elsewhere) in shortcuts and click modifiers. Combine them with a letter, digit, punctuation mark or command key, as in `Control+Shift+P` or `Control++`. Shift determines the case of a letter. Command keys also work alone, including `Enter`, `Escape`, `Tab`, `Space`, `Backspace`, `Delete`, the arrow keys, `Home`, `End`, `PageUp`, `PageDown` and `F1` through `F12`.

With [`--click-sound`](recording-flows.md#cursor-and-click-effects), each `press()` plays one soft keystroke, even for a combination like `Control+Shift+P`.

### Typing

`await type(search, 'monthly growth')` waits for a visible, editable field, focuses it and types at the caret. It waits 80 ms between characters by default. Set `delay` in milliseconds, up to 30,000. If the field loses focus before the next character, `type()` fails with `FLOW_TARGET_MOVED`.

With `--click-sound`, typing plays lighter taps, at most once every 40 ms. Taps follow scripted keystrokes, so a key can still sound if the app filters it out. Traceframe skips the tap if the field loses focus or the page navigates away. It keeps only tap times for audio and adds no key labels or typed text to the summary. Text visible on the page still appears in the video.

Target the editable field itself. Traceframe checks the target for `type="password"` and the `current-password` and `new-password` autocomplete tokens. These fields, `delay: 0` and direct Playwright calls stay silent. For custom controls that mask text or hide the real field inside a component, use Playwright’s `fill()` or `pressSequentially()`. The latter also works for terminals with a hidden input.

See [Type and upload files](recording-flows.md#type-and-upload-files) for examples of focusing a field with `click()`, typing and uploading a file.

### Dragging

Give `drag()` a source locator and either a destination locator or a point in viewport CSS pixels. To move a task to Done and check that the app accepted the drop, use the following pattern.

```js
export default async function ({ page, drag }) {
  const task = page.getByTestId('task-42')
  const done = page.getByTestId('done')
  await drag(task, done, { duration: 1.2 })
  await done.getByTestId('task-42').waitFor()
}
```

For a precise drop, use `await drag(task, { x: 650, y: 200 })`. Traceframe moves to the source, waits for `dwell` (default 0.25 seconds), presses, moves to the destination over `duration` (default 0.8 seconds), then releases. The camera stays wide. With [click sounds](recording-flows.md#cursor-and-click-effects) enabled, you hear the grab and the drop. A drag draws no click pulse. Traceframe suppresses the browser’s mouse click on release, even when a card captures a drag by its handle.

Keep both ends in view. Traceframe aims at the destination’s center before pressing and uses that point throughout the drag. For a tall column whose center is off screen, pass a visible point instead. It won’t scroll while holding the button. In native HTML drag and drop, the item may stay in place until you drop it.

If a native drag is interrupted, Traceframe presses Escape before releasing the button to cancel the drop. Custom drag handlers can still apply changes on release.

### Scrolling

`click` and `hover` scroll only when the aim point starts outside the viewport. They wait for scrolling to stop before moving the cursor. `scroll(target)` centers the target vertically even if it’s already visible.

```js
await scroll(heading, { block: 'start', duration: 1.2 })
```

- `block` accepts `'start'`, `'center'` (default), or `'end'`. Page and panel boundaries can limit alignment. For a sticky header, consider `scroll-margin-top` on the heading. Scrolling cannot reveal content hidden by `overflow: clip`.
- Omit `duration` for Chromium’s smooth scrolling, set it to zero for an instant jump, or supply seconds to pace the movement. Timed scrolls on one page run in call order, even inside `Promise.all()`.
- Timed scrolling includes nested panels and same-origin frame ancestors. Chromium controls movement outside cross-origin frames. Traceframe waits for layout to settle and may adjust alignment immediately. Repeated movement or replacement can fail with `FLOW_TARGET_MOVED`.

### Choppy scrolls

When an explicit `scroll()` stalls or receives too few frames, Traceframe warns on stderr and adds `{ start, end, motionFps, longestFreezeMs }` to `choppyScrolls`. Play the flagged interval and check the [detection thresholds and capture statistics](performance.md#choppy-scrolls).

## Timing and limits

| Limit | Value |
| --- | --- |
| Default function, including speech and waits | 120 seconds. Raise with `--flow-timeout 300` or `flowTimeout: 300`. Playwright’s own timeouts still apply. |
| Pointer events per flow | 100 moves and 100 clicks. A double-click counts twice. A drag uses one move plus the approach if needed. Clicks and hover cues also count when they move the pointer. |
| Individual `duration`, `dwell`, or `wait` | Up to 30 seconds. Zero is valid for dwell, wait, and scroll duration. |

Call `mark('reply visible')` when the result appears. The summary records `{ name, at }` in call order, with `at` in seconds from the first frame. Names must be nonempty. Repeated names are allowed, but a [cut](cli-and-api.md#cut-waits-and-hold-the-result) needs a unique name. Marks stop when the flow returns, throws, settles asynchronously, or is cancelled. To create MP4 chapters, use [scenes](cli-and-api.md#scenes).

## Captions

`await caption('Your invitation is on its way.', { duration: 3 })` displays silent text for three seconds. The default is two seconds. No speech engine is required. The summary lists each silent caption as `{ text, start, end }` in `captions`. For spoken lines, `say()` displays the caption for the duration of the speech.

| Choose placement | Silent `caption()` | Spoken `say()` |
| --- | --- | --- |
| Prefer to keep a visible result clear | `{ avoid: result }` | `{ avoid: result }` |
| Force the top or bottom edge | `{ position: 'top' }` or `'bottom'` | `{ caption: 'top' }` or `'bottom'` |

A fixed position wins. Otherwise Traceframe prefers the bottom unless the top covers less of the following, in order of priority.

1. The `avoid` locator’s bounds at the start of the caption. Traceframe waits for the element to appear in the DOM and measures its layout box. If the line’s own click produces it, wait for the visible result and use `avoid` on the next line.
2. Changes during the caption, such as a menu appearing or disappearing.
3. Changes in the preceding three seconds, such as a toast.
4. The pointer’s target or the moving pointer.

With [automatic zoom](recording-flows.md#automatic-zoom) and automatic caption placement, the camera also tries to keep the `avoid` locator in frame. For example, when a button updates a total in a different part of the page, pass the total to keep both visible.

Small changes such as a blinking caret and similar changes at both edges rarely affect placement. Long text shrinks to fit. Split the caption if it still exceeds the viewport (`INVALID_FLOW`).

## Voice-over

Enable `voice` and await each `say()`. A line starts when called unless a timed click or word cue needs more preparation time. Speech plays one line at a time. The call waits for the line, a 0.3-second pause, and any accompanying action.

```js
await say('Here is our question.', () => hover(message))
await say('Choose Send to ask the question.', {
  click: send, on: 'Send', during: () => reply.waitFor(),
})
await say('The reply appears below the form.', { avoid: reply })
await wait(1.5)
```

With `click` and `on`, **`during` starts before the click**. Here, `reply.waitFor()` starts waiting before Traceframe presses **Send**. If you need to type into the clicked field, wait for it to gain focus inside `during` or type after `await say(...)` returns.

| Option | Behavior |
| --- | --- |
| `during` | Run a function alongside speech. Pass it directly as the second argument or use `{ during }`. If the action fails, `say` rejects immediately and omits unfinished speech. A nested `say` queues behind the current speech. |
| `click`, `on` | Click a locator on the first case-insensitive match of a spoken word or phrase. Supply both options. The first press lands on the word. The [click options](#pointer) also work here. |
| `focus` | [Frame the subject](#narration-focus) for the spoken line. Pass a visible locator or a nonempty array of locators. |
| `cues` | [Time actions to several words](#word-cues) in one line. Use this separately from `during` and `click`. |
| `captionText` | Display different text, e.g. speak `'sixty-three cents'` and show `'$0.63'`. For a name, use phonetic spelling in the spoken line and the correct spelling here. Clicks and cues match the spoken text. |
| `avoid`, `caption` | Choose [caption placement](#captions) for this line. |

[Phonon](https://huggingface.co/gradium/phonon-31m-en) reads English, including numbers and common abbreviations. It supplies no word timings. Traceframe estimates word starts from the text and audio. In a test of 24 lines, the median error was 0.05 seconds and the largest was 0.21 seconds.

### Narration focus

When the narrator explains a result, name what the viewer should see. The camera chooses the crop and timing. No click, pointer movement, or `--auto-zoom` flag is required.

```js
await say('Savings reached forty-eight hundred dollars.', { focus: savingsAmount })
await say('Compare revenue, expenses, and profit.', {
  focus: [revenue, expenses, profit],
})
```

Traceframe measures the subjects just before the line begins. Wait for them to appear and finish scrolling first. Nearby lines can share one steady view. A scroll between lines separates the shots. If a comparison is too wide, a caption would cover it, or there’s too little time for a smooth zoom, the camera stays wide. A drag, scroll, page switch or `zoom: false` click during the explanation also keeps it wide.

Leave a short pause before the next action if it needs its own close-up. If a click or shortcut opens a panel during the line, Traceframe also tries to keep the panel in view.

Focus works with voice captions off. With captions on, it also guides automatic caption placement unless you specify `avoid` or `caption`.

Use `focus` for framing and [word cues](#word-cues) to point at each item in turn. They work together.

### Word cues

Give `say()` a non-empty list of cues. Each cue pairs `on` with a Playwright locator in `hover`, a callback in `run`, or both. To point without clicking, name each target in the order the narrator mentions it.

```js
const column = name => page.getByRole('columnheader', { name, exact: true })
await say('Read across the three columns: packed, shipped, and delivered.', {
  cues: [
    { on: 'packed', hover: column('Packed') },
    { on: 'shipped', hover: column('Shipped') },
    { on: 'delivered', hover: column('Delivered') },
  ],
})
```

Traceframe starts moving **before** the word and shortens the trip between closely spaced names. Scroll the targets into view and finish any `switchPage()` before the line starts. A target that appears late can delay arrival. Let layout animations finish first. If a target moves out from under the pointer during arrival, `say()` fails with `FLOW_TARGET_MOVED`. Avoid moving the pointer yourself in a cue callback.

Use `run` to start a page animation as the narrator says a word, without a click. Here the page’s CSS animates each step when it gains the `active` class.

```js
const reveal = id => page.locator(id).evaluate(el => el.classList.add('active'))
await say('We packed the order on Monday and shipped it on Tuesday.', {
  cues: [
    { on: 'Monday', run: () => reveal('#packed') },
    { on: 'Tuesday', run: () => reveal('#shipped') },
  ],
})
```

List cues in spoken order. Each `on` matches the next occurrence of a word or phrase, ignoring case and surrounding punctuation. The search resumes after the whole matched phrase. A missing or out-of-order match fails before any action starts.

For column A, say “This table has columns A, B and C.” In “Here’s a table,” the article “a” would match first. For a symbol on its own, use the same symbol in `on` and the spoken line. Both timed clicks and cues distinguish a hyphen (`-`) from an em dash (`—`).

An early cue can add a pause while Traceframe prepares the audio and moves the pointer. A few introductory words before the first cue can shorten that pause.

Callbacks can overlap. Each starts at its own estimated word time and `say()` waits for their returned promises. When a cue has both `hover` and `run`, the callback waits for that hover to finish so it can safely change the target. If a cue fails, `say()` rejects and cancels pending cues. Callbacks already running can still finish.

### Voice setup

[Install the voice runtime](../README.md#install) alongside Traceframe. The first narrated take caches the 65 MB model in `$XDG_CACHE_HOME/traceframe` or `~/.cache/traceframe`. Run `traceframe prepare-voice` to populate the cache before working offline. The voice uses the configured Chromium executable (`--browser` for `record`, `browser` in a manifest), then `CHROME_PATH` or Playwright’s Chromium.

If the runtime is missing or has the wrong version, `VOICE_RUNTIME_MISSING` includes the install command. A failed model download or synthesis raises `VOICE_FAILED`. A voice-enabled flow that speaks no lines warns on stderr. The runtime is available under MIT or Apache-2.0 and the model under Apache-2.0.

### Spoken lines in the summary

With voice enabled, check `lineCount` and `lines`. An exported spoken line adds audio to the file (`audio: true`).

| Line field | Meaning |
| --- | --- |
| `text`, `captionText` | Spoken text and any caption override. |
| `start`, `end` | Seconds from the first frame, excluding the pause after speech. |
| `click: { word, at }` | For word-timed clicks, the word and timestamp of the cursor pulse at the press. |
| `overrun` | Seconds the `during` action or last finishing cue ran past the end of speech, or zero. A positive value triggers a warning. |
| `pageUnchanged` | `true` if an action produced no detected picture change from its first press through one second after both speech and action finished. Without a press, the check starts at the first cue or the start of the `during` action. |

A pointer or scroll helper without a click or drag skips this last check, even if the action also pressed keys. A blinking caret, an animation, or the next action can hide a missed step. Wait for results **before** describing them. A `during` callback that only checks an existing result can trigger a warning.

Warnings number lines within the take. [Review](cli-and-api.md#review-a-video) and [cue replay](recording-flows.md#review-a-narration-cue-or-transition) number them across the finished movie.

### Voice with other audio

With [external audio](cli-and-api.md#add-audio), Traceframe lowers the other track to 18 dB below the voice during speech and across gaps under one second. It leaves quieter audio alone and never raises its level.
