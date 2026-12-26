import test, { after, before, describe } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

import { easePoint } from '../src/easing.mjs'
import { createFlowApi, createTrace } from '../src/flow.mjs'
import { createNarration } from '../src/narration.mjs'
import { noise } from './helpers.mjs'

let browser
before(async () => { browser = await chromium.launch() })
after(() => browser.close())

async function withPage(html, run, narration) {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
  try {
    await page.setContent(html)
    await page.mouse.move(20, 20)
    const trace = createTrace({ x: 20, y: 20 })
    const api = createFlowApi({ page, trace, clock: Date.now(), viewport: { width: 800, height: 600 }, narration })
    await run({ page, trace, api })
  } finally {
    await page.close()
  }
}

test('drag moves between locators with the button held and completes a native HTML drop', async () => {
  await withPage(`
    <div draggable="true" style="margin-left:60px;width:120px;height:60px"
      ondragstart="event.dataTransfer.setData('text/plain', 'task')">Task</div>
    <section style="margin:100px;width:200px;height:150px" ondragover="event.preventDefault()"
      ondrop="event.preventDefault(); this.textContent=event.dataTransfer.getData('text/plain')"></section>
  `, async ({ api, trace, page }) => {
    const source = page.getByText('Task'), destination = page.locator('section')
    await api.drag(source, destination, { duration: 0.25, dwell: 0 })
    assert.equal(await destination.textContent(), 'task')
    assert.equal(trace.clicks.length, 0)
    assert.equal(trace.moves.length, 2)
    assert.equal(trace.drags.length, 1)
    const [{ dwellAt, at, releasedAt }] = trace.drags
    assert.ok(dwellAt <= at && at < trace.moves[1].at && releasedAt >= trace.moves[1].at + 0.25)
    const [{ start, end }] = trace.transitions
    assert.ok(start <= trace.moves[0].at && end >= releasedAt)
  })
})

test('drag rejects an invalid destination before scrolling to the source', async () => {
  await withPage('<button style="margin-top:1000px">Task</button>', async ({ api, page, trace }) => {
    await assert.rejects(api.drag(page.getByRole('button'), { x: -1, y: 10 }), { code: 'INVALID_FLOW' })
    assert.equal(await page.evaluate(() => scrollY), 0)
    assert.deepEqual(trace, createTrace(trace.initialPointer))
  })
})

test('drag checks the destination before pressing and can drop at a viewport point', async () => {
  await withPage(`
    <button style="margin:30px" onclick="this.textContent='clicked'" onpointerdown="this.setPointerCapture(event.pointerId)"
      onmousedown="this.dataset.presses = event.detail"
      onpointerup="this.textContent = event.clientX + ',' + event.clientY">Task</button>
    <div id="covered" style="height:50px;pointer-events:none"></div>
    <div id="below" style="margin-top:800px">Off screen</div>
  `, async ({ api, page, trace }) => {
    const task = page.getByRole('button')
    const quick = { duration: 0.05, dwell: 0 }
    await api.hover(task, { duration: 0.02 })
    await assert.rejects(api.drag(task, page.locator('#below'), quick), { code: 'FLOW_TARGET_OUTSIDE_VIEWPORT' })
    await assert.rejects(api.drag(task, page.locator('#covered'), quick), { code: 'FLOW_TARGET_OBSCURED' })
    await assert.rejects(api.drag(task, task, quick), { code: 'INVALID_FLOW' })
    assert.equal(await page.evaluate(() => scrollY), 0)
    assert.equal(await task.textContent(), 'Task')
    await api.drag(task, { x: 450, y: 170 }, quick)
    assert.equal(await task.getAttribute('data-presses'), '1')
    assert.equal(await task.textContent(), '450,170')
    assert.equal(trace.moves.length, 2)
    assert.equal(trace.drags.length, 1)
    assert.deepEqual(trace.moves.at(-1).to, { x: 450, y: 170 })
    assert.equal(trace.moves.at(-1).drag, true)
    await api.click(task, { duration: 0.05, dwell: 0 })
    assert.equal(await task.textContent(), 'clicked')
  })
})

test('dragging a handle does not click the card that captured it or block app actions', async () => {
  await withPage(`
    <article onpointerdown="this.setPointerCapture(event.pointerId)" onclick="this.dataset.open = 'yes'"
      onpointerup="document.querySelector('#save').click()"><button>Move</button></article>
    <button id="save" onclick="this.textContent = 'Saved'">Save</button>
  `, async ({ api, page }) => {
    await api.drag(page.getByText('Move'), { x: 420, y: 280 }, { duration: 0.15, dwell: 0 })
    assert.equal(await page.locator('article').getAttribute('data-open'), null)
    assert.equal(await page.locator('#save').textContent(), 'Saved')
  })
})

test('zoom measures the row before a click removes it and maps a form label into page coordinates', async () => {
  await withPage(`
    <table style="width:600px"><tr><td>Invoice</td>
      <td><button onclick="this.closest('tr').remove()">Delete</button></td></tr></table>
    <iframe style="margin-left:120px;width:420px;height:160px"></iframe>
  `, async ({ page, trace, api }) => {
    const zoom = createFlowApi({ page, trace, clock: Date.now(), viewport: page.viewportSize(), autoZoom: true })
    const row = await page.getByRole('row').boundingBox()
    const quick = { duration: 0.05, dwell: 0 }
    await zoom.click(page.getByRole('button'), quick)
    assert.equal(await page.getByRole('row').count(), 0)
    assert.deepEqual(trace.clicks[0].context, row)

    const frame = page.frames().find(frame => frame.parentFrame())
    await frame.setContent('<label for="email">Email</label><input id="email" style="margin-left:100px">')
    await zoom.click(frame.getByRole('textbox'), quick)
    assert.deepEqual(trace.clicks[1].context, await frame.locator('label').boundingBox())
    await api.click(frame.getByRole('textbox'), quick)
    assert.equal(trace.clicks[2].context, undefined)
    await frame.locator('label').evaluate(label => { label.style.cssText = 'position:absolute;left:-9999px' })
    await zoom.click(frame.getByRole('textbox'), quick)
    assert.equal(trace.clicks[3].context, undefined)
  })
})

test('shortcuts and special clicks drive the page and trace only the requested commands', async () => {
  await withPage(`<button style="margin:80px">Select</button><input>
    <script>
      window.events = []
      document.onkeydown = e => { if (e.ctrlKey && e.key === 'k') events.push('shortcut') }
      document.oncontextmenu = e => { e.preventDefault(); events.push('menu') }
      document.onclick = e => events.push([e.detail, e.shiftKey])
      document.ondblclick = () => events.push('open')
    </script>`, async ({ api, trace, page }) => {
    const target = page.getByRole('button')
    const quick = { duration: 0.01, dwell: 0 }
    await page.locator('input').fill('example')
    await api.press('Control+k')
    await api.click(target, { ...quick, button: 'right' })
    await api.click(target, { ...quick, modifiers: ['Shift'], zoom: false })
    await api.click(target, { ...quick, clickCount: 2 })
    assert.deepEqual(await page.evaluate(() => events), ['shortcut', 'menu', [1, true], [1, false], [2, false], 'open'])
    assert.deepEqual(trace.badges.map(b => b.keys), [['Ctrl', 'K'], ['Right-click'], ['Shift', 'Click'], ['Double-click']])
    assert.equal(trace.clicks.length, 4)
    const [, single, a, b] = trace.clicks
    assert.ok(a.releasedAt < b.at && b.releasedAt > b.at)
    assert.equal(trace.badges.at(-1).at, a.at)
    assert.ok(trace.transitions[0].start <= single.at && trace.transitions[0].end >= single.releasedAt)
  })
})

test('type records one time per visible character without storing text or displaying keys', async () => {
  await withPage('<textarea></textarea><input type="password"><div contenteditable></div>', async ({ api, page, trace }) => {
    const field = page.locator('textarea')
    const text = 'Aéع👋🏽e\u0301\r\n'
    await api.type(field, text, { delay: 50 })
    assert.equal(await field.inputValue(), text.replace('\r\n', '\n'))
    assert.equal(trace.typing.length, 6)
    assert.ok(trace.typing.every(Number.isFinite))
    assert.deepEqual(trace.badges, [])
    assert.ok(!JSON.stringify(trace).includes('Aéع'))

    await api.type(page.locator('input'), 'demo')
    await api.type(page.locator('div'), 'instant', { delay: 0 })
    assert.equal(await page.locator('input').inputValue(), 'demo')
    assert.equal(await page.locator('div').textContent(), 'instant')
    assert.equal(trace.typing.length, 6)
  })
})

test('type waits for a visible editor and spaces out rapid taps', async () => {
  await withPage(`<dialog><div role="textbox" tabindex="0" style="width:10em;height:2em"
    onkeydown="this.textContent+=event.key"></div></dialog><p contenteditable></p>`, async ({ api, page, trace }) => {
    await page.evaluate(() => setTimeout(() => document.querySelector('dialog').showModal(), 200))
    await api.type(page.getByRole('textbox', { includeHidden: true }), 'hi')
    assert.equal(await page.getByRole('textbox').textContent(), 'hi')
    assert.equal(trace.typing.length, 2)
    await page.locator('dialog').evaluate(node => node.close())
    await api.type(page.locator('p'), 'quick typing', { delay: 1 })
    assert.equal(await page.locator('p').textContent(), 'quick typing')
    assert.ok(trace.typing.length > 2)
    assert.ok(trace.typing.every((at, i) => !i || Math.round((at - trace.typing[i - 1]) * 1000) >= 40))
  })
})

test('type keeps a complete character in its field when the page moves focus', async () => {
  await withPage('<input type=password oninput="this.nextElementSibling.focus()"><input>', async ({ api, page, trace }) => {
    const fields = page.locator('input')
    await assert.rejects(api.type(fields.first(), '👋🏽b'), { code: 'FLOW_TARGET_MOVED' })
    assert.equal(await fields.first().inputValue(), '👋🏽')
    assert.equal(await fields.last().inputValue(), '')
    assert.deepEqual(trace.typing, [])
  })
})

test('type stops if the flow switches tabs between characters', async () => {
  await withPage('<input>', async ({ page, trace }) => {
    const other = await browser.newPage()
    try {
      await other.setContent('<input>')
      await other.locator('input').focus()
      const api = createFlowApi({ page, trace, clock: Date.now(), viewport: page.viewportSize(), switchTo: async next => next })
      const type = page.keyboard.type.bind(page.keyboard)
      page.keyboard.type = async key => {
        await type(key)
        await api.switchPage(other)
      }
      await assert.rejects(api.type(page.locator('input'), 'ab'), { code: 'INVALID_FLOW' })
      assert.equal(await page.locator('input').inputValue(), 'a')
      assert.equal(await other.locator('input').inputValue(), '')
    } finally {
      await other.close()
    }
  })
})

