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
  await say('Anyone in the workspace can open it.')
  await wait(1.2)
}
