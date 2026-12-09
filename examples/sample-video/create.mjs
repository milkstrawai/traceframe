export const voice = true
export const initialPointer = { x: 760, y: 560 }

export async function ready({ page }) {
  await page.getByRole('heading', { name: 'Reports', exact: true }).waitFor()
  await page.evaluate(() => document.fonts.ready)
}

export default async function ({ page, click, hover, say, mark, wait }) {
  const name = page.getByRole('textbox', { name: 'Name' })
  await say('Here are the saved reports for our workspace.', () => hover(page.getByRole('article', { name: 'Trial conversions' }), { duration: 1.2 }))
  await say('Choose New report to make one.', { click: page.getByRole('button', { name: 'New report' }), on: 'New report' })
  await say('Give it a name, and count the last thirty days.', async () => {
    await click(name)
    await name.pressSequentially('Monthly sign-ups', { delay: 55 })
    await click(page.getByRole('radio', { name: '30 days' }))
  })
  await say('Then press Create.', { click: page.getByRole('button', { name: 'Create' }), on: 'Create' })
  // The report takes a few seconds to build. The scene cuts from here to the finished report.
  mark('building')
  await page.getByRole('heading', { name: 'Daily sign-ups' }).waitFor()
  mark('ready')
  await wait(0.5)
  await say('The chart shows sign-ups for each day.', { avoid: page.getByRole('figure', { name: 'Daily sign-ups chart' }) })
  await wait(1.4)
}