test('type keeps revealed passwords and keys redirected to passwords silent', async () => {
  await withPage(`<input type=password onfocus="this.type='text'"><input autocomplete="current-password">
    <input onkeydown="this.nextElementSibling.focus()"><input type=password>`, async ({ api, page, trace }) => {
    const fields = page.locator('input')
    await api.type(fields.first(), 'demo')
    await api.type(fields.nth(1), 'demo')
    await assert.rejects(api.type(fields.nth(2), 'ab'), { code: 'FLOW_TARGET_MOVED' })
    assert.deepEqual(trace.typing, [])
  })
})

test('type follows scripted keys when an editor handles the edit itself', async () => {
  await withPage(`<div contenteditable onbeforeinput="event.preventDefault(); this.textContent+=event.data"></div>`, async ({ api, page, trace }) => {
    const field = page.locator('div')
    await api.type(field, 'hi')
    assert.equal(await field.textContent(), 'hi')
    assert.equal(trace.typing.length, 2)
  })
})

test('type can submit a form on the last key and stops if more text remains', async () => {
  await withPage('', async ({ api, page }) => {
    await page.route('https://example.test/**', route => route.fulfill({
      contentType: 'text/html', body: '<form action="/done"><input name="q"></form>',
    }))
    const field = page.locator('input')
    await page.goto('https://example.test/')
    await api.type(field, 'hi\r\n')
    await page.waitForURL('https://example.test/done?q=hi')
    await assert.rejects(api.type(field, 'go\nmore'), { code: 'FLOW_TARGET_MOVED' })
    await page.waitForURL('https://example.test/done?q=go')
    assert.equal(await field.inputValue(), '')
  })
})

test('a trailing plus is the shortcut key with the platform modifier', async () => {
  await withPage('<body onkeydown="if(event.ctrlKey || event.metaKey) document.title=event.key">', async ({ api, page, trace }) => {
    await api.press('ControlOrMeta++')
    assert.equal(await page.title(), '+')
    assert.deepEqual(trace.badges[0].keys, [process.platform === 'darwin' ? 'Cmd' : 'Ctrl', '+'])
  })
})

test('letter shortcuts use Shift to select the case sent to the page', async () => {
  await withPage('<body onkeydown="if(event.ctrlKey) document.title=event.key">', async ({ api, page }) => {
    await api.press('Control+K')
    assert.equal(await page.title(), 'k')
    await api.press('Control+Shift+p')
    assert.equal(await page.title(), 'P')
  })
})

test('a double-click stops if the first click uncovers a different control and releases modifiers', async () => {
  await withPage(`<button onclick="this.remove()">Remove</button><button onclick="document.title=event.shiftKey">Save</button>`,
    async ({ api, trace, page }) => {
      await assert.rejects(api.click(page.getByText('Remove'), { clickCount: 2, modifiers: ['Shift'], dwell: 0 }), { code: 'FLOW_TARGET_MOVED' })
      assert.equal(trace.clicks.length, 1)
      assert.equal(await page.title(), '')
      await page.getByText('Save').click()
      assert.equal(await page.title(), 'false')
    })
})

test('a modifier or first click cannot redirect a press to a new control in the row', async () => {
  await withPage(`<div style="position:relative;height:50px" onclick="reveal()">
    <button hidden style="position:absolute;inset:0" onclick="document.title='wrong'">Delete</button></div>
    <script>
      function reveal() { document.querySelector('button').hidden = false }
      document.onkeydown = reveal
    </script>`, async ({ page, api }) => {
    for (const options of [{ modifiers: ['Shift'] }, { clickCount: 2 }]) {
      await page.locator('button').evaluate(button => button.hidden = true)
      await assert.rejects(api.click(page.locator('div'), { ...options, duration: 0.02, dwell: 0 }), { code: 'FLOW_TARGET_OBSCURED' })
      assert.equal(await page.title(), '')
    }
  })
})

test('a control can disable itself between the two presses', async () => {
  await withPage('<button onclick="this.disabled=true">Save</button>', async ({ page, api, trace }) => {
    await assert.rejects(api.click(page.locator('button'), { clickCount: 2, zoom: false, duration: 0.01, dwell: 0 }), { code: 'FLOW_TARGET_DISABLED' })
    assert.equal(trace.clicks.length, 1)
    assert.deepEqual(trace.transitions, [{ start: trace.clicks[0].dwellAt, end: trace.clicks[0].releasedAt }])
  })
})

test('an outer landmark cannot hide a change of receiver inside a row', async () => {
  await withPage(`<main role="main"><div style="height:50px"><span style="display:none;height:100%">Delete</span></div></main>
    <script>
      const child = document.querySelector('span')
      child.addEventListener('click', () => document.title = 'wrong')
      document.onkeydown = () => child.style.display = 'block'
    </script>`, async ({ page, api }) => {
    await assert.rejects(api.click(page.locator('div'), { modifiers: ['Shift'], dwell: 0 }), { code: 'FLOW_TARGET_OBSCURED' })
    assert.equal(await page.title(), '')
  })
})

test('modifier and double-clicks tolerate a button repainting its label', async () => {
  await withPage(`<button style="margin:60px;width:100px;height:50px"><span role="img">Run</span></button>
    <script>
      const button = document.querySelector('button')
      function repaint() { button.innerHTML = '<span role="img">Run</span>' }
      document.onkeydown = repaint
      button.onclick = e => { document.title += e.detail; repaint() }
    </script>`, async ({ page, api }) => {
    const button = page.locator('button')
    await api.click(button, { modifiers: ['Shift'], duration: 0.02, dwell: 0 })
    await api.click(button, { clickCount: 2, dwell: 0 })
    assert.equal(await page.title(), '112')
  })
})

test('a custom button can repaint its shadow label between presses', async () => {
  await withPage(`<x-button role="button" style="display:block;margin:50px;width:100px;height:50px"></x-button>
    <script>
      const button = document.querySelector('x-button')
      const root = button.attachShadow({mode:'open'})
      function paint() { root.innerHTML = '<span style="display:block;height:100%">Run</span>' }
      paint()
      button.addEventListener('click', e => { document.title += e.detail; paint() })
    </script>`, async ({ page, api }) => {
    await api.click(page.getByRole('button'), { clickCount: 2, duration: 0.02, dwell: 0 })
    assert.equal(await page.title(), '12')
  })
})

test('a double-click stops if a shadow host replaces the button inside it', async () => {
  await withPage(`<div style="width:200px;height:50px"></div>
    <script>
      const root = document.querySelector('div').attachShadow({mode:'open'})
      root.innerHTML = '<style>button{width:100%;height:100%}</style><button>Run</button>'
      root.addEventListener('click', e => {
        document.title = e.target.textContent
        e.target.outerHTML = '<button>Delete</button>'
      })
    </script>`, async ({ page, api, trace }) => {
    await assert.rejects(api.click(page.locator('div'), { clickCount: 2, dwell: 0 }), { code: 'FLOW_TARGET_OBSCURED' })
    assert.equal(await page.title(), 'Run')
    assert.equal(trace.clicks.length, 1)
  })
})

test('a second press cannot follow the pointer to another control or page', async () => {
  await withPage('<button>Run</button>', async ({ page, trace }) => {
    const other = await browser.newPage()
    try {
      const api = createFlowApi({ page, trace, clock: Date.now(), viewport: page.viewportSize(), switchTo: async next => next })
      const up = page.mouse.up.bind(page.mouse)
      for (const code of ['FLOW_TARGET_MOVED', 'INVALID_FLOW']) {
        // Run the concurrent action at a deterministic point between the two presses.
        page.mouse.up = async options => {
          await up(options)
          if (code === 'FLOW_TARGET_MOVED') await api.move({ x: 200, y: 100 }, { duration: 0.01 })
          else await api.switchPage(other)
        }
        await assert.rejects(api.click(page.locator('button'), { clickCount: 2, duration: 0.02, dwell: 0 }), { code })
      }
      assert.equal(trace.clicks.length, 2)
    } finally {
      await other.close()
    }
  })
})

test('a failed action cancels the second press of a narrated double-click', async () => {
  const narration = createNarration({ rate: 8000, speak: async () => noise(8000, 0, 0.2) })
  await withPage('<button onclick="document.title=event.detail; console.log(event.detail)">Run</button>', async ({ page, api }) => {
    await assert.rejects(api.say('Run.', {
      click: page.locator('button'), clickCount: 2, on: 'Run', dwell: 0,
      during: async () => {
        await page.waitForEvent('console')
        throw new Error('failed after the first click')
      },
    }), /failed after the first click/)
    await api.wait(0.3)
    assert.equal(await page.title(), '1')
  }, narration)
})

test('a word-timed click supports modifiers and keeps the shot wide when requested', async () => {
  const narration = createNarration({ rate: 8000, speak: async () => noise(8000, 0, 0.2) })
  await withPage('<button onclick="document.title=event.shiftKey">Select</button>', async ({ page, api, trace }) => {
    await api.say('Select.', { click: page.locator('button'), on: 'Select', modifiers: ['Shift'], dwell: 0, zoom: false })
    assert.equal(await page.title(), 'true')
    assert.equal(narration.lines[0].click.at, trace.badges[0].at)
    assert.equal(trace.transitions.length, 1)
  }, narration)
})

test('a wide cell aims at the visible label, including when the pointer is already in whitespace', async () => {
  await withPage(`<div style="text-align:right;width:680px"><i hidden>Hidden</i><span>Revenue</span></div>
    <div style="width:680px"><button onclick="document.title='wrong'">Nested</button></div>`,
  async ({ page, api, trace }) => {
    const cell = page.locator('div').first()
    const label = await page.locator('span').boundingBox()
    await api.hover(cell, { duration: 0.02 })
    await api.click(cell, { dwell: 0 })
    assert.equal(trace.moves.length, 1)
    assert.ok(Math.abs(trace.clicks[0].point.x - (label.x + label.width / 2)) < 1)
    await api.click(page.locator('div').last(), { duration: 0.02, dwell: 0 })
    assert.equal(await page.title(), '')
  })
})

test('text aiming respects ellipses, clipping panels and nested controls', async () => {
  await withPage(`<style>section { width:500px; height:40px; margin:40px }</style>
    <section><span style="display:block;width:70px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis"><span>A very long account name</span></span></section>
    <div style="width:360px;overflow:hidden"><section style="text-align:right">Revenue</section></div>
    <section><label for="box">Subscribe</label></section><input id="box" type="checkbox">
    <section><span role="switch" tabindex="0" onclick="document.title='wrong'">Toggle</span></section>
    <section style="font:24px/1 sans-serif;white-space:pre-wrap;text-align:right">
      <span style="position:absolute;left:60px;overflow:hidden;width:1px;height:1px">Hidden</span>  Revenue</section>`,
  async ({ page, api, trace }) => {
    const rows = page.locator('section')
    for (const row of await rows.all()) await api.click(row, { duration: 0.01, dwell: 0 })
    const label = await page.locator('span').first().boundingBox()
    assert.ok(Math.abs(trace.clicks[0].point.x - (label.x + label.width / 2)) < 1)
    assert.ok(trace.clicks.at(-1).point.x > 450)
    assert.equal(await page.locator('#box').isChecked(), false)
    assert.equal(await page.title(), '')
  })
})

