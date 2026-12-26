import { createHash, randomUUID } from 'node:crypto'
import { addAbortListener } from 'node:events'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

import { launchDrawingBrowser } from './browser.mjs'
import { raceAbort } from './deadline.mjs'
import { readJson, savedTake } from './take.mjs'
import { AUDIO_OPTIONS, checkOptions, encoderOptions, RECORD_OPTIONS } from './config.mjs'
import { STEREO, checkVideo, probeVideo, runCommand, runEncoder, verifyVideo, x264Args } from './ffmpeg.mjs'
import { TraceframeError } from './errors.mjs'

import { checkScene as check, checkEdits, copyPlan, copyPoints, mergeGraphicsAdvice, planScene } from './scene-edits.mjs'

// Summaries from Traceframe 0.12 and earlier leave out the x264 settings. Takes then used these unless told otherwise.
const EARLIER_ENCODING = { crf: 18, encoderPreset: 'fast' }
// H.264 numbers the places a chroma sample can sit in this order.
const CHROMA_LOCATIONS = ['left', 'center', 'topleft', 'top', 'bottomleft', 'bottom']

// A scene manifest is local to its project. Immutable take paths let an interrupted retake
// leave the previous selection usable, including for another assembly already reading it.
export async function recordScenes(options = {}) {
  try {
    checkOptions(options, ['manifest', 'output', 'retake', 'signal', 'onProgress'], 'recordScenes() options', check)
    return await runScenes(options)
  } catch (error) {
    options?.signal?.throwIfAborted()
    throw error
  }
}

function checkRecording(settings, where) {
  checkOptions(settings, RECORD_OPTIONS, where, check)
  if (settings.audio !== undefined) {
    checkOptions(settings.audio, AUDIO_OPTIONS, `${where}.audio`, check)
    check(typeof settings.audio.path === 'string' && settings.audio.path.length, `${where}.audio needs a file path.`)
  }
}

