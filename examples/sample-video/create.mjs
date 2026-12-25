export const voice = true
export const initialPointer = { x: 760, y: 545 }

export async function ready({ page }) {
  await page.getByRole('heading', { name: 'Reports', exact: true }).waitFor()
  await page.evaluate(() => document.fonts.ready)
}

export default async function ({ page, hover, say, move, mark, wait, press, type }) {
  const name = page.getByRole('textbox', { name: 'Name' })
  const month = page.getByRole('radio', { name: '30 days' })

  await wait(0.23)
  await say('Which team’s sign-ups grew fastest?')
  await say('To find out, choose New report.', {
    click: page.getByRole('button', { name: 'New report' }), on: 'New report', caption: 'top',
  })
  const dialog = page.getByRole('dialog')
  await say('Call it Monthly sign-ups.', {
    focus: dialog, caption: 'bottom',
    captionText: 'Call it “Monthly sign-ups”.',
    async during() {
      await hover(name, { duration: 0.54 })
      await wait(0.09)
      await type(name, 'Monthly sign-ups', { delay: 69 })
    },
  })
  await say('Set the period to thirty days.', {
    captionText: 'Set the period to 30 days.',
    focus: dialog, caption: 'bottom', click: month, on: 'thirty days',
  })
  await say('Then press Enter.', {
    cues: [{ on: 'Enter', run: () => press('Enter') }],
  })
  await wait(0.22)
  mark('building')
  await page.getByRole('heading', { name: 'Daily sign-ups' }).waitFor()
  mark('ready')
  await wait(0.55)
  const stat = page.locator('.stat').filter({ hasText: 'Sign-ups' })
  await say('Overall, sign-ups rose twelve percent.', {
    captionText: 'Overall, sign-ups rose 12%.',
    focus: stat, caption: 'bottom',
    during: () => hover(stat, { duration: 0.72 }),
  })
  await wait(0.56)
  await move({ x: 280, y: 155 }, { duration: 0.66 })
}
