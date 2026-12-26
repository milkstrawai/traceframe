# Contributing to Traceframe

## Set up a checkout

Install [Node.js and FFmpeg](README.md#install), then run these commands from the repository root.

```sh
npm ci
npx playwright install --only-shell chromium
node src/cli.mjs --help
```

`npm ci` installs the pinned Playwright and voice runtime. The first voice test downloads the model. To try the CLI on a local page, follow the [recording guide](docs/recording-flows.md#run-the-example).

## Check a change

| Command | What it checks |
| --- | --- |
| `npm test` | Unit and integration tests, including browser capture and FFmpeg |
| `npm run test:smoke` | A draft recording of the local fixture |
| `TRACEFRAME_PRESET=standard npm run test:smoke` | The same fixture at the default output size and frame rate (POSIX shell) |
| `npm run test:package` | Pack, install, and run the published CLI and API in temporary directories |

Test files run in parallel, and some tests check timing. On a small or busy computer, run `npm test -- --test-concurrency=2`, as CI does.

After changing an SVG in `src/assets/`, run `npm run build:assets` to regenerate the 1× and 2× PNGs. Document new CLI options in the [command reference](docs/cli-and-api.md#record-options) and helpers in the [flow API](docs/flow-api.md#helpers).

Keep recordings, login state, and private data out of Git and npm. Use synthetic data in fixtures and check the diff and `npm pack --dry-run` file list before publishing.

## Recreate the README demo

The [sample project](examples/sample-video/scenes.json) types a report name and presses Enter to create it. A cut skips most of the wait. The pointer visits each team as the narrator names it, and the camera frames the two fastest-growing teams together. The flow drags the winner to the front, then shares the report. Turn on sound to hear the typing, clicks, and drag.

Run the scene manifest from the repository root.

```sh
sample=examples/sample-video/.traceframe
mkdir -p "$sample"
node src/cli.mjs scenes examples/sample-video/scenes.json --progress > "$sample/sample.json.tmp" && \
  mv "$sample/sample.json.tmp" "$sample/sample.json" && \
  node src/cli.mjs review "$sample/sample.json"
```

The result is `examples/sample-video/.traceframe/sample.mp4`, about 55 seconds at the standard preset. To refresh all takes after changing the page, fixtures, or Traceframe itself, update `defaults.appBuild` in the manifest. To replace one, pass `--retake` with its scene ID.

To replace the README video, review the recording and drop the approved MP4 into the description of a public pull request or a draft GitHub release. Put the generated `https://github.com/user-attachments/assets/…` URL on its own line in the README. Before merging, check that the video plays while signed out of GitHub. Keep the MP4 out of Git.

The cursor, click pulse and sample icons are original work under the repository’s MIT license. The fixture and sample pages use [Inter](https://github.com/rsms/inter) under the [SIL Open Font License](examples/fonts/OFL.txt).

The press and release sounds in `src/assets/click.pcm` and `src/assets/release.pcm` are trimmed, filtered and level-adjusted excerpts of [MacBook Pro trackpad (48/24) by neilraouf](https://freesound.org/people/neilraouf/sounds/467490/) ([CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)). Both files are 58 ms of mono signed 16-bit little-endian PCM at 48 kHz.

The keyboard sounds use the same PCM format and come from [Computer keyboard typing and keystrokes – Apple MacBook Pro 2018 by khenshom](https://freesound.org/people/khenshom/sounds/565645/) ([CC0 1.0](https://creativecommons.org/publicdomain/zero/1.0/)). All are trimmed, filtered and level-adjusted. In `src/assets/`, `shortcut.pcm` and `key.pcm` are 179 ms each with contact at 18 ms. The six softer typing samples (`type-1.pcm` through `type-6.pcm`) are 103 ms each with contact at 12 ms.

## Release

1. Update the version in `package.json` and `package-lock.json`. Land the tested release changes on `main`.
2. Publish a GitHub Release tagged `v<version>` on that commit. The [release workflow](.github/workflows/release.yml) reruns CI, checks the tag against the package version, and stages the package on npm.
3. Download the staged package with `npm stage download <stage-id>`. Compare its contents with `npm pack` from a clean checkout of the tag before approving the release on npmjs.com with two-factor authentication.
