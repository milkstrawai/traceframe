import test, { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'

import { createFlowApi, createTrace } from '../src/flow.mjs'

let browser
before(async () => { browser = await chromium.launch() })
after(() => browser.close())

async function withPage(html, run) {
  const viewport = { width: 640, height: 480 }
  const page = await browser.newPage({ viewport })
  const controller = new AbortController()
  const trace = createTrace({ x: 20, y: 20 })
  try {
    await page.setContent(html)
    await page.mouse.move(trace.initialPointer.x, trace.initialPointer.y)
    const api = createFlowApi({ page, trace, viewport, clock: Date.now(), signal: controller.signal })
    await run({ page, controller, trace, api })
  } finally {
    await page.close()
  }
}

test('cancelling type stops before the next character', async () => {
  await withPage('<input oninput="cancelTyping()">', async ({ api, page, controller }) => {
    await page.exposeFunction('cancelTyping', () => controller.abort())
    const field = page.locator('input')
    await assert.rejects(api.type(field, 'demo', { delay: 1000 }), { name: 'AbortError' })
    assert.equal(await field.inputValue(), 'd')
    await assert.rejects(api.type(field, ''), { name: 'AbortError' })
  })
})

test('aborting an enabled-state wait cannot deliver a later untraced click', { timeout: 15_000 }, async () => {
  await withPage('<button disabled onclick="this.dataset.clicked = 1">Save</button>', async ({ page, controller, trace, api }) => {
    const waiting = Promise.withResolvers()
    const button = page.getByRole('button')
    const getHandle = button.elementHandle.bind(button)
    button.elementHandle = async (options) => {
      const element = await getHandle(options)
      const wait = element.waitForElementState.bind(element)
      element.waitForElementState = (state, options) => {
        const pending = wait(state, options)
        if (state === 'enabled') waiting.resolve()
        return pending
      }
      return element
    }
    const rejected = assert.rejects(api.click(button, { duration: 0.01, dwell: 0 }))
    await waiting.promise
    controller.abort(new Error('take cancelled'))
    await button.evaluate(node => { node.disabled = false })
    await rejected
    assert.equal(await button.getAttribute('data-clicked'), null)
    assert.equal(trace.clicks.length, 0)
  })
})

test('aborting while waiting for a target prevents subsequent scrolling', { timeout: 15_000 }, async () => {
  await withPage('<div style="height:1800px"></div><button hidden>Later</button>', async ({ page, controller, api }) => {
    const waiting = Promise.withResolvers()
    const button = page.getByRole('button', { includeHidden: true })
    const wait = button.waitFor.bind(button)
    button.waitFor = (options) => {
      const pending = wait(options)
      waiting.resolve()
      return pending
    }
    const rejected = assert.rejects(api.scroll(button))
    await waiting.promise
    controller.abort(new Error('take cancelled'))
    await button.evaluate(node => { node.hidden = false })
    await rejected
    assert.equal(await page.evaluate(() => scrollY), 0)
  })
})

for (const phase of ['scrollend', 'instant']) {
  test(`a suspended iframe respects the action timeout and abort during ${phase}`, { timeout: 20_000 }, async () => {
    for (const cancel of [true, false]) {
      await withPage('<article><iframe srcdoc="<section style=\'margin:1000px 0\'>Result</section>"></iframe></article>', async ({ page, controller, api }) => {
        page.setDefaultTimeout(cancel ? 0 : 1200)
        const target = page.frameLocator('iframe').locator('section')
        await target.evaluate((node, phase) => {
          const wrapper = frameElement.parentElement
          const hide = () => { wrapper.style.contentVisibility = 'hidden' }
          if (phase === 'scrollend') document.addEventListener('scrollend', hide, { once: true })
          const scroll = node.scrollIntoView
          node.scrollIntoView = function (options) {
            wrapper.dataset.scrolls = Number(wrapper.dataset.scrolls || 0) + 1
            const result = scroll.call(this, options)
            if (phase === 'instant' && options.behavior === 'instant') hide()
            return result
          }
        }, phase)
        const reason = new Error('cancel suspended scroll')
        const outcome = api.scroll(target).catch(error => error)
        await page.locator('article[style*="hidden"]').waitFor({ state: 'attached', timeout: 4000 })
        if (cancel) controller.abort(reason)
        let timer
        try {
          const result = await Promise.race([outcome, new Promise(resolve => { timer = setTimeout(resolve, 3500) })])
          if (cancel) assert.equal(result, reason)
          else assert.ok(['FLOW_TARGET_MOVED', 'FLOW_TARGET_OUTSIDE_VIEWPORT'].includes(result?.code), String(result))
        } finally {
          clearTimeout(timer)
          const wrapper = page.locator('article')
          const scrolls = await wrapper.getAttribute('data-scrolls')
          await wrapper.evaluate(node => { node.style.contentVisibility = 'visible' })
          await outcome
          assert.equal(await wrapper.getAttribute('data-scrolls'), scrolls)
        }
      })
    }
  })
}

test('aborting hover while its target is replaced prevents later fulfillment', { timeout: 15_000 }, async () => {
  await withPage('<button style="position:absolute;left:100px;top:80px;width:100px;height:40px">Save</button>', async ({ page, controller, api }) => {
    page.setDefaultTimeout(0)
    await page.getByRole('button').evaluate(node => {
      node.addEventListener('mouseenter', () => { window.removedButton = node; node.remove() }, { once: true })
    })
    const waiting = Promise.withResolvers()
    const button = page.getByRole('button')
    const boundingBox = button.boundingBox.bind(button)
    button.boundingBox = (options) => {
      const pending = boundingBox(options)
      waiting.resolve()
      return pending
    }
    const rejected = assert.rejects(api.hover(button, { duration: 0.03 }), { name: 'AbortError' })
    await waiting.promise
    assert.equal(await button.count(), 0)
    controller.abort(new Error('take cancelled'))
    await page.evaluate(() => document.body.append(window.removedButton))
    await rejected
  })
})

test('cancellation after a press still releases the mouse button', { timeout: 15_000 }, async () => {
  await withPage('<button>Save</button><script>window.events = []; for (const name of ["mousedown", "mouseup"]) document.addEventListener(name, () => events.push(name))</script>', async ({ page, controller, api }) => {
    const down = page.mouse.down.bind(page.mouse)
    page.mouse.down = async () => {
      await down()
      controller.abort(new Error('cancel during press'))
    }
    await assert.rejects(api.click(page.getByRole('button'), { duration: 0.01, dwell: 0 }))
    assert.deepEqual(await page.evaluate(() => events), ['mousedown', 'mouseup'])
  })
})

test('aborting on grab never clicks the source', async () => {
  await withPage('<button onpointerdown="cancelDrag()" onclick="this.textContent=\'clicked\'">Grab</button>', async ({ page, controller, api }) => {
    await page.exposeFunction('cancelDrag', () => controller.abort())
    const button = page.getByRole('button')
    await assert.rejects(api.drag(button, { x: 350, y: 100 }, { dwell: 0 }), { name: 'AbortError' })
    assert.equal(await button.textContent(), 'Grab')
    await button.click()
    assert.equal(await button.textContent(), 'clicked')
  })
})

test('aborting over an accepted native drop target ends the drag without dropping', async () => {
  await withPage(`
    <div draggable="true" style="width:100px;height:40px" ondragend="this.textContent='ended'">Move</div>
    <section style="height:350px" ondragover="event.preventDefault(); cancelDrag()" ondrop="this.textContent='dropped'"></section>
  `, async ({ page, controller, api }) => {
    await page.exposeFunction('cancelDrag', () => controller.abort())
    const target = page.locator('section')
    await assert.rejects(api.drag(page.locator('div'), target, { duration: 0.25, dwell: 0 }), { name: 'AbortError' })
    assert.equal(await page.locator('div').textContent(), 'ended')
    assert.equal(await target.textContent(), '')
  })
})

test('cancelling a pointer drag stops movement and releases the button without dismissing a dialog', async () => {
  await withPage(`<dialog style="inset:0;margin:0;padding:0"><button style="width:100px;height:40px">Move</button></dialog>
    <script>document.querySelector('dialog').showModal()</script>`, async ({ page, controller, trace, api }) => {
    const move = page.mouse.move.bind(page.mouse)
    page.mouse.move = async (...args) => {
      await move(...args)
      controller.abort()
    }
    await page.evaluate(() => {
      window.buttons = []
      document.onmousemove = event => buttons.push(event.buttons)
    })
    await assert.rejects(api.drag(page.getByRole('button'), { x: 440, y: 360 }, { dwell: 0 }))
    await move(20, 20)
    assert.deepEqual(await page.evaluate(() => buttons), [1, 0])
    assert.equal(await page.locator('dialog').isVisible(), true)
    assert.equal(trace.drags.length, 0)
  })
})

test('a cancelled timed scroll stays stopped on the caller page', async () => {
  await withPage('<button style="margin-block:1600px">Result</button>', async ({ page, controller, api }) => {
    const outcome = assert.rejects(api.scroll(page.locator('button'), { duration: 2 }))
    await page.waitForFunction(() => scrollY > 10 && scrollY < 1000)
    controller.abort(new Error('stop scroll'))
    await outcome
    const stopped = await page.evaluate(() => scrollY)
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(await page.evaluate(() => scrollY), stopped)
  })
})