test('text aiming leaves charts, editable paragraphs and a center column alone', async () => {
  await withPage(`<style>body { padding-top:40px } svg,section,p {display:block;width:640px;height:80px;margin:10px}</style>
    <svg><text x="20" y="30">First</text><rect x="300" width="40" height="80"/></svg>
    <section style="display:flex;justify-content:space-between;align-items:center"><span>Left</span><span>Middle</span><span>Right</span></section>
    <div contenteditable><p>Hello world</p></div>
    <section style="text-align:right"><span style="display:contents">Revenue</span></section>`, async ({ page, api, trace }) => {
    for (const target of await page.locator('svg, section, p').all()) await api.hover(target, { duration: 0.01 })
    assert.deepEqual(trace.moves.slice(0, 3).map(m => m.to.x), [338, 338, 338])
    assert.ok(trace.moves[3].to.x > 600)
    assert.ok(trace.moves[3].to.y < (await page.locator('section').last().boundingBox()).y + 20)
  })
})

test('one spoken list points to three columns without clicking and can animate on the same words', async () => {
  const rate = 8000
  const narration = createNarration({ rate, speak: async () => noise(rate, 0.03, 0.18, 0.18, 0.15, 0.17, 0.24) })
  const table = '<table style="width:100%;margin-top:100px"><tr><th>A</th><th>B</th><th>C</th></tr></table>'
  await withPage(table, async ({ page, trace, api }) => {
    const headers = page.getByRole('columnheader')
    const cues = ['A', 'B', 'C'].map((on, i) => ({
      on, hover: headers.nth(i), run: () => headers.nth(i).evaluate(el => el.classList.add('revealed')),
    }))
    await api.say('A, B, C.', { cues })
    assert.deepEqual(await page.locator('.revealed').allTextContents(), ['A', 'B', 'C'])
    assert.equal(await page.locator('th:hover').textContent(), 'C')
    assert.equal(trace.clicks.length, 0)
    assert.equal(trace.moves.length, 3)
    const [line] = narration.lines
    for (const [i, offset] of [0.03, 0.39, 0.71].entries()) {
      const move = trace.moves[i]
      const box = await headers.nth(i).boundingBox()
      assert.ok(Math.abs(move.to.x - (box.x + box.width / 2)) < 1)
      assert.ok(Math.abs(move.at + move.duration - line.start - offset) < 0.2, `column ${i} missed its word`)
      if (i) assert.ok(move.at >= trace.moves[i - 1].at + trace.moves[i - 1].duration - 0.002)
    }
  }, narration)
})

test('a transition on a hover cue can remove the target after arrival', async () => {
  const narration = createNarration({ rate: 8000, speak: async () => noise(8000, 0, 0.2) })
  await withPage('<button style="margin:200px">Next</button>', async ({ page, api }) => {
    page.setDefaultTimeout(1500)
    const button = page.getByRole('button')
    await api.say('Next.', { cues: [{ on: 'Next', hover: button, run: () => button.evaluate(el => el.remove()) }] })
    assert.equal(await button.count(), 0)
  }, narration)
})

test('a failed cue stops a travelling pointer before a recovery click', { timeout: 10_000 }, async () => {
  const narration = createNarration({ rate: 8000, speak: async () => noise(8000, 0, 0.2, 0.3, 0.3) })
  const html = `<button style="width:100px;height:60px">Recover</button>
    <button style="margin-left:450px;width:150px;height:60px">Next</button>
    <script>document.onclick = e => document.title = e.target.textContent</script>`
  await withPage(html, async ({ page, trace, api }) => {
    const moving = page.evaluate(() => new Promise(resolve => document.addEventListener('mousemove', () => resolve(), { once: true })))
    await assert.rejects(api.say('First, next.', { cues: [
      { on: 'First', run: async () => { await moving; throw new Error('transition failed') } },
      { on: 'next', hover: page.getByText('Next') },
    ] }), /transition failed/)
    await api.click(page.getByText('Recover'))
    assert.equal(await page.title(), 'Recover')
    const [interrupted, recovery] = trace.moves
    assert.ok(interrupted.progress > 0 && interrupted.progress < 1)
    assert.deepEqual(recovery.from, easePoint(interrupted.from, interrupted.to, interrupted.progress))
  }, narration)
})

