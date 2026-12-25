export const voice = true
export const initialPointer = { x: 280, y: 155 }

export async function ready({ page }) {
  await page.evaluate(() => window.sample.showReport())
  await page.evaluate(() => document.fonts.ready)
}

export default async function ({ page, drag, scroll, say, wait }) {
  const team = name => page.getByRole('article', { name, exact: true })
  const grip = name => page.getByRole('button', { name: 'Move ' + name })

  await say('How does that break down by team?', () =>
    scroll(page.getByRole('heading', { name: 'By team' }), { block: 'start', duration: 1.45 }))
  await say('Design, twelve percent. Growth, eight percent. Platform, thirty-one percent.', {
    captionText: 'Design +12%, Growth +8%, Platform +31%.',
    cues: ['Design', 'Growth', 'Platform'].map(name => ({ on: name, hover: team(name) })),
  })
  await say('That’s more than double the runner-up, Mobile, at fifteen percent.', {
    captionText: 'Platform grew more than twice as fast as Mobile (+15%).',
    focus: [team('Platform'), team('Mobile')],
    cues: [{ on: 'Mobile', hover: team('Mobile') }],
  })
  await wait(0.62)
  await say('Drag Platform to the front so everyone sees it first.', async () => {
    await drag(grip('Platform'), grip('Design'), { duration: 1.14, dwell: 0.31 })
  })
  await page.locator('.team-grid > article:first-child[aria-label="Platform"]').waitFor({ timeout: 2000 })
  await wait(1.1)
}
