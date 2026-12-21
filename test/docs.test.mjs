import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'

const root = new URL('../', import.meta.url)
const read = path => readFile(new URL(path, root), 'utf8')

test('GitHub has a separate static logo for each theme and npm keeps its fallback', async () => {
  const header = (await read('README.md')).split('</picture>')[0]
  const { files } = JSON.parse(await read('package.json'))
  // WebKit can keep the first image when GitHub switches only the SVG fragment after load.
  for (const theme of ['light', 'dark']) {
    const file = `docs/traceframe-${theme}.svg`
    assert.ok(header.includes(`media="(prefers-color-scheme: ${theme})" srcset="${file}"`))
    assert.ok(files.includes(file))
    assert.doesNotMatch(await read(file), /prefers-color-scheme|:target/)
  }
  assert.ok(header.includes('<img src="docs/traceframe.svg"'))
  assert.ok(files.includes('docs/traceframe.svg'))
})

test('installation commands and version references agree with the pinned dependencies', async () => {
  const { dependencies, devDependencies } = JSON.parse(await read('package.json'))
  const phononVersion = devDependencies['phonon-tts']
  const readme = await read('README.md')
  assert.ok(readme.includes(`npx playwright@${dependencies.playwright} install --only-shell chromium`))
  assert.ok(readme.includes(`npx -y -p traceframe -p phonon-tts@${phononVersion} traceframe`))

  const docs = (await readdir(new URL('docs/', root))).filter(file => file.endsWith('.md'))
  for (const file of ['README.md', 'CONTRIBUTING.md', ...docs.map(name => `docs/${name}`)]) {
    const text = await read(file)
    for (const [quote, version] of text.matchAll(/playwright[@ ]v?(\d+\.\d+\.\d+)/gi)) {
      assert.equal(version, dependencies.playwright, `${file}: ${quote}`)
    }
    for (const [quote, version] of text.matchAll(/phonon-tts@(\d+\.\d+\.\d+)/g)) {
      assert.equal(version, phononVersion, `${file}: ${quote}`)
    }
  }
})

test('npx install prompts stay out of redirected recording summaries', async () => {
  const guide = await read('docs/recording-flows.md')
  const commands = guide.replace(/\\\r?\n/g, '').match(/^ *npx .* > \S+\.json\b/gm)
  assert.ok(commands?.length)
  for (const command of commands) assert.match(command.trim(), /^npx (-y|--yes) /)
})