async function runScenes({ manifest, output, retake = [], signal, onProgress }) {
  signal?.throwIfAborted()
  check(typeof manifest === 'string' && manifest.length, 'A scene manifest path is required.')
  const root = dirname(resolve(manifest))
  const project = await readJson(manifest)
  checkOptions(project, ['directory', 'output', 'defaults', 'scenes'], manifest, check)
  if (project.defaults !== undefined) checkRecording(project.defaults, `${manifest} defaults`)
  const scenes = project.scenes
  check(Array.isArray(scenes) && scenes.length, `${manifest} needs an ordered scenes array.`)
  const ids = new Set()
  // Check the whole manifest before opening the first take, even if it will come from cache.
  for (const [index, scene] of scenes.entries()) {
    const where = `${manifest} scene ${typeof scene?.id === 'string' ? scene.id : index + 1}`
    checkOptions(scene, ['id', 'title', 'record', 'take', 'card', 'cuts', 'endHold'], where, check)
    check(typeof scene.id === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(scene.id) && !ids.has(scene.id),
      `${manifest} scene ${index + 1} needs a unique lowercase ID using letters, digits, hyphens or underscores.`)
    ids.add(scene.id)
    check(typeof scene.title === 'string' && scene.title.trim() && !/[\r\n\0]/.test(scene.title), `${where} needs a single-line title.`)
    check(Boolean(scene.take) !== Boolean(scene.record), `${where} needs either a recording configuration or a saved take summary.`)
    if (scene.record) {
      checkRecording(scene.record, `${where} record`)
      const { flow, url } = { ...project.defaults, ...scene.record }
      check(typeof flow === 'string' && flow.trim() && typeof url === 'string' && url.trim(), `${where} needs a flow path and URL.`)
    } else {
      check(typeof scene.take === 'string' && scene.take.trim(), `${where} needs a path to a saved take summary.`)
    }
    checkEdits(scene, where)
    if (scene.card) {
      checkOptions(scene.card, ['duration', 'background'], `${where} card`, check)
      check(['black', 'white'].includes(scene.card.background ?? 'black')
        && (scene.card.duration === undefined || (Number.isFinite(scene.card.duration) && scene.card.duration > 0)),
        `${where} card must have a black or white background and a positive duration in seconds, each optional.`)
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
    const take = scene.take ? await savedTake(resolve(root, scene.take)) : await selectTake(scene, settings)
    // Title cards, holds and frames encoded next to a cut match the take, so the movie can copy them.
    const encoder = encoderOptions({ ...settings, crf: take.crf ?? settings.crf ?? EARLIER_ENCODING.crf,
      encoderPreset: take.encoderPreset ?? settings.encoderPreset ?? EARLIER_ENCODING.encoderPreset })
    check(resolve(take.output) !== output && (!destination || await realpath(take.output) !== destination), 'The assembled output must have a different path from each source take.')
    check(take.width > 0 && take.height > 0 && [30, 60].includes(take.fps) && take.duration > 0,
      `Scene "${scene.id}" needs a recording summary with dimensions, FPS and duration. Check ${scene.take ? resolve(root, scene.take) : take.output}.`)
    if (selected.length) {
      const first = selected[0].take
      check(take.width === first.width && take.height === first.height && take.fps === first.fps,
        `Scene "${scene.id}" must match the dimensions and frame rate of "${scenes[0].id}".`)
    }
    if (!mediaByPath.has(take.output)) mediaByPath.set(take.output, await probeVideo(take.output, signal))
    checkVideo(mediaByPath.get(take.output), take, take.audio)
    const edit = planScene(scene, take, selected.at(-1)?.edit.endFrame ?? 0)
    selected.push({ scene, take, media: mediaByPath.get(take.output), edit, encoder, browser: settings.browser ? resolve(root, settings.browser) : process.env.CHROME_PATH })
  }
  onProgress?.({ phase: 'assembly' })
  return assemble(selected, output, encoderOptions(project.defaults ?? {}), signal, onProgress)

  async function selectTake(scene, settings) {
    const options = { ...settings }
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
        const saved = await readJson(pointer)
        if (saved?.digest === digest && typeof saved.summary === 'string') {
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
        else if (failure) reject(Object.assign(new TraceframeError(`Scene "${id}": ${failure.message}`, { code: failure.code }), { diagnostics: failure.diagnostics }))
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
  const advice = mergeGraphicsAdvice(chapters.map(chapter => chapter.graphics))
  const marks = selected.flatMap(({ edit }) => edit.marks)
  const captions = selected.flatMap(({ edit }) => edit.captions)
  const lines = selected.flatMap(({ edit }) => edit.lines)
  const choppyScrolls = selected.flatMap(({ edit }) => edit.choppyScrolls)
  const parts = [], metadata = [';FFMETADATA1']
  const frames = selected.at(-1).edit.endFrame
  let cardBrowser, cardExecutable
  try {
    for (const { scene, take, media, browser, encoder, edit } of selected) {
      signal?.throwIfAborted()
      const duration = (edit.endFrame - edit.firstFrame) / fps
      const report = at => onProgress && (seconds => onProgress({ phase: 'assembly', scene: scene.id,
        seconds: (at - edit.firstFrame) / fps + seconds, duration }))
      let points
      for (const { kind, from, startFrame, endFrame } of edit.parts) {
        const count = endFrame - startFrame
        const whole = kind === 'take' && from === 0 && count === edit.total
        if (kind === 'card') {
          const png = join(scratch, 'title.png')
          if (!cardBrowser || cardExecutable !== browser) {
            await cardBrowser?.close()
            cardBrowser = await launchDrawingBrowser(browser, signal)
            cardExecutable = browser
          }
          await titleImage(cardBrowser, png, scene, take, signal)
          // A card is drawn rather than decoded from its take, so it is told where the take's chroma samples sit.
          // Takes keep those of Chromium's JPEG frames, but older ones made with FFmpeg 9 do not, and a different codec
          // header would stop the movie copying. Its picture's colours are converted once, then the frame is repeated.
          const chroma = CHROMA_LOCATIONS.indexOf(media.chromaLocation)
          parts.push({ startFrame, endFrame, path: await videoPart(['-f', 'png_pipe', '-framerate', String(fps), '-i', png], count, encoder, report(startFrame),
            ['-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setsar=1,setparams=range=limited:color_primaries=bt709:color_trc=bt709:colorspace=bt709,tpad=stop_mode=clone:stop=' + (count - 1),
              ...(chroma < 0 ? [] : ['-x264-params', 'chromaloc=' + chroma])]) })
        } else if (kind === 'hold') {
          parts.push({ startFrame, endFrame, path: await videoPart(['-ss', String(from / fps), '-i', take.output], count, encoder, report(startFrame),
            ['-vf', 'trim=end_frame=1,tpad=stop_mode=clone:stop_duration=' + count / fps]) })
        } else if (whole && !media.audio && !/[\r\n]/.test(take.output)) {
          // Only a whole take without sound goes into the concat list as it is. A take's sound would delay its
          // pictures there.
          const progress = report(startFrame)
          progress?.(0)
          parts.push({ path: take.output, startFrame, endFrame })
          progress?.(count / fps)
        } else {
          // Copy the take's whole groups of pictures, and encode only the frames between a cut and the nearest one.
          const pieces = whole ? [{ from, to: count, copy: true }]
            : copyPlan(from, from + count, points ??= await probeCopyPoints(take.output, fps, edit.total, signal))
          for (const piece of pieces) {
            const start = startFrame + piece.from - from, length = piece.to - piece.from
            const seek = piece.from ? ['-ss', String(piece.from / fps)] : []
            parts.push({ path: await videoPart([...seek, '-i', take.output], length, piece.copy ? undefined : encoder, report(start)),
              startFrame: start, endFrame: start + length })
          }
        }
      }
      metadata.push('[CHAPTER]', 'TIMEBASE=1/' + fps, 'START=' + edit.firstFrame, 'END=' + edit.endFrame, 'title=' + scene.title.replace(/[\\;#=]/g, '\\$&'))
    }
    await writeFile(join(scratch, 'chapters.txt'), metadata.join('\n') + '\n')
    const movie = join(scratch, 'assembled.mp4')
    const pictures = await joinPictures(parts, { fps, scratch, masterEncoder, signal })
    const sound = audio ? await soundtrack() : []
    await runEncoder(['-v', 'error', ...pictures.inputs, ...sound, '-f', 'ffmetadata', '-i', 'chapters.txt',
      ...(pictures.filters.length ? ['-filter_complex_threads', '1', '-filter_complex', pictures.filters.join(';')] : []),
      '-map', pictures.map, ...(audio ? ['-map', pictures.inputCount + ':a:0', '-c:a', 'aac', '-b:a', '192k'] : []),
      '-map_chapters', String(pictures.inputCount + (audio ? 1 : 0)), ...pictures.codec, '-movflags', '+faststart', movie], {
      cwd: scratch, signal, duration: frames / fps,
      onProgress: onProgress && (seconds => onProgress({ phase: 'export', seconds, duration: frames / fps })),
    })
    const duration = await verifyVideo(movie, { width, height, fps }, audio, signal)
    check(Math.round(duration * fps) === frames, 'Assembled video length differs from the scene timeline.')
    signal?.throwIfAborted()
    await rename(movie, output)
    // The movie's x264 settings, so an assembly that reuses it can copy it too: the project's when it was encoded in
    // full, or else those every take's summary gives, when they are the same. Assumed settings are not passed on.
    const first = selected[0].take
    const declared = selected.every(({ take }) => take.crf != null && take.crf === first.crf && take.encoderPreset != null && take.encoderPreset === first.encoderPreset)
    const encoding = pictures.encoder ?? (declared ? first : undefined)
    return { output, width, height, fps, duration, ...(encoding && { crf: encoding.crf, encoderPreset: encoding.encoderPreset }),
      chapters, ...(advice && { graphics: { advice } }), marks, lines, ...(captions.length && { captions }), lineCount: lines.length,
      ...(choppyScrolls.length && { choppyScrolls }), ...(audio && { audio }) }
  } finally {
    try { await cardBrowser?.close() } finally { await rm(scratch, { recursive: true, force: true }) }
  }

  // Pictures only: encoded, or copied when there is no encoder. Encoded parts keep x264's own time base, which a
  // Traceframe take shares, so they join copied pictures. Parts are counted in frames, since FFmpeg ends a copy
  // limited by time on decoding time, which would let in the next keyframe.
  async function videoPart(input, count, encoder, reportPart, options = []) {
    const name = 'part-' + parts.length + '.mov'
    const video = encoder
      ? [...x264Args(encoder), ...options, '-pix_fmt', 'yuv420p', '-g', String(fps * 2),
          '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709']
      : ['-c:v', 'copy']
    await runEncoder(['-v', 'error', ...input, '-map', '0:v:0', '-frames:v', String(count), ...video, join(scratch, name)],
      { signal, duration: count / fps, onProgress: reportPart })
    return name
  }

  // The movie's sound: for each edit, its take's own where its frames are kept, placed by its timestamps, and silence
  // elsewhere, cut to the exact number of samples. One concat list joins them, so AAC encoder priming occurs only
  // once, every scene keeps its place, and the final encode reads the sound as one input however many scenes there
  // are.
  async function soundtrack() {
    const files = []
    for (const { take, edit } of selected) {
      for (const { kind, from, startFrame, endFrame } of edit.parts) {
        const name = 'sound-' + files.length + '.wav', samples = (endFrame - startFrame) * 48000 / fps
        const source = kind === 'take' && take.audio
          ? [...(from ? ['-ss', String(from / fps)] : []), '-i', take.output, '-map', '0:a:0', '-af', `aresample=async=1:first_pts=0,${STEREO},apad,atrim=end_sample=${samples}`]
          : ['-filter_complex', `anullsrc=r=48000:cl=stereo,atrim=end_sample=${samples}`]
        await runCommand('ffmpeg', ['-v', 'error', ...source, '-c:a', 'pcm_s16le', join(scratch, name)], { signal })
        files.push(`file '${name}'`)
      }
    }
    await writeFile(join(scratch, 'sound.txt'), files.join('\n') + '\n')
    return ['-f', 'concat', '-i', 'sound.txt']
  }
}

// Where a take's video can be split and copied, from each packet's frame number in decoding order. FFmpeg seeks
// from the file's start time.
async function probeCopyPoints(path, fps, total, signal) {
  const { stdout } = await runCommand('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries',
    'format=start_time:packet=pts_time,flags', '-of', 'json=c=1', path], { signal, maxBuffer: Infinity })
  const { format, packets } = JSON.parse(stdout)
  return copyPoints(packets.map(({ pts_time: time, flags }) => {
    const frame = (time - format.start_time) * fps
    return { frame: Math.abs(frame - Math.round(frame)) < 1e-3 ? Math.round(frame) : NaN, key: flags.startsWith('K') }
  }), total)
}

// The concat demuxer copies one codec header into the MP4 and offsets decode timestamps
// in the first stream's time base. Tiny edits can have a different initial delay even
// with identical encoder settings. Compare the actual first packet as well as the header.
async function joinPictures(parts, { fps, scratch, masterEncoder, signal }) {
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
    return { inputs: ['-f', 'concat', '-safe', '0', '-protocol_whitelist', 'file', '-i', 'parts.txt'], inputCount: 1,
      filters: [], map: '0:v:0', codec: ['-c:v', 'copy'] }
  }

  // Decode each part with its own header, and rebuild video timestamps from frame numbers.
  const filters = parts.map((_, i) => `[${i}:v:0]setsar=1,setpts=PTS-STARTPTS[v${i}]`)
  filters.push(parts.map((_, i) => `[v${i}]`).join('') + `concat=n=${parts.length}:v=1:a=0,setpts=N/(${fps}*TB)[video]`)
  return { inputs: parts.flatMap(({ path }) => ['-threads:v', '1', '-i', path]), inputCount: parts.length, filters, map: '[video]',
    encoder: masterEncoder, codec: ['-r', String(fps), ...x264Args(masterEncoder), '-pix_fmt', 'yuv420p', '-colorspace', 'bt709',
      '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv'] }
}