// These mostly wait for a page to scroll and settle, so run a few at once, each on its own page. The spoken cues above
// and the tests after this group depend on timing to a fraction of a second, so they stay on their own.
describe('flow helpers on a page', { concurrency: 4 }, () => {

for (const action of ['hover', 'click', 'scroll']) {
  test(`${action} releases replaced targets and temporary iframe handles`, { timeout: 30_000 }, async () => {
    await withPage('<iframe style="display:block;margin-top:1200px;width:400px;height:200px"></iframe>', async ({ page, api }) => {
      const frame = page.frames().find(frame => frame.parentFrame())
      await frame.setContent(`
        <div id="panel" style="height:100px;overflow:auto"><button style="margin-top:600px">Save</button></div>
        <script>
          window.targets = [new WeakRef(document.querySelector('button'))]
          panel.addEventListener('scroll', () => {
            const button = document.querySelector('button')
            const replacement = button.cloneNode(true)
            targets.push(new WeakRef(replacement))
            button.replaceWith(replacement)
          }, { once: true })
        </script>
      `)
      await api[action](frame.getByRole('button'), { duration: 0.01, dwell: 0 })
      await frame.evaluate(() => document.querySelector('button').remove())
      // Let Chromium finish the rendering lifecycle for the removed nodes before collecting them.
      await page.evaluate(() => new Promise(requestAnimationFrame))
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('HeapProfiler.collectGarbage')
      assert.deepEqual(await frame.evaluate(() => targets.map(ref => Boolean(ref.deref()))), [false, false])
      await page.evaluate(() => {
        const iframe = document.querySelector('iframe')
        window.removedFrame = new WeakRef(iframe)
        iframe.remove()
      })
      await page.evaluate(() => new Promise(requestAnimationFrame))
      await cdp.send('HeapProfiler.collectGarbage')
      assert.equal(await page.evaluate(() => Boolean(removedFrame.deref())), false)
    })
  })
}

test('a failed click releases its target', { timeout: 30_000 }, async () => {
  await withPage('<button>Save</button><div style="position:fixed;inset:0"></div>', async ({ page, api }) => {
    await assert.rejects(api.click(page.getByRole('button'), { duration: 0.01, dwell: 0 }), { code: 'FLOW_TARGET_OBSCURED' })
    await page.evaluate(() => {
      const button = document.querySelector('button')
      window.target = new WeakRef(button)
      button.remove()
    })
    await page.evaluate(() => new Promise(requestAnimationFrame))
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('HeapProfiler.collectGarbage')
    assert.equal(await page.evaluate(() => Boolean(target.deref())), false)
  })
})

test('clicks visible targets in offset iframes and open shadow roots', { timeout: 30_000 }, async () => {
  await withPage(`
    <iframe style="position:absolute;left:300px;top:200px;width:220px;height:100px" srcdoc="<button onclick='this.textContent = &quot;Frame clicked&quot;'>Frame action</button>"></iframe>
    <div id="host"></div>
    <script>
      const root = document.querySelector('#host').attachShadow({ mode: 'open' })
      root.innerHTML = '<button onclick="this.textContent = \\'Shadow clicked\\'">Shadow action</button>'
    </script>
  `, async ({ page, trace, api }) => {
    const frameButton = page.frameLocator('iframe').getByRole('button', { name: 'Frame action' })
    await api.click(frameButton, { duration: 0.01, dwell: 0 })

    const shadowButton = page.locator('#host').getByRole('button', { name: 'Shadow action' })
    await api.click(shadowButton, { duration: 0.01, dwell: 0 })

    assert.equal(await page.frameLocator('iframe').getByRole('button').textContent(), 'Frame clicked')
    assert.equal(await page.locator('#host').getByRole('button').textContent(), 'Shadow clicked')
    assert.equal(trace.clicks.length, 2)
  })
})

test('clicks the center of a target in a scaled iframe', { timeout: 30_000 }, async () => {
  await withPage(`
    <iframe style="position:absolute;left:300px;top:200px;width:400px;height:200px;transform:scale(0.4);transform-origin:0 0" srcdoc="<button style='width:200px;height:60px' onclick='this.dataset.clicked = &quot;yes&quot;'>Scaled action</button>"></iframe>
  `, async ({ page, api }) => {
    const button = page.frameLocator('iframe').getByRole('button')
    await api.click(button, { duration: 0.01, dwell: 0 })
    assert.equal(await button.getAttribute('data-clicked'), 'yes')
  })
})

test('refuses to click an iframe target covered by the parent page', { timeout: 30_000 }, async () => {
  await withPage(`
    <iframe style="position:absolute;left:300px;top:200px;width:220px;height:100px" srcdoc="<button onclick='this.textContent = &quot;Frame clicked&quot;'>Frame action</button>"></iframe>
    <div id="overlay" style="position:fixed;inset:0;background:transparent" onclick="this.dataset.clicked = 'yes'"></div>
  `, async ({ page, trace, api }) => {
    const frameButton = page.frameLocator('iframe').getByRole('button', { name: 'Frame action' })

    await assert.rejects(api.click(frameButton, { duration: 0.01, dwell: 0 }), { code: 'FLOW_TARGET_OBSCURED' })
    assert.equal(await page.locator('#overlay').getAttribute('data-clicked'), null)
    assert.equal(await frameButton.textContent(), 'Frame action')
    assert.equal(trace.clicks.length, 0)
  })
})

test('refuses a click when the pointer rests on a cover over the target', { timeout: 30_000 }, async () => {
  await withPage(`
    <button style="position:absolute;left:0;top:0;width:200px;height:60px" onclick="this.textContent = 'Clicked'">Action</button>
    <div id="cover" style="position:absolute;left:0;top:0;width:60px;height:60px" onclick="this.dataset.clicked = 'yes'"></div>
  `, async ({ page, trace, api }) => {
    await assert.rejects(api.click(page.getByRole('button'), { dwell: 0 }), { code: 'FLOW_TARGET_OBSCURED' })
    assert.equal(await page.getByRole('button').textContent(), 'Action')
    assert.equal(await page.locator('#cover').getAttribute('data-clicked'), null)
    assert.equal(trace.moves.length, 0)
  })
})

test('clicks where the pointer is when only the target center is covered', { timeout: 30_000 }, async () => {
  await withPage(`
    <button style="position:absolute;left:0;top:500px;width:200px;height:60px" onclick="this.textContent = 'Clicked'">Action</button>
    <div style="position:absolute;left:80px;top:500px;width:40px;height:60px"></div>
    <div style="height:2000px"></div>
  `, async ({ page, trace, api }) => {
    await api.move({ x: 20, y: 520 }, { duration: 0.01 })
    await api.click(page.getByRole('button'), { dwell: 0 })
    assert.equal(await page.getByRole('button').textContent(), 'Clicked')
    assert.deepEqual(trace.clicks[0].point, { x: 20, y: 520 })
  })
})

test('clicks a shadow button whose label is slotted from the light DOM', { timeout: 30_000 }, async () => {
  await withPage(`
    <x-button><span>Slotted action</span></x-button>
    <script>
      customElements.define('x-button', class extends HTMLElement {
        constructor() {
          super()
          this.attachShadow({ mode: 'open' }).innerHTML = '<button onclick="this.dataset.clicked = \\'yes\\'"><slot></slot></button>'
        }
      })
    </script>
  `, async ({ page, api }) => {
    const button = page.locator('x-button').getByRole('button')
    await api.click(button, { duration: 0.01, dwell: 0 })
    assert.equal(await button.getAttribute('data-clicked'), 'yes')
  })
})

test('waits for a disabled target to become enabled', { timeout: 30_000 }, async () => {
  await withPage(`
    <button disabled style="position:absolute;left:100px;top:100px;width:200px;height:60px" onclick="this.dataset.clicked = 'yes'">Save</button>
    <script>setTimeout(() => { document.querySelector('button').disabled = false }, 300)</script>
  `, async ({ page, api }) => {
    await api.click(page.getByRole('button'), { duration: 0.01, dwell: 0 })
    assert.equal(await page.getByRole('button').getAttribute('data-clicked'), 'yes')
  })
})

test('refuses a click when a press style shrinks the target out from under the pointer', { timeout: 30_000 }, async () => {
  await withPage(`
    <style>button:active { transform: scale(0.8) }</style>
    <button style="position:absolute;left:10px;top:10px;width:200px;height:60px" onclick="this.textContent = 'Clicked'">Action</button>
  `, async ({ page, api }) => {
    await assert.rejects(api.click(page.getByRole('button'), { dwell: 0 }), { code: 'FLOW_TARGET_MOVED' })
    assert.equal(await page.getByRole('button').textContent(), 'Action')
  })
})

test('clicks a control that renames itself when pressed', { timeout: 30_000 }, async () => {
  await withPage(`
    <button style="position:absolute;left:100px;top:100px;width:200px;height:60px" onpointerdown="this.textContent = 'Pressed'" onclick="this.dataset.clicked = 'yes'">Action</button>
  `, async ({ page, api }) => {
    await api.click(page.getByRole('button', { name: 'Action' }), { duration: 0.01, dwell: 0 })
    assert.equal(await page.locator('button').getAttribute('data-clicked'), 'yes')
  })
})

test('clicks a control that removes itself when pressed', { timeout: 30_000 }, async () => {
  await withPage(`
    <button style="position:absolute;left:100px;top:100px;width:200px;height:60px" onmousedown="document.body.dataset.picked = 'yes'; this.remove()">Option</button>
  `, async ({ page, trace, api }) => {
    await api.click(page.getByRole('button'), { duration: 0.01, dwell: 0 })
    assert.equal(await page.locator('body').getAttribute('data-picked'), 'yes')
    assert.equal(trace.clicks.length, 1)
  })
})

test('clicks a link that wraps onto two lines', { timeout: 30_000 }, async () => {
  await withPage(`
    <p style="margin:100px;width:200px;font:16px sans-serif;line-height:24px">Several plain words <a href="#" onclick="this.dataset.clicked = 'yes'">two lines</a> rest of it</p>
  `, async ({ page, api }) => {
    const link = page.getByRole('link')
    assert.equal(await link.evaluate((element) => element.getClientRects().length), 2)
    await api.click(link, { duration: 0.01, dwell: 0 })
    assert.equal(await link.getAttribute('data-clicked'), 'yes')
  })
})

test('scrolls hidden targets into view in a panel, below the fold, and in an iframe', { timeout: 30_000 }, async () => {
  await withPage(`
    <div style="height:100px;overflow:auto"><div style="height:900px;display:flex;align-items:end"><button id="panel" onclick="this.textContent = 'Clicked'">Panel action</button></div></div>
    <button id="page" style="margin-top:1200px" onclick="this.textContent = 'Clicked'">Page action</button>
    <iframe style="display:block;margin-top:1200px;width:220px;height:100px" srcdoc="<button id='frame' onclick='this.textContent = &quot;Clicked&quot;'>Frame action</button>"></iframe>
  `, async ({ page, trace, api }) => {
    const targets = [page.locator('#panel'), page.locator('#page'), page.frameLocator('iframe').locator('#frame')]
    for (const target of targets) await api.click(target, { duration: 0.01, dwell: 0 })

    for (const target of targets) assert.equal(await target.textContent(), 'Clicked')
    assert.equal(trace.transitions.length, 3)
    trace.transitions.forEach(({ start, end }, i) => assert.ok(start <= end && end <= trace.clicks[i].at))
    assert.equal(trace.clicks.length, 3)
  })
})

test('does not scroll to a visible target while a tooltip covers it', { timeout: 30_000 }, async () => {
  await withPage(`
    <div style="height:480px"></div>
    <button onclick="this.textContent = 'Clicked'">Action</button>
    <div id="tooltip" style="position:absolute;left:0;top:470px;width:300px;height:60px;background:#ddd">Tooltip</div>
    <div style="height:2000px"></div>
  `, async ({ page, api }) => {
    await page.evaluate(() => document.addEventListener('mousemove', () => document.querySelector('#tooltip').remove(), { once: true }))
    await api.click(page.getByRole('button'), { duration: 0.01, dwell: 0 })
    assert.equal(await page.getByRole('button').textContent(), 'Clicked')
    assert.equal(await page.evaluate(() => scrollY), 0)
  })
})

test('refuses a target that disappears when it is scrolled into view', { timeout: 30_000 }, async () => {
  await withPage(`
    <div id="menu" style="margin-top:1200px"><button>Menu item</button></div>
    <div style="height:600px"></div>
    <script>addEventListener('scroll', () => document.querySelector('#menu').remove(), { once: true })</script>
  `, async ({ page, api }) => {
    page.setDefaultTimeout(1500)
    await assert.rejects(api.click(page.getByRole('button'), { duration: 0.01, dwell: 0 }), { code: 'FLOW_TARGET_MISSING' })
  })
})

test('clicks a target that the page replaces while it scrolls', { timeout: 30_000 }, async () => {
  await withPage(`
    <section id="list" style="height:100px;overflow:auto"><div style="height:900px;display:flex;align-items:end"><button onclick="this.textContent = 'Clicked'">Action</button></div></section>
    <script>list.addEventListener('scroll', () => { const button = document.querySelector('button'); button.replaceWith(button.cloneNode(true)) }, { once: true })</script>
  `, async ({ page, api }) => {
    await api.click(page.getByRole('button'), { duration: 0.01, dwell: 0 })
    assert.equal(await page.getByRole('button').textContent(), 'Clicked')
  })
})

test('reveals a target clipped by an on-screen panel with explicit scroll', { timeout: 30_000 }, async () => {
  const options = Array.from({ length: 20 }, (_, index) => `<li><button${index === 15 ? ' id="target"' : ''} onclick="this.dataset.clicked = 'yes'">Option ${index}</button></li>`).join('')
  await withPage(`
    <div style="height:900px"></div>
    <ul style="height:100px;overflow:auto;margin:0">${options}</ul>
    <div style="height:2000px"></div>
    <script>scrollTo(0, 800)</script>
  `, async ({ page, api }) => {
    await assert.rejects(api.click(page.locator('#target'), { duration: 0.01, dwell: 0 }), { code: 'FLOW_TARGET_OBSCURED' })
    assert.equal(await page.evaluate(() => scrollY), 800)
    await api.scroll(page.locator('#target'))
    await api.click(page.locator('#target'), { duration: 0.01, dwell: 0 })
    assert.equal(await page.locator('#target').getAttribute('data-clicked'), 'yes')
  })
})

test('scrolls again when content above the target grows during the scroll', { timeout: 30_000 }, async () => {
  await withPage(`
    <div style="height:1500px"></div>
    <div id="lazy" style="height:100px"></div>
    <div style="height:100px"></div>
    <button onclick="this.textContent = 'Clicked'">Action</button>
    <div style="height:2000px"></div>
    <script>new IntersectionObserver(([entry], observer) => { if (entry.isIntersecting) { observer.disconnect(); lazy.style.height = '700px' } }).observe(lazy)</script>
  `, async ({ page, api }) => {
    await api.click(page.getByRole('button'), { duration: 0.01, dwell: 0 })
    assert.equal(await page.getByRole('button').textContent(), 'Clicked')
  })
})

for (const action of ['click', 'hover', 'scroll']) {
  test(`${action} waits for a target that briefly re-renders during scrolling`, { timeout: 30_000 }, async () => {
    await withPage(`
      <!doctype html>
      <section id="panel" style="height:350px;width:500px;overflow:auto;margin:100px"><div style="height:900px;display:flex;align-items:end"><button id="target" style="height:50px;width:180px" onclick="this.dataset.clicked='yes'">Action</button></div></section>
      <script>
        panel.addEventListener('scroll', () => {
          const button = document.querySelector('#target')
          const replacement = button.cloneNode(true)
          const loading = document.createElement('span')
          loading.style.height = '50px'
          loading.textContent = 'Loading…'
          button.replaceWith(loading)
          setTimeout(() => loading.replaceWith(replacement), 800)
        }, { once: true })
      </script>
    `, async ({ page, trace, api }) => {
      page.setDefaultTimeout(2000)
      const button = page.locator('#target')
      await api[action](button)
      if (action === 'click') assert.equal(await button.getAttribute('data-clicked'), 'yes')
      if (action === 'hover') assert.ok(await button.evaluate((element) => element.matches(':hover')))
      if (action === 'scroll') {
        assert.ok(await button.isVisible())
        assert.equal(trace.moves.length, 0)
      }
    })
  })

  test(`${action} waits for an animated replacement after scrolling`, { timeout: 30_000 }, async () => {
    await withPage(`
      <!doctype html>
      <style>
        body { margin:0 } #panel { margin:100px;width:500px;height:350px;overflow:auto }
        button { height:50px;width:180px } .enter { animation:enter .9s linear both }
        @keyframes enter { from { transform:translateY(100px) } to { transform:translateY(0) } }
      </style>
      <section id="panel"><div style="height:800px"></div><button id="target" onclick="this.dataset.clicked='yes'">Action</button><div style="height:800px"></div></section>
      <script>
        panel.addEventListener('scroll', () => {
          const button = document.querySelector('#target')
          const replacement = button.cloneNode(true)
          replacement.className = 'enter'
          const loading = document.createElement('div')
          loading.style.height = '50px'
          button.replaceWith(loading)
          setTimeout(() => loading.replaceWith(replacement), 800)
        }, { once: true })
      </script>
    `, async ({ page, trace, api }) => {
      page.setDefaultTimeout(3000)
      const button = page.locator('#target')
      await api[action](button)
      if (action === 'click') assert.equal(await button.getAttribute('data-clicked'), 'yes')
      if (action === 'hover') assert.ok(await button.evaluate((element) => element.matches(':hover')))
      if (action === 'scroll') {
        const before = await button.boundingBox()
        await page.waitForTimeout(1000)
        const after = await button.boundingBox()
        assert.ok(Math.abs(after.y - before.y) < 1, `Target moved ${after.y - before.y}px after scroll returned`)
        assert.equal(trace.moves.length, 0)
      }
    })
  })

  test(`${action} retries when content growth leaves a target clipped by its panel`, { timeout: 30_000 }, async () => {
    await withPage(`
      <!doctype html>
      <style>body { margin:0 } #list { margin:100px 40px;width:600px;height:220px;overflow:auto } button { height:40px;width:160px }</style>
      <section id="list"><div style="height:800px"></div><div id="placeholder" style="height:60px">Loading image</div><div style="height:50px"></div><button onclick="this.dataset.clicked='yes'">Action</button><div style="height:1000px"></div></section>
      <script>
        new IntersectionObserver(([entry], observer) => {
          if (!entry.isIntersecting) return
          observer.disconnect()
          placeholder.style.height = '350px'
        }).observe(placeholder)
      </script>
    `, async ({ page, trace, api }) => {
      const button = page.getByRole('button')
      await api[action](button)
      if (action === 'click') assert.equal(await button.getAttribute('data-clicked'), 'yes')
      if (action === 'hover') assert.ok(await button.evaluate((element) => element.matches(':hover')))
      if (action === 'scroll') assert.equal(trace.moves.length, 0)
      const panel = await page.locator('#list').boundingBox()
      const box = await button.boundingBox()
      assert.ok(box.y >= panel.y && box.y + box.height <= panel.y + panel.height)
    })
  })

  test(`${action} rejects an unreachable clipped target after scrolling without moving the pointer`, { timeout: 30_000 }, async () => {
    await withPage(`
      <!doctype html>
      <div style="height:800px"></div>
      <section style="height:220px;overflow:clip"><div style="height:500px;padding-top:360px"><button>Action</button></div></section>
      <div style="height:2000px"></div>
    `, async ({ page, trace, api }) => {
      const button = page.getByRole('button')
      await assert.rejects(api[action](button, { duration: 0.01, dwell: 0 }), {
        code: 'FLOW_TARGET_OUTSIDE_VIEWPORT', message: /could not be revealed by scrolling/,
      })
      assert.ok(await page.evaluate(() => scrollY > 0))
      const box = await button.boundingBox()
      assert.ok(box.y > 0 && box.y + box.height < 600)
      assert.equal(trace.moves.length, 0)
      assert.equal(trace.clicks.length, 0)
    })
  })
}

test('reports a replacement that keeps moving after scrolling', { timeout: 30_000 }, async () => {
  await withPage(`
    <!doctype html>
    <section id="panel" style="margin:100px;height:350px;overflow:auto"><div style="height:800px"></div><button id="target">Action</button><div style="height:800px"></div></section>
    <script>
      panel.addEventListener('scroll', () => {
        const button = document.querySelector('#target')
        const replacement = button.cloneNode(true)
        const loading = document.createElement('div')
        loading.style.height = button.offsetHeight + 'px'
        button.replaceWith(loading)
        setTimeout(() => {
          loading.replaceWith(replacement)
          // Move it from script on every frame. A CSS transform animation can hold its first position until the
          // compositor starts it, and on a slow machine two such frames pass Playwright's stability check.
          const move = (time) => {
            replacement.style.transform = 'translateY(' + (time / 10 % 100) + 'px)'
            requestAnimationFrame(move)
          }
          requestAnimationFrame(move)
        }, 800)
      }, { once: true })
    </script>
  `, async ({ page, trace, api }) => {
    page.setDefaultTimeout(1500)
    await assert.rejects(api.scroll(page.locator('#target')), {
      code: 'FLOW_TARGET_MOVED', message: /kept moving after it was scrolled into view/,
    })
    assert.equal(trace.moves.length, 0)
  })
})

test('refuses a target that cannot be scrolled into view', { timeout: 30_000 }, async () => {
  await withPage(`
    <button style="position:fixed;left:100px;top:700px" onclick="this.textContent = 'Clicked'">Action</button>
  `, async ({ page, trace, api }) => {
    await assert.rejects(api.click(page.getByRole('button'), { duration: 0.01, dwell: 0 }), { code: 'FLOW_TARGET_OUTSIDE_VIEWPORT' })
    assert.equal(await page.getByRole('button').textContent(), 'Action')
    assert.equal(trace.moves.length, 0)
  })
})

test('scrolls results into view without moving the pointer', { timeout: 30_000 }, async () => {
  await withPage(`
    <div style="height:100px;overflow:auto"><div style="height:400px;display:flex;align-items:end"><p id="panel">Panel result</p></div></div>
    <p id="page" style="margin-top:1200px">Page result</p>
    <iframe style="display:block;margin-top:1200px;width:220px;height:100px" srcdoc="<p id='frame' style='margin-top:400px'>Frame result</p>"></iframe>
  `, async ({ page, trace, api }) => {
    // The fraction of the result that the viewport, the panel, and the iframe leave in view.
    const shown = (result) => result.evaluate((element) => new Promise((resolve) => {
      new IntersectionObserver(([entry], observer) => {
        observer.disconnect()
        resolve(entry.intersectionRatio)
      }).observe(element)
    }))
    for (const result of [page.locator('#panel'), page.locator('#page'), page.frameLocator('iframe').locator('#frame')]) {
      await api.scroll(result)
      assert.equal(await shown(result), 1)
    }
    assert.equal(trace.transitions.length, 3)
    assert.equal(trace.moves.length, 0)
  })
})

test('aligns the start, center and end of a tall result in a nested scrolling panel', async () => {
  await withPage('<iframe style="display:block;width:650px;height:400px;margin:1000px 0"></iframe>', async ({ page, api, trace }) => {
    const frame = page.frames().find(frame => frame.parentFrame())
    await frame.setContent(`
      <main style="height:180px;overflow:auto;margin:600px 0">
        <section style="margin:400px 0;height:800px">Result</section>
      </main>
    `)
    const target = frame.locator('section')
    await assert.rejects(api.scroll(target, { block: 'nearest' }), { code: 'INVALID_FLOW' })
    for (const [block, fraction] of [['start', 0], ['end', 1], ['center', 0.5]]) {
      await api.scroll(target, { block })
      const panel = await frame.locator('main').boundingBox()
      const section = await target.boundingBox()
      const aligned = panel.y + fraction * panel.height
      assert.ok(Math.abs(section.y + fraction * section.height - aligned) < 1, block)
      assert.ok(aligned >= 0 && aligned <= 600, block)
    }
    assert.equal(trace.moves.length, 0)
    assert.equal(trace.clicks.length, 0)
  })
})

test('aligns a target inside an iframe after two parent layout shifts at scrollend', async () => {
  for (const block of ['start', 'end']) {
    await withPage(`
      <!doctype html><style>* { margin:0; overflow-anchor:none } aside, footer { height:1000px }
      iframe { display:block; width:500px; height:220px; border:0 }</style>
      <aside></aside><iframe srcdoc="<style>* { margin:0 } section { height:800.25px }</style><section>Result</section>"></iframe><footer></footer>
    `, async ({ page, api }) => {
      await page.evaluate(block => {
        let shifts = 0
        document.addEventListener('scrollend', () => {
          if (shifts === 2) return
          const delta = ++shifts * (block === 'start' ? 100 : -100)
          document.querySelector('aside').style.height = `${1000 + delta}px`
        })
      }, block)
      const target = page.frameLocator('iframe').locator('section')
      await api.scroll(target, { block })
      assert.equal(await page.locator('aside').evaluate(node => node.offsetHeight), block === 'start' ? 1200 : 800)
      const box = await target.boundingBox()
      const error = block === 'start' ? box.y : box.y + box.height - page.viewportSize().height
      assert.ok(Math.abs(error) <= 1, `${block} edge missed by ${error}px`)
    })
  }
})

test('stops when scrollend keeps shifting an aligned iframe back', { timeout: 30_000 }, async () => {
  for (const block of ['start', 'end']) {
    await withPage(`
      <!doctype html><style>* { margin:0; overflow-anchor:none } aside, footer { height:1400px }
      iframe { display:block; width:500px; height:220px; border:0 }</style>
      <aside></aside><iframe srcdoc="<style>* { margin:0 } section { height:800px }</style><section>Result</section>"></iframe><footer></footer>
    `, async ({ page, api }) => {
      await page.evaluate(block => document.addEventListener('scrollend', () => {
        const aside = document.querySelector('aside')
        aside.style.height = `${aside.offsetHeight + (block === 'start' ? 100 : -100)}px`
      }), block)
      await assert.rejects(api.scroll(page.frameLocator('iframe').locator('section'), { block }), { code: 'FLOW_TARGET_MOVED' })
    })
  }
})

for (const mode of ['open', 'closed']) {
  test(`realigns a slotted iframe when its ${mode} shadow panel shifts it at scrollend`, { timeout: 30_000 }, async () => {
    for (const block of ['start', 'end']) {
      await withPage(`
        <!doctype html><style>* { margin:0; overflow-anchor:none } iframe { display:block; width:500px; height:220px; border:0 }</style>
        <div><iframe srcdoc="<style>* { margin:0 } section { height:800px }</style><section>Result</section>"></iframe></div>
      `, async ({ page, api }) => {
        await page.locator('div').evaluate((host, { block, mode }) => {
          const root = host.attachShadow({ mode })
          root.innerHTML = `
            <style>main { height:600px; overflow:auto; overflow-anchor:none } aside, footer { height:1400px }</style>
            <main><aside></aside><slot></slot><footer></footer></main>`
          const aside = root.querySelector('aside')
          let shifts = 0
          aside.parentElement.addEventListener('scrollend', () => {
            if (shifts === 3) return
            aside.style.height = `${aside.offsetHeight + (block === 'start' ? 100 : -100)}px`
            host.dataset.shifts = String(++shifts)
          })
        }, { block, mode })
        const target = page.frameLocator('iframe').locator('section')
        await api.scroll(target, { block })
        assert.equal(await page.locator('div').getAttribute('data-shifts'), '3')
        const box = await target.boundingBox()
        assert.ok(Math.abs(block === 'start' ? box.y : box.y + box.height - 600) <= 1, block)
      })
    }
  })
}

for (const change of ['resize', 'replace', 'margin']) {
  test(`settles opposite panel and page scrolls after a late ${change}`, { timeout: 30_000 }, async () => {
    await withPage(`
      <!doctype html><style>* { margin:0; overflow-anchor:none } aside, footer { height:1000px }
      main { height:200px; overflow:auto } section { height:70px }</style>
      <aside></aside><main><aside></aside><section>Result</section><footer></footer></main><footer></footer>
    `, async ({ page, api }) => {
      await page.evaluate(change => {
        const panel = document.querySelector('main')
        const spacer = panel.querySelector('aside')
        let events = 0
        panel.addEventListener('scrollend', () => {
          events++
          if (events === 1) spacer.style.height = '1100px'
          if (events === 2) panel.style.height = change === 'resize' ? '100px' : '300px'
          if (change === 'margin' && events === 3) panel.querySelector('section').style.scrollMarginBottom = '37px'
          if (change === 'replace' && events === 3) {
            const replacement = document.createElement('section')
            replacement.textContent = 'Complete'
            panel.querySelector('section').replaceWith(replacement)
            spacer.style.height = '1187px'
          }
        })
      }, change)
      const target = page.locator('section')
      await api.scroll(target, { block: 'end' })
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      assert.equal(await target.textContent(), change === 'replace' ? 'Complete' : 'Result')
      const panel = await page.locator('main').boundingBox()
      assert.equal(panel.height, change === 'resize' ? 100 : 300)
      const box = await target.boundingBox()
      assert.equal(box.y + box.height, panel.y + panel.height - (change === 'margin' ? 37 : 0))
      assert.equal(await page.evaluate(y => document.elementFromPoint(10, y)?.tagName, box.y + box.height / 2), 'SECTION')
    })
  })
}

for (const behavior of ['smooth', 'instant']) {
  test(`reacquires an iframe replaced during the ${behavior} scroll`, { timeout: 30_000 }, async () => {
    await withPage(`
      <!doctype html><style>* { margin:0; overflow-anchor:none } aside, footer { height:1000px }
      iframe { display:block; width:500px; height:220px; border:0 }</style>
      <aside></aside><iframe srcdoc="<style>* { margin:0 } section { height:100px; margin:400px 0 }</style><section>Original</section>"></iframe><footer></footer>
    `, async ({ page, api }) => {
      const target = page.frameLocator('iframe').locator('section')
      await target.evaluate((node, behavior) => {
        const scroll = node.scrollIntoView
        node.scrollIntoView = function (options) {
          const result = scroll.call(this, options)
          if (options.behavior === behavior) {
            const iframe = window.frameElement
            const replacement = iframe.cloneNode()
            replacement.srcdoc = iframe.srcdoc.replace('Original', 'Complete')
            iframe.replaceWith(replacement)
          }
          return result
        }
      }, behavior)
      await api.scroll(target, { block: 'start' })
      assert.equal(await target.textContent(), 'Complete')
      assert.ok(Math.abs((await target.boundingBox()).y) <= 1)
    })
  })
}

test('realigns a reloaded iframe document and bounds repeated reloads', { timeout: 20_000 }, async () => {
  for (const repeat of [false, true]) {
    await withPage('<style>* { margin:0 } iframe { display:block; border:0; margin:1000px 0 }</style><iframe></iframe>', async ({ page, api }) => {
      const iframe = page.locator('iframe')
      await iframe.evaluate((el, repeat) => {
        window.reloads = 0
        window.reloadTarget = () => {
          window.reloads++
          el.srcdoc = el.srcdoc.replace('Original', 'Complete')
        }
        el.srcdoc = `<style>* { margin:0 } section { height:80px; margin:1000px 0 }</style><section>Original</section>
          <script>if (!parent.reloads || ${repeat}) document.addEventListener('scrollend', parent.reloadTarget, { once:true })</script>`
      }, repeat)
      const target = page.frameLocator('iframe').locator('section')
      if (repeat) {
        await assert.rejects(api.scroll(target, { block: 'start' }), { code: 'FLOW_TARGET_MOVED' })
        // Usually two, one for each attempt. If a reload is slow, a correction can scroll the new document too.
        const reloads = await page.evaluate(() => window.reloads)
        assert.ok(reloads >= 2 && reloads <= 6, `${reloads} reloads`)
      } else {
        await api.scroll(target, { block: 'start' })
        assert.equal(await target.textContent(), 'Complete')
        assert.ok(Math.abs((await target.boundingBox()).y) <= 1)
      }
    })
  }
})

for (const method of ['boundingBox', 'ownerFrame']) {
  test(`reacquires the target if its iframe detaches during ${method}()`, { timeout: 30_000 }, async () => {
    await withPage('<iframe style="margin:900px 0" srcdoc="<section>Original</section>"></iframe>', async ({ page, api }) => {
      const target = page.frameLocator('iframe').locator('section')
      const resolveHandle = target.elementHandle.bind(target)
      target.elementHandle = async options => {
        const element = await resolveHandle(options)
        target.elementHandle = resolveHandle
        const read = element[method].bind(element)
        element[method] = async () => {
          await page.locator('iframe').evaluate(iframe => {
            const replacement = iframe.cloneNode()
            replacement.srcdoc = '<section>Complete</section>'
            iframe.replaceWith(replacement)
          })
          return read()
        }
        return element
      }
      await api.scroll(target)
      assert.equal(await target.textContent(), 'Complete')
      const box = await target.boundingBox()
      assert.ok(Math.abs(box.y + box.height / 2 - 300) <= 1)
    })
  })
}

test('reacquires the current iframe when the outgoing iframe stays mounted', { timeout: 30_000 }, async () => {
  await withPage('<iframe id="current" style="margin:900px 0" srcdoc="<section>Original</section>"></iframe>', async ({ page, api }) => {
    const target = page.frameLocator('#current').locator('section')
    await target.evaluate(node => {
      const scroll = node.scrollIntoView
      node.scrollIntoView = function (options) {
        const result = scroll.call(this, options)
        if (options.behavior === 'instant') {
          const iframe = window.frameElement
          const next = iframe.cloneNode()
          next.srcdoc = '<section>Complete</section>'
          iframe.removeAttribute('id')
          iframe.style.position = 'absolute'
          iframe.after(next)
        }
        return result
      }
    })
    await api.scroll(target)
    assert.equal(await page.locator('iframe').count(), 2)
    assert.equal(await target.textContent(), 'Complete')
    const box = await target.boundingBox()
    assert.ok(Math.abs(box.y + box.height / 2 - 300) <= 1)
  })
})

for (const hidden of ['target', 'iframe']) {
  test(`refuses a CSS-hidden ${hidden} during the final correction`, { timeout: 30_000 }, async () => {
    await withPage('<iframe style="margin:1000px 0" srcdoc="<section>Result</section>"></iframe>', async ({ page, api }) => {
      const target = page.frameLocator('iframe').locator('section')
      await target.evaluate((node, hidden) => {
        const scroll = node.scrollIntoView
        node.scrollIntoView = function (options) {
          const result = scroll.call(this, options)
          if (options.behavior === 'instant') {
            const hide = hidden === 'target' ? node : window.frameElement
            hide.style.visibility = 'hidden'
          }
          return result
        }
      }, hidden)
      await assert.rejects(api.scroll(target), { code: 'FLOW_TARGET_OUTSIDE_VIEWPORT' })
      assert.equal(await (hidden === 'target' ? target : page.locator('iframe')).isVisible(), false)
    })
  })
}

test('corrects a late layout shift on the replacement and stops if the page keeps shifting', async () => {
  await withPage(`
    <!doctype html><style>* { margin:0; overflow-anchor:none } aside, footer { height:1000px }
    section { height:700px; scroll-margin-top:24px }</style>
    <aside></aside><section>Loading</section><footer></footer>
  `, async ({ page, api }) => {
    await page.evaluate(() => {
      document.addEventListener('scrollend', () => {
        const replacement = document.createElement('section')
        replacement.textContent = 'Complete'
        document.querySelector('section').replaceWith(replacement)
      }, { once: true })
      window.shiftsLeft = 1
      window.IntersectionObserver = class extends IntersectionObserver {
        observe(node) {
          super.observe(node)
          if (node.textContent === 'Complete' && window.shiftsLeft > 0) {
            window.shiftsLeft--
            const aside = document.querySelector('aside')
            aside.style.height = `${aside.offsetHeight + 100}px`
          }
        }
      }
    })
    const target = page.locator('section')
    await api.scroll(target, { block: 'start' })
    assert.equal(await target.textContent(), 'Complete')
    assert.equal(await page.evaluate(() => window.shiftsLeft), 0)
    assert.equal((await target.boundingBox()).y, 24)

    await page.evaluate(() => { window.shiftsLeft = Infinity })
    await assert.rejects(api.scroll(target, { block: 'start' }), { code: 'FLOW_TARGET_MOVED' })
  })
})

test('uses the current scroll margin and panel size when the result changes during the visibility check', async () => {
  for (const block of ['start', 'end']) {
    await withPage(`
      <!doctype html><style>* { margin:0; overflow-anchor:none } main { height:200px; overflow:auto }
      aside, footer { height:600px } section { height:700px }</style>
      <main><aside></aside><section>Result</section><footer></footer></main>
    `, async ({ page, api }) => {
      await page.evaluate(block => {
        window.IntersectionObserver = class extends IntersectionObserver {
          observe(node) {
            super.observe(node)
            if (block === 'start') {
              node.style.scrollMarginTop = '24px'
              node.style.height = `${node.offsetHeight + 20}px`
            } else {
              document.querySelector('main').style.height = '300px'
            }
          }
        }
      }, block)
      const section = page.locator('section')
      await api.scroll(section, { block })
      const box = await section.boundingBox()
      if (block === 'start') {
        assert.ok(box.height > 700)
        assert.equal(box.y, 24)
      } else {
        assert.equal((await page.locator('main').boundingBox()).height, 300)
        assert.equal(box.y + box.height, 300)
      }
    })
  }
})

test('keeps the start of a growing result aligned during the correction', { timeout: 30_000 }, async () => {
  await withPage(`
    <!doctype html><style>* { margin:0; overflow-anchor:none } aside, footer { height:1000px }
    section { height:300px; scroll-margin-top:24px }</style>
    <aside></aside><section>Streaming</section><footer></footer>
  `, async ({ page, api }) => {
    const target = page.locator('section')
    await target.evaluate(node => {
      const scroll = node.scrollIntoView
      node.scrollIntoView = function (options) {
        if (options.behavior === 'instant') {
          const grow = () => { node.style.height = `${node.offsetHeight + 10}px` }
          grow()
          requestAnimationFrame(grow)
        }
        return scroll.call(this, options)
      }
    })
    await api.scroll(target, { block: 'start' })
    const box = await target.boundingBox()
    assert.ok(box.height >= 320)
    assert.equal(box.y, 24)
  })
})

test('aligns a stable heading while its result gains a row every animation frame', { timeout: 30_000 }, async () => {
  await withPage(`
    <!doctype html><style>* { margin:0; overflow-anchor:none } section { margin:1000px 0 }
    h2 { scroll-margin-top:24px } p { height:16px }</style>
    <section><h2>Results</h2></section>
  `, async ({ page, api }) => {
    const result = page.locator('section')
    const heading = result.getByRole('heading', { name: 'Results' })
    const rows = result.locator('p')
    await result.evaluate(section => {
      function addRow() {
        section.append(document.createElement('p'))
        requestAnimationFrame(addRow)
      }
      addRow()
    })

    const before = await rows.count()
    await api.scroll(heading, { block: 'start' })
    const after = await rows.count()
    assert.ok(after > before, 'rows arrived during scroll()')
    assert.equal((await heading.boundingBox()).y, 24)
    await page.evaluate(() => new Promise(requestAnimationFrame))
    assert.ok(await rows.count() > after, 'rows kept arriving after alignment')
  })
})

test('keeps a heading aligned while a wrapper grows along a non-scrolling axis', { timeout: 30_000 }, async () => {
  for (const [overflow, block] of [['clip', 'center'], ['hidden', 'end'], ['auto', 'center']]) {
    await withPage(`
      <!doctype html><style>* { margin:0; overflow-anchor:none } aside, footer { height:1000px }
      main { overflow:${overflow} } h2 { height:40px } article { height:80px; width:100% }</style>
      <aside></aside><main><h2>Result</h2><article></article></main><footer></footer>
    `, async ({ page, api }) => {
      const heading = page.locator('h2')
      await heading.evaluate(node => {
        const scroll = node.scrollIntoView
        node.scrollIntoView = function (options) {
          if (options.behavior === 'instant') {
            const sibling = node.nextElementSibling
            sibling.style.height = `${sibling.offsetHeight + 20}px`
            // A sibling sliding out and back changes the wrapper's scroll range while its edges stay put.
            sibling.style.transform = sibling.style.transform ? '' : 'translateX(12px)'
          }
          return scroll.call(this, options)
        }
      })
      await api.scroll(heading, { block })
      assert.ok((await page.locator('article').boundingBox()).height > 80)
      const box = await heading.boundingBox()
      assert.equal(box.y, block === 'center' ? 280 : 560)
      assert.equal(await page.evaluate(y => document.elementFromPoint(10, y)?.tagName, box.y + 20), 'H2')
    })
  }
})

test('aligns the end of a sticky section inside a sticky scrolling panel', async () => {
  await withPage(`
    <!doctype html><style>* { margin:0; overflow-anchor:none } aside, article { height:400px }
    main { height:180px; overflow:auto; position:sticky; top:0 } section { height:20px; position:sticky; top:80px }
    footer { height:1600px }</style>
    <aside></aside><article><main><aside></aside><section>Result</section><footer></footer></main></article><footer></footer>
  `, async ({ page, api }) => {
    await page.evaluate(() => {
      document.querySelector('main').scrollTop = 550
      scrollTo(0, 550)
    })
    const section = page.locator('section')
    await api.scroll(section, { block: 'end' })
    const panel = await page.locator('main').boundingBox()
    const box = await section.boundingBox()
    assert.equal(box.y + box.height, panel.y + panel.height)
  })
})

for (const frames of [0, 3]) {
  test(`aligns a section replaced ${frames} frames after scrollend`, async () => {
    for (const [block, fraction] of [['center', 0.5], ['start', 0], ['end', 1]]) {
      await withPage(`
        <!doctype html><style>* { margin:0; overflow-anchor:none } aside, footer { height:1000px } section { height:700px }</style>
        <aside></aside><section>Loading</section><footer></footer>
      `, async ({ page, api }) => {
        await page.evaluate(frames => document.addEventListener('scrollend', async () => {
          for (let i = 0; i < frames; i++) await new Promise(requestAnimationFrame)
          const section = document.querySelector('section')
          const replacement = section.cloneNode(false)
          replacement.textContent = 'Complete'
          section.replaceWith(replacement)
          document.querySelector('aside').style.height = '1100px'
        }, { once: true }), frames)
        const section = page.locator('section')
        await api.scroll(section, { block })
        assert.equal(await section.textContent(), 'Complete')
        const box = await section.boundingBox()
        const offset = box.y + fraction * box.height - fraction * page.viewportSize().height
        assert.ok(Math.abs(offset) <= 1, `${block} alignment missed by ${offset}px`)
      })
    }
  })
}

test('realigns a new locator match and stops if it keeps changing', async () => {
  await withPage(`
    <!doctype html><style>* { margin:0; overflow-anchor:none } aside, footer { height:1000px } section { height:700px }</style>
    <aside></aside><section id="target">Result</section><footer></footer>
  `, async ({ page, api }) => {
    // Start a view transition while the helper is checking visibility, after it has resolved the locator.
    await page.evaluate(() => {
      window.replacementsLeft = 1
      window.IntersectionObserver = class extends IntersectionObserver {
        observe(node) {
          super.observe(node)
          if (node.id !== 'target' || !window.replacementsLeft) return
          const aside = document.querySelector('aside')
          aside.style.height = `${aside.offsetHeight + 100}px`
          if (window.shiftFirst) {
            window.shiftFirst = false
            return
          }
          window.replacementsLeft--
          const replacement = node.cloneNode(true)
          node.removeAttribute('id')
          node.style.position = 'absolute'
          node.after(replacement)
        }
      }
    })
    const target = page.locator('#target')
    await api.scroll(target, { block: 'start' })
    const { y } = await target.boundingBox()
    assert.equal(await page.locator('section').count(), 2)
    assert.ok(Math.abs(y) <= 1, `current match missed the top by ${y}px`)

    await page.evaluate(() => {
      window.shiftFirst = true
      window.replacementsLeft = 1
    })
    await api.scroll(target, { block: 'start' })
    assert.equal(await page.locator('section').count(), 3)
    assert.ok(Math.abs((await target.boundingBox()).y) <= 1)

    await page.evaluate(() => { window.replacementsLeft = Infinity })
    await assert.rejects(api.scroll(target), { code: 'FLOW_TARGET_MOVED' })
    assert.equal(await page.locator('section').count(), 5)
  })
})

test('centers a result that is already in view when explicitly scrolled', { timeout: 30_000 }, async () => {
  await withPage(`
    <div style="height:450px"></div>
    <div style="width:300px;transform:scale(1.013);transform-origin:0 0"><p id="result" style="margin:0;height:40px">Result</p></div>
    <div style="height:2000px"></div>
  `, async ({ page, api }) => {
    const result = page.locator('#result')
    await api.scroll(result)
    const box = await result.boundingBox()
    assert.ok(Math.abs(box.y + box.height / 2 - 300) < 1)
  })
})

test('scrolls a target out from under a sticky header', { timeout: 30_000 }, async () => {
  await withPage(`
    <header style="position:sticky;top:0;height:80px;background:#ddd">Header</header>
    <div style="height:1000px"></div>
    <button onclick="this.textContent = 'Clicked'">Action</button>
    <div style="height:2000px"></div>
    <script>scrollTo(0, document.querySelector('button').offsetTop - 30)</script>
  `, async ({ page, api }) => {
    const button = page.getByRole('button')
    await api.scroll(button)
    await api.click(button, { duration: 0.01, dwell: 0 })
    assert.equal(await button.textContent(), 'Clicked')
  })
})

test('refuses a result that cannot be scrolled into view', { timeout: 30_000 }, async () => {
  await withPage(`
    <p id="result" style="position:fixed;left:100px;top:700px">Result</p>
  `, async ({ page, api }) => {
    await assert.rejects(api.scroll(page.locator('#result')), { code: 'FLOW_TARGET_OUTSIDE_VIEWPORT' })
  })
})

test('refuses a result that the page hides while it scrolls', { timeout: 30_000 }, async () => {
  await withPage(`
    <p id="result" style="margin-top:1200px">Result</p>
    <div style="height:600px"></div>
    <script>addEventListener('scroll', () => { document.querySelector('#result').style.visibility = 'hidden' }, { once: true })</script>
  `, async ({ page, api }) => {
    page.setDefaultTimeout(1500)
    await assert.rejects(api.scroll(page.locator('#result')), { code: 'FLOW_TARGET_MISSING' })
  })
})

test('waits for the page behind a partly hidden sticky result to stop', { timeout: 30_000 }, async () => {
  await withPage(`
    <main style="height:6000px"><aside id="result" style="position:sticky;top:-60px;height:100px">Result</aside></main>
    <script>scrollTo(0, 1200)</script>
  `, async ({ page, api }) => {
    await api.scroll(page.locator('#result'))
    const stopped = await page.evaluate(() => scrollY)
    await api.wait(0.5)
    assert.equal(await page.evaluate(() => scrollY), stopped)
  })
})

test('waits for a target that briefly re-renders as the pointer arrives', { timeout: 30_000 }, async () => {
  await withPage(`
    <button id="target" style="position:absolute;left:100px;top:100px;width:200px;height:60px" onclick="this.dataset.clicked = 'yes'">Action</button>
    <script>
      target.addEventListener('pointerenter', () => {
        const replacement = target.cloneNode(true)
        const loading = document.createElement('span')
        loading.textContent = 'Loading…'
        target.replaceWith(loading)
        setTimeout(() => loading.replaceWith(replacement), 500)
      }, { once: true })
    </script>
  `, async ({ page, api }) => {
    await api.click(page.locator('#target'))
    assert.equal(await page.locator('#target').getAttribute('data-clicked'), 'yes')
  })
})

test('allows a hover that hides its target without changing the layout', { timeout: 30_000 }, async () => {
  await withPage(`
    <style>.row:hover span { visibility: hidden }</style>
    <div class="row" style="margin:100px;width:300px;height:60px"><span id="target">2 minutes ago</span></div>
  `, async ({ page, api }) => {
    const target = page.locator('#target')
    await api.hover(target)
    assert.equal(await target.evaluate((element) => getComputedStyle(element).visibility), 'hidden')
  })
})

test('does not scroll an accordion while it opens', { timeout: 30_000 }, async () => {
  const options = Array.from({ length: 8 }, (_, index) => `<button style="display:block;height:32px;margin:4px" onclick="this.dataset.clicked = 'yes'">Option ${index}</button>`).join('')
  await withPage(`
    <style>#content { overflow:hidden;height:0;transition:height .3s ease } #content.open { height:320px }</style>
    <div style="height:100px"></div>
    <button onclick="content.classList.add('open')">Show options</button>
    <section id="content">${options}</section>
    <div style="height:1500px"></div>
    <script>window.scrolls = []; addEventListener('scroll', () => scrolls.push(true), true)</script>
  `, async ({ page, api }) => {
    await api.click(page.getByRole('button', { name: 'Show options' }))
    const option = page.getByRole('button', { name: 'Option 7' })
    await api.click(option)
    assert.equal(await option.getAttribute('data-clicked'), 'yes')
    assert.deepEqual(await page.evaluate(() => scrolls), [])
  })
})

test('clicks a menu that opens with a clip animation and closes on page scroll', { timeout: 30_000 }, async () => {
  await withPage(`
    <style>button { width:120px;height:40px } #menu { clip-path:inset(0 0 100% 0);transition:clip-path .4s } #menu.open { clip-path:inset(0) }</style>
    <button id="open" style="position:absolute;top:200px;left:200px" onclick="menu.hidden=false; requestAnimationFrame(() => menu.classList.add('open'))">Open</button>
    <div id="menu" hidden style="position:absolute;top:260px;left:200px;width:250px;padding-top:250px"><button id="target" onclick="this.dataset.clicked='yes'">Action</button></div>
    <div style="height:2500px"></div>
    <script>addEventListener('scroll', () => menu.hidden = true)</script>
  `, async ({ page, api }) => {
    await api.click(page.locator('#open'))
    await api.click(page.locator('#target'))
    assert.equal(await page.locator('#target').getAttribute('data-clicked'), 'yes')
  })
})

for (const overflow of ['hidden', 'auto']) {
  test(`scrolls a target inside an overflow:${overflow} card out from under a sticky header`, { timeout: 30_000 }, async () => {
    await withPage(`
      <header style="position:sticky;top:0;height:100px;background:#ddd;z-index:3">Header</header>
      <div style="height:800px"></div>
      <section style="border-radius:12px;overflow:${overflow};padding:16px;width:400px"><button onclick="this.dataset.clicked='yes'">Action</button><p>Some text</p></section>
      <div style="height:2000px"></div>
      <script>scrollTo(0, document.querySelector('section').offsetTop - 30)</script>
    `, async ({ page, api }) => {
      const target = page.getByRole('button')
      await api.scroll(target)
      await api.click(target, { duration: 0.01, dwell: 0 })
      assert.equal(await target.getAttribute('data-clicked'), 'yes')
    })
  })
}

})

