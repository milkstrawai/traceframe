import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { chromium } from 'playwright'

const root = new URL('../', import.meta.url)
const read = path => readFile(new URL(path, root), 'utf8')

test('the README wordmark stays legible when the page and system themes disagree', async t => {
  const header = (await read('README.md')).split('</p>')[0] + '</p>'
  const { files } = JSON.parse(await read('package.json'))
  const browser = await chromium.launch()
  t.after(() => browser.close())
  // GitHub's script may never override the image the browser initially selects.
  const page = await browser.newPage({ javaScriptEnabled: false })
  await page.route('**/*', async route => {
    const file = new URL(route.request().url()).pathname.slice(1)
    if (!files.includes(file)) return route.abort()
    await route.fulfill({ contentType: 'image/svg+xml', body: await read(file) })
  })
  for (const [system, theme, background] of [['dark', 'light', 'white'], ['light', 'dark', '#0d1117']]) {
    await page.emulateMedia({ colorScheme: system })
    await page.setContent(`<base href="https://readme.test/"><style>html { color-scheme: ${theme}; background: ${background} }</style>${header}`)
    const logo = page.locator('img')
    await logo.evaluate(img => img.decode())
    const png = await logo.screenshot()
    const brightnessRange = await page.evaluate(async base64 => {
      const image = new Image()
      image.src = 'data:image/png;base64,' + base64
      await image.decode()
      const ctx = document.createElement('canvas').getContext('2d')
      ctx.filter = 'grayscale(1)'
      ctx.drawImage(image, 0, 0, 256, 72)
      // Compare the darkest and lightest tenths of the wordmark, excluding the icon and credit.
      const { data } = ctx.getImageData(84, 21, 138, 16)
      const shades = data.filter((_, i) => i % 4 === 0).sort()
      const tenth = Math.floor(shades.length / 10)
      return shades.at(-tenth) - shades[tenth]
    }, png.toString('base64'))
    assert.ok(brightnessRange > 150, `Low wordmark contrast on a ${theme} page with a ${system} system theme`)
  }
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
