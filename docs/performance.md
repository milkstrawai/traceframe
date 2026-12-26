# Capture quality and performance

A 60 FPS file can repeat the same page image across several frames. If a scroll looks jerky, check how many pictures Chromium delivered during the movement. If the picture looks fine but export is slow, look at the encoder settings.

| Symptom | First check |
| --- | --- |
| Scrolling pauses or jumps | Play the interval in [`choppyScrolls`](flow-api.md#choppy-scrolls) and check the take’s [`graphics`](#the-graphics-report). |
| A video playing inside the app stutters | Compare [playback with and without capture](#check-video-playback). |
| The recording has black or garbled areas | Try a short take with `--gpu off`. |
| Export takes too long or the MP4 is too large | Adjust [x264 settings](#settings) or [compress a copy](recording-flows.md#make-a-smaller-mp4-or-animated-preview). |
| Temporary files fill the disk | Check [storage requirements](#temporary-storage) and move captures to a larger disk. |

## How capture works

During the flow, Traceframe writes Chromium’s JPEG frames and timestamps to `capture.mkv`. It keeps microsecond timestamps and uses a 150 ms buffer to reorder delayed frames. The first received frame sets the audio clock. Older frames arriving later are dropped. Slow storage can delay frame acknowledgments and reduce the capture rate.

On a busy machine, Chromium can drop the last picture of a movement. After a pause in frame delivery, at flow end and after any post-roll, Traceframe requests a fresh picture. It gives the last change at least one output frame. The first 100 ms of post-roll allow the page to paint the final action. If you request less, Traceframe still watches for a change during those 100 ms. A slow check can sample the page later without adding its wait to the video. If Chromium cannot supply a picture within two seconds, capture continues with the available frames.

After capture, FFmpeg repeats the last available page picture until the next one arrives. It draws the cursor and pulses at the full output rate, so the pointer can glide across a page that updates less often. Overlays, including captions, use the final video’s 4:2:0 color format and align to the nearest even pixel.

## Settings

Start with a short representative take at the intended [preset](cli-and-api.md#presets). Keep the machine otherwise idle and compare the same content, browser version, source codec, and viewport. Change one setting at a time. Check text, moving images, and audio timing in the export.

| Setting | Default | What changes |
| --- | --- | --- |
| `--scale` | 2 for standard | Scale 1 captures a quarter as many pixels. It usually helps most on slower machines if a smaller video is acceptable. |
| `--fps` | 60 for standard | 30 shortens export but leaves Chromium’s capture workload unchanged. A 60 FPS export can preserve more distinct pictures even when capture falls short of 60. |
| [`--auto-zoom`](recording-flows.md#automatic-zoom) | Off | Zooming resamples frames during export and can increase both export time and file size. For small text, start with scale 2. |
| `--capture-quality` | 85 | JPEG quality before export. Try 95 for fine detail or 75 for smaller temporary files. Watch for changes in playback speed and text clarity. |
| `--crf` | 16 | Lower values preserve more detail and usually make the MP4 larger. |
| `--encoder-preset` | `veryfast` | Slower x264 presets spend more CPU time on compression. |
| `--encoder-threads` | 0 (automatic) | A positive count limits the video encoder’s threads. |

### What the tests showed

These measurements describe specific machines and workloads. Use them to choose what to try.

- **Scale.** On a 2017 four-core laptop with GPU rendering, a fullscreen 4K60 video yielded about 60 distinct pictures per second at scale 1 and 24–30 at scale 2.
- **JPEG quality.** At 3024×1964 with software rendering, 85 produced frames about a third smaller than 95, with slightly lower CPU use and no visible difference in the MP4. The capture rate stayed similar. On CPU-limited machines with GPU rendering, higher settings captured fewer pictures and lower settings sometimes stalled video playback.
- **Zoom.** In a Linux test with FFmpeg 9, exporting the same 21-second recording at 2560×1600 and 60 FPS took 13 seconds with a fixed view and 23 seconds with two close-ups (median of three runs each). The MP4 grew from 1.9 to 5.0 MiB.
- **Export.** At 2560×1600 and 3024×1964, CRF 16 with `veryfast` cut export time by 25–38% compared with CRF 18 and `fast`. File size and image quality were similar.

## Capture diagnostics

Pass `--capture-diagnostics` or `captureDiagnostics: true` to include `captureStats` in the [take summary](cli-and-api.md#the-recording-summary). A still page can lower the average frame rate and increase gaps. Look at the part of the recording where motion matters.

| Field | What it measures |
| --- | --- |
| `framesReceived`, `sourceSpanSeconds`, `receivedFps` | Total frames, span of their source timestamps, and average rate. Repeated pictures count. |
| `maxFrameGapMs` | Largest forward jump in Chromium’s frame timestamps. |
| `maxDeliveryGapMs` | Longest gap between arrivals at the recorder. |
| `outOfOrderFrames` | Frames with a timestamp older than the latest one received. |
| `lateFrames` | Frames too old for the first-frame clock or the last frame already written. |
| `overflowFrames`, `maxBufferedBytes` | Drops at the 64 MiB buffer limit and peak buffer use. |
| `writeWaitMs`, `maxWriteWaitMs` | Total and longest wait for frame-write callbacks, including the final still frame. These callbacks can lag even with zero drops and don’t measure durable disk writes. |

Each explicit `scroll()` adds a `scrolls` entry measured on the saved frames before constant-rate export.

| Field | What it measures |
| --- | --- |
| `start`, `end` | Seconds from the first frame to the start and end of the scroll. |
| `distance` | Target travel in CSS pixels, omitted for instant jumps. |
| `changedFrames`, `changedFps` | JPEGs that differ from the preceding picture, and their rate over the scroll interval. |
| `motionSeconds` | Time from the first to the last changed picture, discounting isolated updates near the edges. |
| `motionFps`, `longestFreezeMs` | Rate and largest gap during motion, including identical frames such as those over a plain area. |

### Choppy scrolls

Traceframe flags an explicit `scroll()` if the incoming frame rate during motion falls below 75% of the output rate (45 frames per second for 60 FPS) or a gap lasts at least 250 ms.

The check skips instant jumps, automatic scrolling, and movements shorter than 0.25 seconds, under 60 output pixels, or slower than 2 output pixels per frame. It excludes the wait for the locator and final alignment corrections. Isolated updates at the edges can hide a stall. Changes anywhere in the viewport count, so an unrelated animation can also affect the result.

## Check video playback

If your app plays video, watch that segment in the first export at final settings. A 30 FPS source won’t produce 60 distinct pictures per second. If motion looks smooth, repeat this check only when the browser, settings, or workload changes.

If the player stutters, try the following before reducing the recording size.

1. Let buffering and extension processing finish. Compare the player’s `getVideoPlaybackQuality()` counters over the same interval with and without recording to isolate playback issues.
2. Check fullscreen layout. The player can report fullscreen before its bounds reach the viewport width or height. If the layout stays small for several seconds, exit and reenter fullscreen.
3. Reduce unnecessary drawing. For example, YouTube’s dark theme offers **Settings → Ambient mode**. Turn it off in `ready` if the effect is irrelevant to the demo.
4. For assets you control, compare a source sized to its displayed physical pixels. A width of 1512 CSS pixels at scale 2 uses 3024 physical pixels.
5. Check the take’s [graphics report](#the-graphics-report) and [capture diagnostics](#capture-diagnostics). If motion is still choppy, report the limitation and preserve the requested framing, resolution, speed, and source quality.

## GPU rendering

By default, `record` checks Chromium’s compositor and renderer before navigation. If the accelerated browser fails to start or the check fails, Traceframe closes that attempt and launches a software browser at the requested size and FPS. Navigation, `ready`, and the flow run once. Traceframe won’t replay app actions after a later failure.

Use `--gpu off` or `gpu: 'off'` to force software rendering. For [your own browser](cli-and-api.md#record-a-page-you-already-opened), launch with `args: chromiumGpuArgs()` or `chromiumGpuArgs('off')`. `recordPage` reports what it detects and keeps the browser you supplied.

### The graphics report

Look for `graphics` in the recording summary or `chapters[].graphics` in the [movie summary](cli-and-api.md#movie-summary). A chapter made from a saved movie carries only advice, so check the original recordings’ summaries for renderer details.

When `hardwareAccelerated` is `true`, `renderer` identifies the GPU. When it’s `false`, check whether `fallbackReason` is present.

| `fallbackReason` | Meaning and next step |
| --- | --- |
| `software-rendering` | Chromium reported software rendering or disabled GPU compositing. Check `chrome://gpu` and the launch flags. |
| `gpu-device-unavailable` | A managed Linux browser couldn’t access a render device. Check [device access](#gpu-access-on-linux). |
| `graphics-check-unavailable` | Traceframe couldn’t verify acceleration. Managed capture falls back to software. On a caller-owned browser the actual renderer remains unknown. |
| `gpu-launch-failed` | The managed accelerated browser failed to start. Rerun with `DEBUG=pw:browser` to inspect the launch error. |

When acceleration was requested, mention the issue and `graphics.advice` once on delivery. Include `graphics.adapter` if detected. Software rendering can make scrolling or animation less smooth. Managed `--gpu off` has no fallback reason or advice. For a browser you deliberately launched in software, skip the troubleshooting suggestion.

### GPU access on Linux

Chromium usually needs read and write access to a `/dev/dri/renderD*` device. SSH sessions, services, and containers can have different permissions from the desktop user. `graphics.deviceAccess: 'permission-denied'` means the account was denied access to every visible render device.

Check with the machine owner before changing permissions or drivers. After a change, verify the renderer with a short take.

- **Group membership.** Where the `render` group owns the device, an administrator can run `sudo usermod -aG render <user>`. Start a new login session or use `sg render -c '<command>'` for a single command.
- **Services.** Restart affected system services. A `systemd --user` service inherits its manager’s old groups. Restarting the manager with `sudo systemctl restart user@<uid>.service` stops **all** services it runs. Plan for that interruption or reboot.
- **Containers.** In Docker, pass the device with `--device` and its group ID with `--group-add` for non-root users.
- **Two GPUs.** If Intel is selected instead of NVIDIA, verify the NVIDIA EGL library matches the driver (on Ubuntu, `libnvidia-gl-<driver version>`). To select it, set `__EGL_VENDOR_LIBRARY_FILENAMES=/usr/share/glvnd/egl_vendor.d/10_nvidia.json` for the run.

### Platform and playback differences

Auto mode uses ANGLE’s EGL backend on Linux and Chromium’s platform backend elsewhere. Tests covered Intel/Mesa and NVIDIA on Linux, Metal on an Apple M3 Pro, and Direct3D 11 on Windows with NVIDIA GeForce RTX 3050 and Intel Arc graphics.

At 3024×1964, GPU rendering captured several times as many distinct pictures as software rendering in fullscreen 4K60 tests. With spare CPU, a local video reached about 60 distinct pictures per second and YouTube about 45. On Linux, full Chromium captured fewer pictures than the headless shell. Start with the bundled shell unless the flow needs extensions.

On the tested Mac, hardware video decoding saved about 1.4 CPU cores without increasing the picture rate. Traceframe disables hardware video decoding on Linux and Windows. Headless Linux lacks support and the Windows path is untested. JPEG capture and final MP4 encoding still use the CPU on every platform.

## Temporary storage

Captures use the system temporary directory by default. To [keep the raw capture](cli-and-api.md#run-directory) on another disk, use `record --run-dir <path>` or set the [scene manifest’s `directory`](cli-and-api.md#scenes) on that disk and enable `runDirectory` for the scene.

Moving content needs more space than a still page. A fullscreen video at 3024×1964 with GPU rendering used 20–35 MB per second, roughly 1–2 GB per minute. Smoother capture can increase both temporary storage and export time.

For occasional recording, ordinary disk storage is usually enough. For frequent batches, a RAM-backed temporary directory can reduce SSD writes if it holds the whole take and leaves enough memory for Chromium and export. Otherwise choose a disk-backed run directory and remove it after inspection.