for (const nested of [false, true]) {
  test(`waits for every page around ${nested ? 'nested sticky iframes' : 'a sticky iframe'} to stop scrolling`, { timeout: 30_000 }, async () => {
    const wrap = (content) => `<main style="height:6000px"><iframe style="display:block;position:sticky;top:-30px;width:400px;height:200px;border:0" srcdoc="${content.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe></main><script>scrollTo(0,1200)</script>`
    const content = '<body style="margin:0"><button id="target" style="height:100px;width:200px">Result</button></body>'
    await withPage(wrap(nested ? wrap(content) : content), async ({ page, api }) => {
      const outer = page.frameLocator('iframe')
      const target = (nested ? outer.frameLocator('iframe') : outer).locator('#target')
      await api.scroll(target)
      const positions = () => Promise.all(page.frames().map((frame) => frame.evaluate(() => [scrollX, scrollY])))
      const stopped = await positions()
      await api.wait(0.6)
      assert.deepEqual(await positions(), stopped)
    })
  })
}

for (const [action, lookups] of [['click', [1, 2]], ['hover', [1]], ['scroll', [1, 2, 3]]]) {
  test(`${action} finds its target again after navigation`, { timeout: 30_000 }, async () => {
    for (const lookup of lookups) {
      await withPage('<button style="margin:100px">Old</button>', async ({ page, api, trace }) => {
        const button = page.locator('button')
        const find = button.elementHandle.bind(button)
        const navigate = () => page.goto('data:text/html,<button style="margin:140px" onpointerenter="this.dataset.entered=1" onclick="this.textContent++">0</button>')
        let count = 0
        button.elementHandle = async options => {
          const element = await find(options)
          if (++count === lookup) {
            // Exercise both a stale handle and a page that changes just after measuring.
            if (action === 'hover') {
              const measure = element.boundingBox.bind(element)
              element.boundingBox = async () => { const box = await measure(); await navigate(); return box }
            } else await navigate()
          }
          return element
        }
        await api[action](button, action === 'scroll' ? undefined : { duration: 0.05, dwell: 0 })
        assert.equal(await button.textContent(), action === 'click' ? '1' : '0')
        assert.equal(trace.clicks.length, action === 'click' ? 1 : 0)
        if (action === 'hover') assert.equal(await button.getAttribute('data-entered'), '1')
      })
    }
  })
}

