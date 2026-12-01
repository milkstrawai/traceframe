export const voice = true
const question = 'When does the workshop start?'

export async function ready({ page, signal }) {
  await page.getByRole('textbox', { name: 'Message' }).fill(question, { signal })
}

export default async function ({ page, say, mark, wait, signal }) {
  const send = page.getByRole('button', { name: 'Send', exact: true })
  await say('Our question is ready in the message field.')
  await say('Choose Send to ask the question.', {
    click: send, on: 'Send',
    async during() {
      // Start watching with the Send line so a late reply is marked as soon as it appears.
      const visible = await page.waitForFunction(expected => {
        const row = document.querySelector('#replies li')
        return row?.textContent === expected && row.checkVisibility({ visibilityProperty: true })
      }, `Reply 1: ${question}`, { signal })
      mark('reply visible')
      await visible.dispose()
    },
  })
  await say('The first reply repeats our question below the form.')
  await wait(1.5)
}
