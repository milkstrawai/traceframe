import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { chromium } from 'playwright'

const root = new URL('../', import.meta.url)
const read = path => readFile(new URL(path, root), 'utf8')

test('the transparent README logo stays legible on light and dark pages in either system theme', async t => {
  const header = (await read('README.md')).split('</p>')[0] + '</p>'
  const { files } = JSON.parse(await read('package.json'))
  const browser = await chromium.launch()
  t.after(() => browser.close())
  // Some hosts leave the image on the system theme even when the page uses the opposite one.
  const page = await browser.newPage({ javaScriptEnabled: false })
  await page.route('**/*', async route => {
    const file = new URL(route.request().url()).pathname.slice(1)
    if (!files.includes(file)) return route.abort()
    await route.fulfill({ contentType: 'image/svg+xml', body: await read(file) })
  })
  for (const system of ['light', 'dark']) {
    await page.emulateMedia({ colorScheme: system })
    await page.setContent(`<base href="https://readme.test/">${header}`)
    const logo = page.locator('img')
    await logo.evaluate(img => img.decode())
    const png = await logo.screenshot({ omitBackground: true })
    const { alpha, samples } = await page.evaluate(async base64 => {
      const image = new Image()
      image.src = 'data:image/png;base64,' + base64
      await image.decode()
      const ctx = document.createElement('canvas').getContext('2d')
      ctx.filter = 'grayscale(1)'
      ctx.drawImage(image, 0, 0, 256, 72)
      const alpha = ctx.getImageData(8, 36, 1, 1).data[3]
      // Compare the darkest and lightest tenths of each text region, excluding the orange icon.
      function range(x, y, width, height) {
        const { data } = ctx.getImageData(x, y, width, height)
        const shades = data.filter((_, i) => i % 4 === 0).sort()
        const tenth = Math.floor(shades.length / 10)
        return shades.at(-tenth) - shades[tenth]
      }
      const samples = ['white', '#0d1117', '#202830', '#1a1a1a'].map(background => {
        ctx.fillStyle = background
        ctx.fillRect(0, 0, 256, 72)
        ctx.drawImage(image, 0, 0, 256, 72)
        return { background, wordmark: range(84, 21, 138, 16), credit: range(164, 50, 76, 14) }
      })
      return { alpha, samples }
    }, png.toString('base64'))
    assert.equal(alpha, 0, `Opaque logo background in ${system} mode`)
    for (const { background, wordmark, credit } of samples) {
      assert.ok(wordmark > 150 && credit > 130, `Low logo contrast on ${background} with a ${system} system theme`)
    }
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