for (const change of ['navigation', 'replacement']) {
  test(`hover re-aims after ${change} during pointer travel`, async () => {
    await withPage('<button style="margin:100px">Old</button>', async ({ page, api }) => {
      const move = page.mouse.move.bind(page.mouse)
      page.mouse.move = async (x, y) => {
        page.mouse.move = move
        const next = '<button style="margin:200px" onpointerenter="this.textContent=1">New</button>'
        if (change === 'navigation') await page.goto('data:text/html,' + next)
        else await page.setContent(next)
        return move(x, y)
      }
      await api.hover(page.locator('button'), { duration: 0.05 })
      assert.equal(await page.locator('button').textContent(), '1')
    })
  })
}

test('a late navigation during hit testing cannot redirect the click', async () => {
  const original = '<button id="save" style="position:absolute;top:80px;left:80px">Save</button>'
  await withPage(original, async ({ page, api, trace }) => {
    const save = page.locator('#save')
    const find = save.elementHandle.bind(save)
    let count = 0
    save.elementHandle = async options => {
      const element = await find(options)
      if (++count === 2) {
        const ownerFrame = element.ownerFrame.bind(element)
        element.ownerFrame = async () => {
          const frame = await ownerFrame()
          const next = original.replace('id="save"', 'onclick="document.title=1"')
            + '<button id="save" style="margin:200px" onclick="this.textContent++">0</button>'
          await page.goto('data:text/html,' + encodeURIComponent(next))
          return frame
        }
      }
      return element
    }
    await api.click(save, { duration: 0.05, dwell: 0 })
    assert.equal(await page.title(), '')
    assert.equal(await save.textContent(), '1')
    assert.equal(trace.clicks.length, 1)
  })
})

