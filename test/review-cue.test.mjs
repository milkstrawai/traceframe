import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const script = fileURLToPath(new URL('../examples/review-cue.mjs', import.meta.url))

async function pixels(path, args = []) {
  const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', path, ...args, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], { encoding: 'buffer' })
  return stdout
}

test('cue review follows an archived take and extracts frames on either side of an exact tick', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-cue-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const archive = join(directory, 'saved take')
  await mkdir(archive)
  const original = join(directory, 'demo.mp4')
  const saved = join(archive, 'demo.mp4')
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=32x32:r=60', '-t', '5', '-c:v', 'libx264', original])
  await run('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', "nullsrc=s=32x32:r=60,geq=lum='16+mod(N,210)':cb=128:cr=128", '-t', '5', '-c:v', 'libx264', '-crf', '0', saved])
  const summary = join(archive, 'take.json')
  await writeFile(summary, JSON.stringify({ output: original, fps: 60, duration: 5, marks: [{ name: 'transition', at: 4.15 }] }))
  const review = async () => (await run(process.execPath, [script, summary, 'mark', '1'])).stdout.trim()
  const clips = await review()
  for (const [name, index] of [['before.png', 248], ['after.png', 250]]) {
    assert.deepEqual(await pixels(join(clips, name)), await pixels(saved, ['-vf', `select='eq(n,${index})'`]))
  }

  await writeFile(summary, JSON.stringify({ output: '../demo.mp4', fps: 60, duration: 5, marks: [{ name: 'transition', at: 4.15 }] }))
  assert.deepEqual(await pixels(join(await review(), 'after.png')), await pixels(original))
  await rm(original)
  await assert.rejects(review(), /ENOENT/)
})
