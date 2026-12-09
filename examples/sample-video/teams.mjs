export const voice = true
// In the left page margin, level with the Platform card once the first scroll ends. Cards never pass under it while
// the page scrolls, and the pointer reaches the card and leaves it again without crossing another one.
const margin = { x: 266, y: 154 }
export const initialPointer = margin

export async function ready({ page }) {
  await page.evaluate(() => window.sample.showReport())
  await page.evaluate(() => document.fonts.ready)
}

export default async function ({ page, hover, move, scroll, say, wait }) {
  const platform = page.getByRole('article', { name: 'Platform' })
  const sources = page.getByRole('table', { name: 'Sources' })
  await say('Further down, each team has its own numbers.', () =>
    scroll(page.getByRole('heading', { name: 'By team' }), { block: 'start', duration: 1.6 }))
  await say('Platform grew the most, up thirty-one percent.', {
    captionText: 'Platform grew the most, up 31%.',
    during: () => hover(platform, { duration: 0.9 }),
    avoid: platform,
  })
  // The table already fills the lower part of the view as this line starts, so the caption goes to the top.
  await say('The table shows where people found us.', {
    avoid: sources,
    async during() {
      await move(margin, { duration: 0.7 })
      await scroll(sources, { block: 'end', duration: 1.4 })
    },
  })
  await wait(1)
}
