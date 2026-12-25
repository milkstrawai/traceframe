export const voice = true
export const initialPointer = { x: 760, y: 394 }

export async function ready({ page }) {
  await page.evaluate(() => window.sample.showReport({ platformFirst: true }))
  await page.evaluate(() => document.fonts.ready)
}

export default async function ({ page, say, wait }) {
  const button = name => page.getByRole('button', { name, exact: true })
  await say('To send the report, click Share.', { click: button('Share'), on: 'Share', caption: 'top' })
  await say('Then choose Copy link.', { click: button('Copy link'), on: 'Copy link' })
  await page.getByRole('status').filter({ hasText: 'Link copied' }).waitFor()
  await say('Anyone in the workspace can open the report.', { caption: 'bottom' })
  await wait(1.55)
}