test('re-aims once at a moving control before pressing and never double-submits', async () => {
  for (const shifts of [1, 2]) {
    await withPage('<button style="position:absolute;left:100px;top:100px" onpointerdown="this.textContent++">0</button>', async ({ page, api, trace }) => {
      const button = page.getByRole('button')
      // Chromium can skip the second pointerenter if the pointer jumps straight to the new position.
      // Move the real button as soon as the pointer reaches it, before Traceframe checks the landing.
      const move = page.mouse.move.bind(page.mouse)
      let moved = 0
      page.mouse.move = async (x, y) => {
        await move(x, y)
        if (moved < shifts && await button.evaluate((el, [x, y]) => {
          if (document.elementFromPoint(x, y) !== el) return false
          el.style.left = el.offsetLeft + 140 + 'px'
          return true
        }, [x, y])) moved++
      }
      const click = api.click(button, { duration: 0.05, dwell: 0 })
      if (shifts === 1) await click
      else await assert.rejects(click, { code: 'FLOW_TARGET_MOVED' })
      assert.equal(moved, shifts)
      assert.equal(await button.textContent(), shifts === 1 ? '1' : '0')
      assert.equal(trace.clicks.length, shifts === 1 ? 1 : 0)
    })
  }
})

test('paces a scroll through nested panels and keeps native margin alignment', async () => {
  await withPage(`<main style="margin-top:900px;height:180px;overflow:auto"><section
    style="height:1500px"><h2 style="margin-top:700px;scroll-margin-top:24px">Result</h2>
    </section></main><footer style="height:1200px"></footer>`, async ({ page, api }) => {
    const target = page.getByRole('heading')
    await assert.rejects(api.scroll(target, { duration: -1 }), { code: 'INVALID_FLOW' })
    for (const duration of [0, 0.2, 0.65]) {
      await page.evaluate(() => {
        scrollTo(0, 0)
        document.querySelector('main').scrollTop = 0
        window.positions = []
        document.onscroll = () => positions.push(scrollY)
      })
      const before = performance.now()
      await api.scroll(target, { duration, block: 'start' })
      assert.ok(performance.now() - before >= duration * 1000)
      const { positions, final, inner } = await page.evaluate(() => ({
        positions, final: scrollY, inner: document.querySelector('main').scrollTop,
      }))
      assert.ok(final > 0 && inner > 0)
      assert.ok(Math.abs((await target.boundingBox()).y - 24) < 2)
      if (duration) assert.ok(positions.some(y => y > 0 && y < final), 'an intermediate position was painted')
    }
  })
})

