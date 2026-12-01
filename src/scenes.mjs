import { createHash, randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { access, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

import { chromium } from 'playwright'
import { encoderOptions } from './config.mjs'
import { runCommand, runEncoder, verifyVideo, x264Args } from './ffmpeg.mjs'
import { TraceframeError } from './errors.mjs'

function check(condition, message) {
  if (!condition) throw new TraceframeError(message, { code: 'INVALID_SCENE' })
}

async function json(path) {
  return JSON.parse(await readFile(path, 'utf8'))
}

// A scene manifest is local to its project. Immutable take paths let an interrupted retake
// leave the previous selection usable, including for another assembly already reading it.
export async function recordScenes(options = {}) {
  try {
    return await runScenes(options)
  } catch (error) {
    options.signal?.throwIfAborted()
    throw error
  }
}

async function runScenes({ manifest, output, retake = [], signal, onProgress }) {
  signal?.throwIfAborted()
  check(typeof manifest === 'string' && manifest.length, 'A scene manifest path is required.')
  const root = dirname(resolve(manifest))
  const project = await json(manifest)
  const scenes = project.scenes
  check(Array.isArray(scenes) && scenes.length, 'A scene manifest needs an ordered scenes array.')
  const ids = new Set()
  for (const scene of scenes) {
    check(typeof scene.id === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(scene.id) && !ids.has(scene.id), 'Scene IDs must be unique lowercase names using letters, digits, hyphens or underscores.')
    ids.add(scene.id)
    check(typeof scene.title === 'string' && scene.title.trim() && !/[\r\n\0]/.test(scene.title), 'Each scene needs a single-line title.')
    check(Boolean(scene.take) !== Boolean(scene.record), 'Each scene needs either a recording configuration or a saved take summary.')
    if (scene.card) {
      check(['black', 'white'].includes(scene.card.background ?? 'black') && Number.isFinite(scene.card.duration) && scene.card.duration > 0, 'A title card needs a positive duration in seconds and a black or white background.')
    }
  }
  check(Array.isArray(retake) && retake.every(id => scenes.some(s => s.id === id && s.record)), 'Each retake must name a recordable scene.')
  const cache = resolve(root, project.directory ?? '.traceframe/scenes')
  output = output ? resolve(output) : resolve(root, project.output ?? 'walkthrough.mp4')
  check(output.toLowerCase().endsWith('.mp4'), 'Scene output must be an MP4.')
  const destination = await realpath(output).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  await mkdir(cache, { recursive: true })
  const selected = []
  for (const scene of scenes) {
    signal?.throwIfAborted()
    const take = scene.take ? await savedTake(resolve(root, scene.take)) : await selectTake(scene)
    check(resolve(take.output) !== output && (!destination || await realpath(take.output) !== destination), 'The assembled output must have a different path from each source take.')
    check([30, 60].includes(take.fps) && take.duration > 0, 'Expected a Traceframe MP4 and recording summary.')
    const duration = await verifyVideo(take.output, take, Boolean(take.audio), signal)
    check(Math.round(duration * take.fps) === Math.round(take.duration * take.fps), 'The video duration differs from its saved summary.')
    const settings = { ...project.defaults, ...scene.record }
    selected.push({ scene, take, encoder: encoderOptions(settings), browser: settings.browser ? resolve(root, settings.browser) : process.env.CHROME_PATH })
  }
  onProgress?.({ phase: 'assembly' })
  return assemble(selected, output, encoderOptions(project.defaults ?? {}), signal, onProgress)

  async function selectTake(scene) {
    const options = { ...project.defaults, ...scene.record }
    check(typeof options.flow === 'string' && typeof options.url === 'string', 'A recorded scene needs a flow path and URL.')
    options.flow = resolve(root, options.flow)
    if (isAbsolute(options.url) || !/^[a-z][\w+.-]*:/i.test(options.url)) options.url = pathToFileURL(resolve(root, options.url)).href
    for (const key of ['browser', 'storageState']) if (options[key]) options[key] = resolve(root, options[key])
    if (options.audio) options.audio = { ...options.audio, path: resolve(root, options.audio.path) }
    const digest = createHash('sha256').update(JSON.stringify(options)).update(await readFile(options.flow)).digest('hex')
    const pointer = join(cache, 'scene-' + scene.id + '.json')
    if (!retake.includes(scene.id)) {
      try {
        const saved = await json(pointer)
        if (saved.digest === digest) {
          const take = await savedTake(join(cache, saved.summary))
          onProgress?.({ phase: 'reuse', scene: scene.id })
          return take
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    onProgress?.({ phase: 'record', scene: scene.id })
    const dir = await mkdtemp(join(cache, 'take-' + scene.id + '-'))
    const pending = pointer + '.' + randomUUID() + '.tmp'
    try {
      const take = await recordScene({
        ...options, runDirectory: options.runDirectory ? join(dir, 'raw') : undefined, output: join(dir, 'take.mp4'),
      }, signal, onProgress && (event => onProgress({ ...event, scene: scene.id })))
      await writeFile(join(dir, 'summary.json'), JSON.stringify(take))
      await writeFile(pending, JSON.stringify({ digest, summary: basename(dir) + '/summary.json' }))
      signal?.throwIfAborted()
      await rename(pending, pointer)
      return take
    } catch (error) {
      if (!options.runDirectory) await rm(dir, { recursive: true, force: true })
      throw error
    } finally {
      await rm(pending, { force: true })
    }
  }
}

async function recordScene(options, signal, onProgress) {
  signal?.throwIfAborted()
  const worker = new Worker(new URL('./scene-worker.mjs', import.meta.url), {
    workerData: { options, progress: Boolean(onProgress) }, execArgv: [],
  })
  const abort = () => worker.postMessage('abort')
  const listener = signal && addAbortListener(signal, abort)
  let callbackError
  try {
    return await new Promise((resolve, reject) => {
      worker.once('error', reject)
      worker.once('exit', code => reject(new Error('Scene worker exited before finishing (code ' + code + ').')))
      worker.on('message', ({ event, failure, take }) => {
        if (event) {
          if (callbackError) return
          try { onProgress(event) } catch (error) { callbackError = error; abort() }
        } else if (signal?.aborted) reject(signal.reason)
        else if (callbackError) reject(callbackError)
        else if (failure) reject(Object.assign(new TraceframeError(failure.message, { code: failure.code }), { diagnostics: failure.diagnostics }))
        else resolve(take)
      })
    })
  } finally {
    listener?.[Symbol.dispose]()
    await worker.terminate()
  }
}

export async function savedTake(path) {
  const take = await json(path)
  // Archived recordings can come from Windows and move with their summary.
  const filename = isAbsolute(take.output) ? basename(take.output) : win32.basename(take.output)
  const sibling = join(dirname(path), filename)
  try {
    await access(sibling)
    take.output = sibling
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    take.output = resolve(dirname(path), take.output)
    await access(take.output)
  }
  return take
}

async function titleImage(path, scene, { width, height }, signal, executablePath) {
  const browser = await chromium.launch({ executablePath, args: ['--disable-gpu'] })
  try {
    signal?.throwIfAborted()
    const page = await browser.newPage({ viewport: { width, height } })
    await page.setContent('<style>*{box-sizing:border-box}body{margin:0;height:100vh;display:grid;place-items:center;padding:6vw;font:600 5vw/1.2 system-ui,sans-serif;text-align:center;overflow-wrap:anywhere}</style><main dir="auto"></main>')
    await page.evaluate(({ title, dark }) => {
      document.body.style.background = dark ? 'black' : 'white'
      document.body.style.color = dark ? 'white' : 'black'
      document.querySelector('main').textContent = title
    }, { title: scene.title, dark: scene.card.background !== 'white' })
    await page.screenshot({ path })
  } finally {
    await browser.close()
  }
}

async function assemble(selected, output, masterEncoder, signal, onProgress) {
  const { width, height, fps } = selected[0].take
  const audio = selected.some(({ take }) => take.audio)
  check(selected.every(({ take }) => take.width === width && take.height === height && take.fps === fps), 'Scene dimensions and frame rates must match.')
  await mkdir(dirname(output), { recursive: true })
  const scratch = await mkdtemp(join(dirname(output), '.traceframe-assembly-'))
  const marks = [], lines = [], captions = [], chapters = [], parts = [], metadata = [';FFMETADATA1']
  let frames = 0
  let reportPart
  try {
    for (const { scene, take, browser, encoder } of selected) {
      signal?.throwIfAborted()
      const start = frames
      const total = Math.round(take.duration * fps)
      const ranges = keptRanges(take, scene.cuts ?? [])
      const hold = scene.endHold ?? 0
      check(Number.isFinite(hold) && hold >= 0, 'endHold must be a nonnegative number of seconds.')
      const holdFrames = Math.round(hold * fps)
      const titleFrames = scene.card ? Math.max(1, Math.round(scene.card.duration * fps)) : 0
      const duration = (titleFrames + holdFrames + ranges.reduce((sum, [from, to]) => sum + to - from, 0)) / fps
      reportPart = onProgress && (seconds => onProgress({ phase: 'assembly', scene: scene.id, seconds: (frames - start) / fps + seconds, duration }))
      if (scene.card) {
        const png = join(scratch, 'title.png')
        await titleImage(png, scene, take, signal, browser)
        await part(['-loop', '1', '-framerate', String(fps), '-i', png], titleFrames, false, encoder,
          ['-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709'])
      }
      const contentStart = frames / fps
      for (const [from, to] of ranges) {
        const offset = frames / fps - from / fps
        const seek = from ? ['-ss', String(from / fps)] : []
        const whole = from === 0 && to === total
        if (whole && !audio && !/[\r\n]/.test(take.output)) {
          reportPart?.(0)
          parts.push({ path: resolve(take.output), frames: total })
          reportPart?.(total / fps)
          frames += total
        } else {
          await part([...seek, '-i', take.output], to - from, take.audio, whole ? undefined : encoder)
        }
        for (const mark of take.marks ?? []) {
          if (mark.at >= from / fps && (mark.at < to / fps || (to === total && mark.at === to / fps))) {
            marks.push({ ...mark, scene: scene.id, at: offset + mark.at })
          }
        }
        for (const caption of take.captions ?? []) {
          const start = Math.max(from / fps, caption.start), end = Math.min(to / fps, caption.end)
          if (start < end) captions.push({ ...caption, scene: scene.id, start: offset + start, end: offset + end })
        }
        for (const line of take.lines ?? []) {
          if (line.end <= from / fps || line.start >= to / fps) continue
          check((from === 0 || line.start >= from / fps) && (to === total || line.end <= to / fps), 'A cut splits a narration line. Move the cut outside the spoken interval.')
          lines.push({
            ...line, scene: scene.id, start: offset + line.start, end: offset + line.end,
            overrun: Math.max(0, Math.min(line.end + (line.overrun ?? 0), to / fps) - line.end),
            ...(line.click && { click: { ...line.click, at: offset + line.click.at } }),
          })
        }
      }
      if (holdFrames) {
        const last = ranges.at(-1)[1] - 1
        await part(['-ss', String(last / fps), '-i', take.output], holdFrames, false, encoder,
          ['-vf', 'trim=end_frame=1,tpad=stop_mode=clone:stop_duration=' + hold])
      }
      chapters.push({ id: scene.id, title: scene.title, start: start / fps, contentStart, end: frames / fps, take: take.output })
      metadata.push('[CHAPTER]', 'TIMEBASE=1/' + fps, 'START=' + start, 'END=' + frames, 'title=' + scene.title.replace(/[\\;#=]/g, '\\$&'))
    }
    await writeFile(join(scratch, 'chapters.txt'), metadata.join('\n') + '\n')
    const movie = join(scratch, 'assembled.mp4')
    const joinArgs = await joinParts(parts, { fps, audio, scratch, masterEncoder, signal })
    await runEncoder(['-v', 'error', ...joinArgs, ...(audio ? ['-c:a', 'aac', '-b:a', '192k'] : []),
      '-movflags', '+faststart', movie], {
      cwd: scratch, signal, duration: frames / fps,
      onProgress: onProgress && (seconds => onProgress({ phase: 'export', seconds, duration: frames / fps })),
    })
    const duration = await verifyVideo(movie, { width, height, fps }, audio, signal)
    check(Math.round(duration * fps) === frames, 'Assembled video length differs from the scene timeline.')
    signal?.throwIfAborted()
    await rename(movie, output)
    return { output, width, height, fps, duration, chapters, marks, lines, ...(captions.length && { captions }), lineCount: lines.length, ...(audio && { audio }) }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }

  // Copy complete video takes. Normalize audio to exact sample counts before joining, so AAC
  // encoder priming occurs only once and silent scenes retain their place on the soundtrack.
  async function part(input, count, hasAudio, encoder, videoFilters = []) {
    const name = 'part-' + parts.length + '.mov'
    const args = ['-v', 'error', ...input]
    if (audio && !hasAudio) args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo')
    args.push('-map', '0:v:0', '-t', String(count / fps), ...(encoder ? x264Args(encoder) : ['-c:v', 'copy']))
    if (encoder) args.push(...videoFilters, '-pix_fmt', 'yuv420p', '-g', String(fps * 2), '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709')
    if (audio) args.push('-map', hasAudio ? '0:a:0' : '1:a:0', '-af', 'aresample=48000,apad,atrim=end_sample=' + (count * 48000 / fps), '-ac', '2', '-c:a', 'pcm_s16le')
    // Silent whole takes keep the recorder's native MP4 time base. Let x264
    // choose that same time base for cards and edits so they can still stream-copy.
    if (audio) args.push('-video_track_timescale', String(fps * 1000))
    args.push(join(scratch, name))
    await runEncoder(args, { signal, duration: count / fps, onProgress: reportPart })
    parts.push({ path: name, frames: count })
    frames += count
  }
}

// The concat demuxer copies one codec header into the MP4 and offsets decode timestamps
// in the first stream's time base. Tiny edits can have a different initial delay even
// with identical encoder settings. Compare the actual first packet as well as the header.
async function joinParts(parts, { fps, audio, scratch, masterEncoder, signal }) {
  let first
  let compatible = true
  for (const part of parts.length === 1 ? [] : parts) {
    const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-read_intervals', '%+#1', '-show_data_hash', 'sha256', '-show_entries',
      'stream=codec_name,extradata_hash,time_base:packet=pts,dts', '-of', 'json', part.path], { cwd: scratch, signal })
    const probe = JSON.parse(stdout)
    if (!probe.streams[0]?.extradata_hash || !probe.packets?.length || (first !== undefined && first !== stdout)) {
      compatible = false
      break
    }
    first = stdout
  }
  const metadata = ['-f', 'ffmetadata', '-i', 'chapters.txt']
  if (compatible) {
    // Only local filesystem paths go in the list. Quote apostrophes using ffconcat syntax.
    let endFrame = 0
    // ffconcat reads durations in microseconds. Round cumulative boundaries so
    // long sequences of fractional-frame durations stay on the master clock.
    const micros = frame => Math.round(frame * 1_000_000 / fps)
    const files = parts.map(({ path, frames }) => {
      const start = micros(endFrame)
      endFrame += frames
      const name = isAbsolute(path) ? 'file:' + path : path
      return "file '" + name.replaceAll("'", "'\\''") + "'\nduration " + ((micros(endFrame) - start) / 1_000_000).toFixed(6)
    })
    await writeFile(join(scratch, 'parts.txt'), files.join('\n') + '\n')
    return ['-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file', '-i', 'parts.txt',
      ...metadata, '-map', '0:v:0', ...(audio ? ['-map', '0:a:0'] : []), '-map_chapters', '1', '-c:v', 'copy']
  }

  // Decode each part with its own header. Rebuild video timestamps from frame numbers
  // and keep audio on its own sample clock so AAC priming occurs only in the final mux.
  const inputs = parts.flatMap(({ path }) => ['-threads:v', '1', '-i', path])
  const filters = parts.map((_, i) => `[${i}:v:0]setsar=1,setpts=PTS-STARTPTS[v${i}]`)
  const video = parts.map((_, i) => `[v${i}]`).join('')
  filters.push(video + `concat=n=${parts.length}:v=1:a=0,setpts=N/(${fps}*TB)[video]`)
  if (audio) filters.push(parts.map((_, i) => `[${i}:a:0]`).join('') + `concat=n=${parts.length}:v=0:a=1[sound]`)
  return [...inputs, ...metadata, '-filter_complex_threads', '1', '-filter_complex', filters.join(';'),
    '-map', '[video]', ...(audio ? ['-map', '[sound]'] : []), '-map_chapters', String(parts.length),
    '-r', String(fps), ...x264Args(masterEncoder), '-pix_fmt', 'yuv420p', '-colorspace', 'bt709',
    '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv']
}

// Edits use integer frame boundaries on the original take. Marks make a cut portable
// to a retake whose backend wait lasted a different number of seconds.
function keptRanges(take, cuts) {
  check(Array.isArray(cuts), 'Scene cuts must be an array of [from, to] pairs.')
  const total = Math.round(take.duration * take.fps)
  function frame(value) {
    if (typeof value === 'string') {
      const matches = (take.marks ?? []).filter(mark => mark.name === value)
      check(matches.length === 1, 'A cut must name exactly one mark: ' + value)
      value = matches[0].at
    }
    check(Number.isFinite(value) && value >= 0 && value <= take.duration, 'Cut endpoints must be seconds within the take or names of marks.')
    return Math.round(value * take.fps)
  }
  const ranges = []
  let cursor = 0
  const removed = cuts.map(cut => {
    check(Array.isArray(cut) && cut.length === 2, 'A cut needs two endpoints.')
    return cut.map(frame)
  }).sort((a, b) => a[0] - b[0])
  for (const [from, to] of removed) {
    check(from >= cursor && from < to, 'Cuts must be nonoverlapping and at least one frame long.')
    if (from > cursor) ranges.push([cursor, from])
    cursor = to
  }
  if (cursor < total) ranges.push([cursor, total])
  check(ranges.length, 'A scene must keep at least one frame.')
  return ranges
}
