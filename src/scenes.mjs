import { createHash, randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

import { launchDrawingBrowser } from './browser.mjs'
import { raceAbort } from './deadline.mjs'
import { savedTake } from './take.mjs'
import { encoderOptions } from './config.mjs'
import { checkVideo, probeVideo, runCommand, runEncoder, verifyVideo, x264Args } from './ffmpeg.mjs'
import { TraceframeError } from './errors.mjs'

import { checkScene as check, checkEdits, planScene } from './scene-edits.mjs'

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
    checkEdits(scene)
    if (scene.card) {
      check(typeof scene.card === 'object' && !Array.isArray(scene.card) && Object.keys(scene.card).every(key => ['duration', 'background'].includes(key))
        && ['black', 'white'].includes(scene.card.background ?? 'black')
        && (scene.card.duration === undefined || (Number.isFinite(scene.card.duration) && scene.card.duration > 0)),
        'A title card must be an object with only a black or white background and a positive duration in seconds, each optional.')
    }
  }
  check(Array.isArray(retake) && retake.every(id => scenes.some(s => s.id === id && s.record)), 'Each retake must name a recordable scene.')
  const cache = resolve(root, project.directory ?? '.traceframe/scenes')
  output = output ? resolve(output) : resolve(root, project.output ?? 'walkthrough.mp4')
  check(output.toLowerCase().endsWith('.mp4'), 'Scene output must be an MP4.')
  const destination = await realpath(output).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  const selected = []
  const mediaByPath = new Map()
  for (const scene of scenes) {
    signal?.throwIfAborted()
    const settings = { ...project.defaults, ...scene.record }
    const encoder = encoderOptions(settings)
    const take = scene.take ? await savedTake(resolve(root, scene.take)) : await selectTake(scene, settings)
    check(resolve(take.output) !== output && (!destination || await realpath(take.output) !== destination), 'The assembled output must have a different path from each source take.')
    check(take.width > 0 && take.height > 0 && [30, 60].includes(take.fps) && take.duration > 0, 'Expected a Traceframe MP4 and recording summary.')
    if (selected.length) {
      const first = selected[0].take
      check(take.width === first.width && take.height === first.height && take.fps === first.fps, 'Scene dimensions and frame rates must match.')
    }
    if (!mediaByPath.has(take.output)) mediaByPath.set(take.output, await probeVideo(take.output, signal))
    checkVideo(mediaByPath.get(take.output), take, take.audio)
    const edit = planScene(scene, take, selected.at(-1)?.edit.endFrame ?? 0)
    selected.push({ scene, take, edit, encoder, browser: settings.browser ? resolve(root, settings.browser) : process.env.CHROME_PATH })
  }
  onProgress?.({ phase: 'assembly' })
  return assemble(selected, output, encoderOptions(project.defaults ?? {}), signal, onProgress)

  async function selectTake(scene, settings) {
    const options = { ...settings }
    check(typeof options.flow === 'string' && typeof options.url === 'string', 'A recorded scene needs a flow path and URL.')
    options.flow = resolve(root, options.flow)
    if (isAbsolute(options.url) || !/^[a-z][\w+.-]*:/i.test(options.url)) options.url = pathToFileURL(resolve(root, options.url)).href
    for (const key of ['browser', 'storageState']) if (options[key]) options[key] = resolve(root, options[key])
    if (options.audio) options.audio = { ...options.audio, path: resolve(root, options.audio.path) }
    const source = await readFile(options.flow)
    const serialized = JSON.stringify(settings, (_, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return value
      return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]))
    })
    const digest = createHash('sha256').update(serialized).update(source).digest('hex')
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
    await mkdir(cache, { recursive: true })
    const dir = await mkdtemp(join(cache, 'take-' + scene.id + '-'))
    const pending = pointer + '.' + randomUUID() + '.tmp'
    try {
      const take = await recordScene(scene.id, {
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

async function recordScene(id, options, signal, onProgress) {
  signal?.throwIfAborted()
  // A string entry point accepts the parent's --input-type when called from stdin or --eval.
  // Let Node inherit the worker-compatible options, including application preloads.
  const entry = new URL('./scene-worker.mjs', import.meta.url)
  const worker = new Worker('import(' + JSON.stringify(entry.href) + ')', {
    eval: true, workerData: { id, options, progress: Boolean(onProgress) },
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

async function titleImage(browser, path, scene, { width, height }, signal) {
  signal?.throwIfAborted()
  const page = await browser.newPage({ viewport: { width, height } })
  async function draw() {
    await page.setContent('<style>*{box-sizing:border-box}body{margin:0;height:100vh;display:grid;place-items:center;padding:6vw;font:600 5vw/1.2 system-ui,sans-serif;text-align:center;overflow-wrap:anywhere}</style><main dir="auto"></main>')
    await page.evaluate(({ title, dark }) => {
      document.body.style.background = dark ? 'black' : 'white'
      document.body.style.color = dark ? 'white' : 'black'
      document.querySelector('main').textContent = title
    }, { title: scene.title, dark: scene.card.background !== 'white' })
    await page.screenshot({ path })
  }
  try {
    signal?.throwIfAborted()
    await (signal ? raceAbort(draw(), signal) : draw())
  } finally {
    await page.close()
  }
}

async function assemble(selected, output, masterEncoder, signal, onProgress) {
  const { width, height, fps } = selected[0].take
  const audio = selected.some(({ take }) => take.audio)
  await mkdir(dirname(output), { recursive: true })
  const scratch = await mkdtemp(join(dirname(output), '.traceframe-assembly-'))
  const chapters = selected.map(({ edit }) => edit.chapter)
  const marks = selected.flatMap(({ edit }) => edit.marks)
  const captions = selected.flatMap(({ edit }) => edit.captions)
  const lines = selected.flatMap(({ edit }) => edit.lines)
  const choppyScrolls = selected.flatMap(({ edit }) => edit.choppyScrolls)
  const parts = [], metadata = [';FFMETADATA1']
  const frames = selected.at(-1).edit.endFrame
  let cardBrowser, cardExecutable
  try {
    for (const { scene, take, browser, encoder, edit } of selected) {
      signal?.throwIfAborted()
      const duration = (edit.endFrame - edit.firstFrame) / fps
      for (const { kind, from, startFrame, endFrame } of edit.parts) {
        const count = endFrame - startFrame
        const reportPart = onProgress && (seconds => onProgress({ phase: 'assembly', scene: scene.id,
          seconds: (startFrame - edit.firstFrame) / fps + seconds, duration }))
        const whole = kind === 'take' && from === 0 && count === edit.total
        let path
        if (kind === 'card') {
          const png = join(scratch, 'title.png')
          if (!cardBrowser || cardExecutable !== browser) {
            await cardBrowser?.close()
            cardBrowser = await launchDrawingBrowser(browser, signal)
            cardExecutable = browser
          }
          await titleImage(cardBrowser, png, scene, take, signal)
          path = await encodePart(['-loop', '1', '-framerate', String(fps), '-i', png], count, false, encoder, reportPart,
            ['-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709'])
        } else if (kind === 'hold') {
          path = await encodePart(['-ss', String(from / fps), '-i', take.output], count, false, encoder, reportPart,
            ['-vf', 'trim=end_frame=1,tpad=stop_mode=clone:stop_duration=' + count / fps])
        } else if (whole && !audio && !/[\r\n]/.test(take.output)) {
          reportPart?.(0)
          path = take.output
          reportPart?.(count / fps)
        } else {
          const seek = from ? ['-ss', String(from / fps)] : []
          path = await encodePart([...seek, '-i', take.output], count, take.audio, whole ? undefined : encoder, reportPart)
        }
        parts.push({ path, startFrame, endFrame })
      }
      metadata.push('[CHAPTER]', 'TIMEBASE=1/' + fps, 'START=' + edit.firstFrame, 'END=' + edit.endFrame, 'title=' + scene.title.replace(/[\\;#=]/g, '\\$&'))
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
    return { output, width, height, fps, duration, chapters, marks, lines, ...(captions.length && { captions }), lineCount: lines.length,
      ...(choppyScrolls.length && { choppyScrolls }), ...(audio && { audio }) }
  } finally {
    try { await cardBrowser?.close() } finally { await rm(scratch, { recursive: true, force: true }) }
  }

  // Copy complete video takes. Normalize audio to exact sample counts before joining, so AAC
  // encoder priming occurs only once and silent scenes retain their place on the soundtrack.
  async function encodePart(input, count, hasAudio, encoder, reportPart, videoFilters = []) {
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
    return name
  }
}

// The concat demuxer copies one codec header into the MP4 and offsets decode timestamps
// in the first stream's time base. Tiny edits can have a different initial delay even
// with identical encoder settings. Compare the actual first packet as well as the header.
async function joinParts(parts, { fps, audio, scratch, masterEncoder, signal }) {
  let first
  let compatible = true
  const paths = new Set(parts.map(part => part.path))
  for (const path of parts.length === 1 ? [] : paths) {
    const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'v:0',
      '-read_intervals', '%+#1', '-show_data_hash', 'sha256', '-show_entries',
      'stream=codec_name,extradata_hash,time_base:packet=pts,dts', '-of', 'json', path], { cwd: scratch, signal })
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
    // ffconcat reads durations in microseconds. Round cumulative boundaries so
    // long sequences of fractional-frame durations stay on the master clock.
    const micros = frame => Math.round(frame * 1_000_000 / fps)
    const files = parts.map(({ path, startFrame, endFrame }) => {
      const name = isAbsolute(path) ? 'file:' + path : path
      return "file '" + name.replaceAll("'", "'\\''") + "'\nduration " + ((micros(endFrame) - micros(startFrame)) / 1_000_000).toFixed(6)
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
