export const voice = true
export const initialPointer = { x: 760, y: 545 }

export async function ready({ page }) {
  await page.getByRole('heading', { name: 'Reports', exact: true }).waitFor()
  await page.evaluate(() => document.fonts.ready)
}

export default async function ({ page, click, hover, say, move, mark, wait }) {
  const button = name => page.getByRole('button', { name, exact: true })
  const name = page.getByRole('textbox', { name: 'Name' })
  const month = page.getByRole('radio', { name: '30 days' })
  const press = (on, target) => ({ on, hover: target, run: () => click(target, { dwell: 0 }) })

  await say('Which team’s sign-ups grew fastest?')
  await say('To find out, choose New report.', { click: button('New report'), on: 'New report' })
  await say('Name it Monthly sign-ups.', {
    captionText: 'Name it “Monthly sign-ups”.',
    async during() {
      await hover(name)
      await wait(0.18)
      await name.pressSequentially('Monthly sign-ups', { delay: 60 })
    },
  })
  await say('Choose thirty days, then click Create.', {
    captionText: 'Choose 30 days, then click Create.',
    cues: [press('thirty days', month), press('Create', button('Create'))],
  })
  await wait(0.5)
  mark('building')
  await page.getByRole('heading', { name: 'Daily sign-ups' }).waitFor()
  mark('ready')
  await wait(0.38)
  const stat = page.locator('.stat').filter({ hasText: 'Sign-ups' })
  await say('Overall, sign-ups rose twelve percent.', {
    captionText: 'Up 12% overall.',
    avoid: stat,
    during: () => hover(stat, { duration: 0.72 }),
  })
  await move({ x: 1242, y: 156 }, { duration: 0.92 })
  await wait(0.18)
}