test('a timed scroll glides between snap points with a shorter locator timeout', async () => {
  await withPage('<main style="overflow:auto;height:180px;scroll-snap-type:y mandatory!important"><style>section{height:180px;scroll-snap-align:start}</style><section>A</section><section>B</section><section>C</section></main>', async ({ page, api }) => {
    page.setDefaultTimeout(400)
    await page.locator('main').evaluate(el => {
      window.offsets = []
      el.onscroll = () => offsets.push(el.scrollTop)
    })
    await api.scroll(page.locator('section').last(), { duration: 0.8, block: 'start' })
    const result = await page.locator('main').evaluate(el => [el.scrollTop, el.style.scrollSnapType,
      el.style.getPropertyPriority('scroll-snap-type'), offsets.some(offset => offset % 180 !== 0)])
    assert.deepEqual(result, [360, 'y mandatory', 'important', true])
  })
})

test('replacing the target iframe restores snap styles on its surviving parent panel', async () => {
  await withPage('<style>section{height:180px;scroll-snap-align:start}</style><main style="overflow:auto;height:180px;scroll-snap-type:y mandatory!important"><section></section><section></section><section><iframe srcdoc="<button>Result</button>"></iframe></section></main>', async ({ page, api }) => {
    await page.locator('main').evaluate(panel => {
      panel.onscroll = () => {
        if (panel.scrollTop <= 0 || panel.style.scrollSnapType !== 'none') return
        panel.onscroll = null
        const frame = panel.querySelector('iframe')
        frame.replaceWith(frame.cloneNode(true))
        panel.dataset.replaced = 'true'
      }
    })
    await api.scroll(page.frameLocator('iframe').getByRole('button'), { duration: 0.8, block: 'start' })
    assert.deepEqual(await page.locator('main').evaluate(el => [el.dataset.replaced, el.style.scrollSnapType,
      el.style.getPropertyPriority('scroll-snap-type')]), ['true', 'y mandatory', 'important'])
  })
})

test('timed scrolls to competing snap sections finish in call order and restore the panel', async () => {
  await withPage('<style>section{height:180px;scroll-snap-align:start}</style><main style="overflow:auto;height:180px;scroll-snap-type:y mandatory!important"><section></section><section><button>B</button></section><section><button>A</button></section></main>', async ({ page, api }) => {
    await Promise.all(['A', 'B'].map(name => api.scroll(page.getByRole('button', { name }), { duration: 0.6 })))
    assert.deepEqual(await page.locator('main').evaluate(el => [el.scrollTop, el.style.scrollSnapType,
      el.style.getPropertyPriority('scroll-snap-type')]), [180, 'y mandatory', 'important'])
  })
})
