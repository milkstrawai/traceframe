import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

import { CURSOR_HOTSPOT, WIDE_CURSOR, WIDE_HOTSPOT } from '../src/cursor.mjs'

const assets = fileURLToPath(new URL('../src/assets/', import.meta.url))
const browser = await chromium.launch()

try {
  for (const name of ['cursor', 'cursor-wide', 'click-pulse']) {
    const source = name === 'cursor-wide' ? 'cursor' : name
    let svg = await readFile(`${assets}${source}.svg`, 'utf8')
    if (name === 'cursor-wide') {
      const { x, y } = CURSOR_HOTSPOT
      svg = svg.replace('<path', `<g transform="translate(${WIDE_HOTSPOT.x} ${WIDE_HOTSPOT.y}) scale(${WIDE_CURSOR}) translate(-${x} -${y})"><path`)
        .replace('</svg>', '</g></svg>').replace('stroke-width="1.5"', 'stroke-width="1.8"')
    }
    const width = Number(svg.match(/width="(\d+)"/)[1])
    const height = Number(svg.match(/height="(\d+)"/)[1])
    for (const scale of [1, 2]) {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale })
      await page.setContent(`<style>html, body { margin: 0; background: transparent } svg { display: block }</style>${svg}`)
      await writeFile(`${assets}${name}-${scale}x.png`, await page.screenshot({ omitBackground: true }))
      await page.close()
    }
  }
} finally {
  await browser.close()
}
