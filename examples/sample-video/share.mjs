export const voice = true
export const initialPointer = { x: 700, y: 520 }

export async function ready({ page }) {
  await page.evaluate(() => window.sample.showReport())
  await page.evaluate(() => document.fonts.ready)
}

export default async function ({ page, say, wait }) {
  await say('Choose Share to send it to the team.', { click: page.getByRole('button', { name: 'Share' }), on: 'Share' })
  await say('Then copy the link.', { click: page.getByRole('button', { name: 'Copy link' }), on: 'copy' })
  await page.getByRole('status').filter({ hasText: 'Link copied' }).waitFor()
  // Captions can't see the toast, so keep this one at the bottom, away from it.
  await say('Anyone in the workspace can open it.', { caption: 'bottom' })
  await wait(1.2)
}
