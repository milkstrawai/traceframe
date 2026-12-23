export const voice = true
export const initialPointer = { x: 1242, y: 156 }

export async function ready({ page }) {
  await page.evaluate(() => window.sample.showReport())
  await page.evaluate(() => document.fonts.ready)
}

export default async function ({ page, scroll, say, wait }) {
  const team = name => page.getByRole('article', { name, exact: true })
  await say('Can you spot the winner?', () =>
    scroll(page.getByRole('heading', { name: 'By team' }), { block: 'start', duration: 1.35 }))
  await say('Design, twelve percent. Growth, eight percent. Platform, thirty-one percent.', {
    captionText: 'Design +12%, Growth +8%, Platform +31%.',
    cues: ['Design', 'Growth', 'Platform'].map(name => ({ on: name, hover: team(name) })),
  })
  await say('Platform leads, ahead of Mobile at fifteen percent.', {
    captionText: 'Platform leads at 31%, ahead of Mobile at 15%.',
    cues: [{ on: 'Mobile', hover: team('Mobile') }],
  })
  await wait(1.1)
}
