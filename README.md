<p align="center">
  <img src="docs/traceframe.svg" width="256" height="72" alt="Traceframe by MilkStraw AI">
</p>

<p align="center">
  <strong>Your coding agent records narrated walkthroughs of your web app.</strong><br>
  Show reviewers what changed, demo a new feature, or teach someone how it works.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/traceframe"><img src="https://img.shields.io/npm/v/traceframe?color=b74221" alt="Traceframe on npm"></a>
  <a href="https://nodejs.org/en/download"><img src="https://img.shields.io/badge/Node.js-22%2B-327747" alt="Node.js 22 or later"></a>
  <a href="https://github.com/milkstrawai/traceframe/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-2968a9" alt="MIT license"></a>
</p>

## Try it with your coding agent

Open your app’s repository in your coding agent and paste this prompt.

```text
Use Traceframe (https://github.com/milkstrawai/traceframe) to record one
narrated MP4 with a chapter for each new or changed user flow in this
branch or PR.
```

## 55-second demo

https://github.com/user-attachments/assets/b7e16ba2-a824-4239-9898-d0e5931db132

[See how it was recorded](https://github.com/milkstrawai/traceframe/tree/main/examples/sample-video)

## More prompts

<details>
<summary><strong>Explain a feature</strong></summary>

```text
Use Traceframe (https://github.com/milkstrawai/traceframe) to record a
narrated walkthrough for a new teammate. Pick a common task in this app
and show how to complete it, from the first click to the final result.
Check the video and give me its local path.
```

</details>

<details>
<summary><strong>Demo a change for the release notes</strong></summary>

```text
Use Traceframe (https://github.com/milkstrawai/traceframe) to record a
short narrated demo for the upcoming release. Review the changes since the
last release, pick the one that matters most to users, and show what they
can do now.
```

</details>

<details>
<summary><strong>Before and after</strong></summary>

```text
Use Traceframe (https://github.com/milkstrawai/traceframe) to show how
this branch or PR changes a user flow. Record the same task on the base
branch and this branch with the same demo data. Make one narrated MP4 with
Before and After chapters.
```

</details>

Recording and narration run locally. For separate clips, ask for one video per flow.

---

## Recording instructions for agents

1. Identify the flows to show and their expected results. For changes, inspect the diff. If the effect is unclear, try the flow after setup. If a branch or PR doesn’t change what users see or can do in the app, say so and skip the video unless the user asked to see an existing flow. Use demo data and [keep recordings and login state out of Git](docs/recording-flows.md#prepare-the-project).
2. [Install the prerequisites](#install), start the app, and [save a demo login](docs/recording-flows.md#save-and-switch-login-state) if needed. Inspect the app at 1280×800 CSS pixels. The default recording is 2560×1600 at 60 FPS.
3. [Write a flow](docs/recording-flows.md#write-a-flow) for each task. Use `say()` for narration and [word cues](docs/flow-api.md#word-cues) to point to or reveal each item as it’s named. Wait for results before describing them and leave time to read the last screen. To let Traceframe [choose when to zoom in](docs/recording-flows.md#automatic-zoom), add `--auto-zoom`. Use `--preset draft` only if you need a rehearsal.
4. Use [`record`](docs/recording-flows.md#record-one-flow) for one flow. For multiple flows or requested chapters, use [`scenes`](docs/recording-flows.md#record-several-scenes) to make one MP4 with a chapter per flow. Make separate clips only on request. Save each JSON summary beside its MP4.
5. [Review the video](docs/recording-flows.md#check-the-recording). Inspect the findings and key moments using playback or [frames from FFmpeg](docs/recording-flows.md#inspect-frames-with-ffmpeg). After a retake, check both sides of each cut. Re-record any outdated screens from the app.
6. Share the local path, the chapter list if present, and any review limitations. Mention any [GPU fallback](docs/performance.md#the-graphics-report) once with the suggested fix. Upload only when explicitly requested, after checking the contents.

## Install

Use Node.js 22 or later and FFmpeg 5 or later with `ffprobe`, `libx264`, the `lavfi` input, the `movie` filter, and `aac` for audio. Install FFmpeg with `brew install ffmpeg` on macOS or `sudo apt install ffmpeg` on Ubuntu.

Install the Chromium build Traceframe uses.

```sh
npx playwright@1.64.1 install --only-shell chromium
```

Use `npx -y -p traceframe -p phonon-tts@0.7.1 traceframe` for narrated recordings and `npx -y traceframe` for silent flows. Neither adds dependencies to your app. The `-y` flag accepts the install prompt so it stays out of the JSON summary. The first narrated take downloads a 65 MB English voice model from `huggingface.co`.

In a sandbox, allow browser startup and the initial downloads. If you need system Chrome 150 or later, set `CHROME_PATH` to its executable. The bundled headless shell [captured more frames on Linux](docs/performance.md#platform-and-playback-differences).

## How it works

A flow is a short JavaScript file that drives a Playwright page. Traceframe captures frames from Chromium, then uses FFmpeg to add the cursor, click pulses, captions, and any narration. A saved recording of one flow is a *take*. You can combine takes into chapters, cut waits, and redo one scene without recording the others again.

| I want to… | Start here |
| --- | --- |
| Try a narrated example or record my app | [Recording guide](docs/recording-flows.md) |
| Hide or keep brief white or black screens during navigation | [Loading flashes](docs/recording-flows.md#loading-flashes) |
| Make the cursor easier to follow, hide it during pauses, or add soft clicks | [Cursor and click effects](docs/recording-flows.md#cursor-and-click-effects) |
| Script typing, shortcuts, clicks, drags, scrolls, captions, or speech | [Flow API](docs/flow-api.md#helpers) |
| Zoom in on a result or compare several values during speech | [Narration focus](docs/flow-api.md#narration-focus) |
| Look up flags, scene files, review checks, or JavaScript calls | [Commands and JavaScript API](docs/cli-and-api.md) |
| Diagnose choppy motion or check GPU use | [Capture quality and performance](docs/performance.md) |
| Run tests or recreate the demo above | [Contributing](https://github.com/milkstrawai/traceframe/blob/main/CONTRIBUTING.md) |
