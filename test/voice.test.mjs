import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import { PHONON_VERSION } from '../src/voice.mjs'

test('voice asks for the phonon-tts version it is tested with, as both installation guides do', async () => {
  const { devDependencies } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(PHONON_VERSION, devDependencies['phonon-tts'])
  for (const file of ['README.md', 'docs/recording-flows.md']) {
    const guide = await readFile(new URL(`../${file}`, import.meta.url), 'utf8')
    const quoted = [...guide.matchAll(/phonon-tts@(\d+\.\d+\.\d+)/g)]
    assert.ok(quoted.length, file)
    for (const [text, version] of quoted) assert.equal(version, PHONON_VERSION, `${file}: ${text}`)
  }
})
