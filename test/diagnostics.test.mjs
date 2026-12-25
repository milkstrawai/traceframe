import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { addDiagnostics, collectPageMessages, publicMessage, formatFailure, retainedFile, saveFailure } from '../src/diagnostics.mjs'
import { TraceframeError } from '../src/errors.mjs'

test('extracts only exact flow locations across causes, without exposing other error fields', async () => {
  const flow = join(tmpdir(), 'flow (review) #1.mjs')
  const cause = new Error('locator failed')
  cause.stack = `Error: locator failed
    at missingBadge (${pathToFileURL(flow).href}:8:12)
    at async ${flow}:12:3
    at helper (${flow}.other:1:2)
    at other (/unrelated/private-helper.mjs:3:4)
not a frame ${flow}:99:99`
  cause.privateState = { cookie: 'synthetic-do-not-print' }
  const error = new TraceframeError(cause.message, { code: 'FLOW_FAILED', cause })
  error.stack = `TraceframeError: locator failed\n    at wrapper (/internal/capture.mjs:1:2)\n    at missingBadge (${flow}:8:12)`
  cause.cause = error

  assert.equal(await addDiagnostics(error, { flow, recordingTime: 1.25, capturePath: undefined }), error)
  assert.deepEqual(error.diagnostics, {
    flowLocations: [{ file: flow, line: 8, column: 12 }, { file: flow, line: 12, column: 3 }],
    recordingTime: 1.25,
  })
  assert.equal(error.cause, cause)
  assert.doesNotMatch(JSON.stringify(error.diagnostics), /private|synthetic|internal/)
})

test('matches canonical stack paths when the flow was loaded through a symlink', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-locations-'))
  try {
    const path = join(directory, 'actual.mjs')
    const alias = join(directory, 'alias.mjs')
    await writeFile(path, '')
    try { await symlink(path, alias) } catch (error) {
      if (process.platform === 'win32' && error.code === 'EPERM') return t.skip('File symlinks require Windows developer mode or elevation.')
      throw error
    }
    const error = new Error('failed')
    error.stack = `Error: failed\n    at default (${pathToFileURL(await realpath(path)).href}:4:5)`
    await addDiagnostics(error, { flow: alias })
    assert.deepEqual(error.diagnostics.flowLocations, [{ file: alias, line: 4, column: 5 }])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('unavailable stacks and frozen errors do not replace the original failure', async () => {
  const flow = join(tmpdir(), 'flow.mjs')
  const error = new Error('failed')
  error.stack = undefined
  await addDiagnostics(error, { flow })
  assert.deepEqual(error.diagnostics.flowLocations, [])
  const frozen = Object.freeze(new Error('frozen'))
  assert.equal(await addDiagnostics(frozen, { flow }), frozen)
  assert.equal(await addDiagnostics(null, { flow }), null)
})

test('formats only the original message, Traceframe code and selected diagnostics', () => {
  const error = new TraceframeError("locator timed out\nCall log:\n  - waiting for getByText('Saved')\n", {
    code: 'FLOW_FAILED', cause: new Error('synthetic private cause detail'),
  })
  error.diagnostics = {
    flowLocations: [{ file: '/example/flow.mjs', line: 4, column: 9 }],
    recordingTime: 12.345,
    pageMessages: [
      { kind: 'console', text: 'Failed to load resource: net::ERR_CONNECTION_REFUSED (http://localhost:3000/api/invoices)' },
      { kind: 'console', text: 'Could not load invoices.', at: 1.25 },
      { kind: 'exception', text: 'Cannot read the invoice total.\n    at total (app.js:3:7)', at: 2.5 },
    ],
    capturePath: '/example/run/capture.mkv',
    screenshotPath: '/example/run/failure.png',
    failurePath: '/example/run/failure.json',
    extra: 'synthetic private extra detail',
  }
  error.privateState = 'synthetic private state'
  assert.equal(formatFailure(error), `traceframe: [FLOW_FAILED] locator timed out
Call log:
  - waiting for getByText('Saved')
  Flow: /example/flow.mjs:4:9
  Recording time: 12.35 s
  Page, console error: Failed to load resource: net::ERR_CONNECTION_REFUSED (http://localhost:3000/api/invoices)
  Page at 1.25 s, console error: Could not load invoices.
  Page at 2.50 s, uncaught error: Cannot read the invoice total.
  Capture: /example/run/capture.mkv
  Screenshot: /example/run/failure.png
  Details: /example/run/failure.json
`)
})

test('omits unavailable diagnostics and keeps ordinary usage errors concise', () => {
  assert.equal(formatFailure(new Error('Unknown option')), 'traceframe: Unknown option\n')
  assert.equal(formatFailure('plain failure'), 'traceframe: plain failure\n')
  const error = new TraceframeError('not ready', { code: 'READY_FAILED' })
  error.diagnostics = { flowLocations: [] }
  assert.equal(formatFailure(error), 'traceframe: [READY_FAILED] not ready\n')
})

test('callback errors retain timing and artifacts without inventing source locations', async () => {
  const error = new Error('callback failed')
  await addDiagnostics(error, { recordingTime: 0.4, capturePath: '/example/capture.mkv' })
  assert.deepEqual(error.diagnostics, { flowLocations: [], recordingTime: 0.4, capturePath: '/example/capture.mkv' })
})

test('reports a capture as kept only when it holds data', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-retained-'))
  try {
    const empty = join(directory, 'empty.mkv'), full = join(directory, 'capture.mkv')
    await writeFile(empty, '')
    await writeFile(full, 'frames')
    assert.equal(await retainedFile(full), full)
    assert.equal(await retainedFile(empty), undefined)
    assert.equal(await retainedFile(join(directory, 'missing.mkv')), undefined)
    assert.equal(await retainedFile(directory), undefined)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('keeps the last five page errors, without secrets in their URLs, timed from the first frame', () => {
  const listeners = new Map()
  const page = { on: (event, listener) => listeners.set(event, listener), off: (event, listener) => listeners.get(event) === listener && listeners.delete(event) }
  const consoleMessage = (type, text, url = 'http://localhost:3000/app.js') => ({ type: () => type, text: () => text, location: () => ({ url }) })
  const messages = collectPageMessages()
  messages.watch(page)
  messages.watch(page)
  const emit = (event, value) => listeners.get(event)(value)
  emit('console', consoleMessage('error', 'Before the first frame.'))
  const clock = Date.now() + 1
  while (Date.now() <= clock);
  emit('console', consoleMessage('warning', 'Not an error.'))
  emit('console', consoleMessage('error', 'Failed to load resource: the server responded with a status of 500 ()', 'https://api.example.test/v1/invoices?token=secret#top'))
  emit('pageerror', new Error('Cannot read https://cdn.example.test/data.json?signature=abc.'))
  for (const n of [1, 2, 3]) emit('console', consoleMessage('error', `Retry ${n}.`))
  const report = messages.report(clock)
  assert.deepEqual(report.map(({ kind, text }) => [kind, text]), [
    ['console', 'Failed to load resource: the server responded with a status of 500 () (https://api.example.test/v1/invoices)'],
    ['exception', 'Cannot read https://cdn.example.test/data.json'],
    ['console', 'Retry 1.'], ['console', 'Retry 2.'], ['console', 'Retry 3.'],
  ])
  assert.ok(report.every(({ at }) => at >= 0))
  messages.stop()
  assert.equal(listeners.size, 0)
})

test('a message from before the first frame has no time', () => {
  const listeners = new Map()
  const messages = collectPageMessages()
  messages.watch({ on: (event, listener) => listeners.set(event, listener), off() {} })
  listeners.get('pageerror')(new Error('Too early.'))
  assert.deepEqual(messages.report(Date.now() + 1000), [{ kind: 'exception', text: 'Too early.' }])
  assert.deepEqual(messages.report(undefined), [{ kind: 'exception', text: 'Too early.' }])
})

test('removes secrets from URLs that hold parentheses, and the data from data URLs', () => {
  const listeners = new Map()
  const messages = collectPageMessages()
  messages.watch({ on: (event, listener) => listeners.set(event, listener), off() {} })
  const error = (text, url = '') => listeners.get('console')({ type: () => 'error', text: () => text, location: () => ({ url }) })
  error('Failed to load resource: the server responded with a status of 404 ()', 'https://api.example.test/v1/users(1)?token=secret')
  error('Bad filter at https://api.example.test/items?filter=eq(a,1)&key=secret, retrying.')
  error('See https://en.example.test/wiki/Slider_(control) for help.')
  error('Cannot load data:image/png;base64,c2VjcmV0 in the chart.')
  error('Failed to load resource: net::ERR_FAILED')
  assert.deepEqual(messages.report(undefined).map(({ text }) => text), [
    'Failed to load resource: the server responded with a status of 404 () (https://api.example.test/v1/users(1))',
    'Bad filter at https://api.example.test/items retrying.',
    'See https://en.example.test/wiki/Slider_(control) for help.',
    'Cannot load data:…',
    'Failed to load resource: net::ERR_FAILED',
  ])
  error("Missing 'https://cdn.example.test/it's.png?sig=secret' and url_https://api.example.test/v1?token=secret.")
  error('Bad script data:text/javascript,alert(1);token=secret here, and ...https://user:secret@api.example.test/x).')
  error('Failed to load resource: the server responded with a status of 404 ()', 'https://api.example.test/items?filter=eq(a,1)')
  error('Request failed: {"url":"https://api.example.test/x?id=1","status":500,"detail":"quota"} for data:text/html,<h1>secret</h1>')
  assert.deepEqual(messages.report(undefined).slice(-4).map(({ text }) => text), [
    "Missing 'https://cdn.example.test/it's.png and url_https://api.example.test/v1",
    'Bad script data:…',
    'Failed to load resource: the server responded with a status of 404 () (https://api.example.test/items)',
    'Request failed: {"url":"https://api.example.test/x for data:…',
  ])
  // A password can hold an @, a second URL can follow the first, and a data URL's type can hold a colon.
  error("Retry https://alice@corp.test:p@ss@api.example.test/v1?tok=1 from ['https://a.test/x','https://user:secret@b.test/y'].")
  error('Load https://a.test/x,data:text/plain;name=a:b,secret,https://b.test/y,data:text/html,<h1>"secret"</h1> failed.')
  // A data URL glued to a word, and data: in a user name, a password or a host.
  error('Saw url_data:text/plain,secret and https://user-data:p@ss-data:secret@host.test/path, but no metadata: here.')
  error('Icons ["https://assets.data:8443","data:,icon@2x.svg"] and {"url":"https://api.example.test/x?id=1","status":500} failed.')
  assert.deepEqual(messages.report(undefined).slice(-4).map(({ text }) => text), [
    "Retry https:… from ['https:…",
    'Load https://a.test/x,data:…',
    'Saw url_data:…',
    'Icons ["https:…',
  ])
  // A query before a data URL, a data URL with a space, punctuation as a value, a mailto link, and no data: at all.
  error('Open https://a.test/x?y=1,data:text/html,<h1>secret</h1> now')
  error('Img {"src":"data:text/html,<p>hello secret</p>"} failed')
  error('Retry https://a.test/x?pw=))) and mailto:a@b.test?subject=secret&body=secret then.')
  error('Saw https://user-data:p@ss-data:secret@host.test/path, but no metadata: here.')
  // Web URLs with fewer slashes, which browsers accept.
  error('Fetch https:/api.example.test/x?token=secret and https:user:secret@api.example.test/y#secret failed.')
  assert.deepEqual(messages.report(undefined).slice(-5).map(({ text }) => text), [
    'Open https://a.test/x…',
    'Img {"src":"data:…',
    'Retry https://a.test/x and mailto:… then.',
    'Saw https:…',
    'Fetch https:/api.example.test/x and https:… failed.',
  ])
  // A scheme ending in data:, a triple slash, a list holding a password and a data URL, and a host before its port.
  error('See a.data:text/html,secret now')
  error('Error: Cannot parse the header: unexpected token at line 3:12, see about:blank#section and https:///u:p@h.test/x.')
  error('List https://a.test,data:text/plain,secret@x/rest and data: spaced payload')
  error('Request to localhost:3000/api?token=secret failed: Error: timeout at 12:30:45.')
  assert.deepEqual(messages.report(undefined).slice(-4).map(({ text }) => text), [
    'See a.data:…',
    'Error: Cannot parse the header: unexpected token at line 3:12, see about:blank and https:…',
    'List https:…',
    'Request to localhost:3000/api failed: Error: timeout at 12:30:45.',
  ])
  // A data URL after an e-mail address in a list, and data: before a space or tab.
  error("Load ['https://a.test','data:,alias@example.test,secret'] and data: ,secret")
  error('Load data:\ttext/plain,secret')
  // A scheme over 32 characters, a URL without a scheme, an escaped quote in JSON, and a non-breaking space.
  error(`Open ${'s'.repeat(40)}://example.test/a?token=secret and //example.test/b?token=secret now.`)
  error(JSON.stringify({ url: 'https://example.test/a?token=first"secret#secret' }))
  error('Open https://user:pa\u00a0ss@example.test/a?token=secret now.')
  assert.deepEqual(messages.report(undefined).slice(-5).map(({ text }) => text), [
    "Load ['https:…",
    'Load data:…',
    `Open ${'s'.repeat(40)}://example.test/a and //example.test/b now.`,
    '{"url":"https://example.test/a',
    'Open https:… now.',
  ])
  // Quotes and angle brackets in a URL, and a URL without a scheme, with a host before its port, or with an @ that
  // starts a path segment.
  error(`GET https://api.example.test/items?filter=${JSON.stringify({ status: 'open' })}&token=secret, and ${JSON.stringify({ login: 'https://user:first<secret@example.test/a' })}`)
  error('GET /api/items?token=secret, ./a?token=secret and ../b#secret, and \\\\user:secret@example.test/a too.')
  error('Ping 127.0.0.1:3000/health?token=secret, [::1]:3000?token=secret and localhost:3000#secret at 12:30:45.')
  error('Failed to load resource: net::ERR_CONNECTION_REFUSED', 'http://localhost:5173/@vite/client?token=secret')
  error('Failed to load resource: net::ERR_FAILED', "javascript:alert('a b')#secret")
  assert.deepEqual(messages.report(undefined).slice(-5).map(({ text }) => text), [
    'GET https://api.example.test/items and {"login":…',
    'GET /api/items ./a and ../b and \\\\… too.',
    'Ping 127.0.0.1:3000/health [::1]:3000 and localhost:3000 at 12:30:45.',
    'Failed to load resource: net::ERR_CONNECTION_REFUSED (http://localhost:5173/@vite/client)',
    "Failed to load resource: net::ERR_FAILED (javascript:alert('a b'))",
  ])
  // A tab or line break in a URL, which the browser removes, and a data URL after an escaped line break or a style.
  error('Request failed: https://example.test/a?token=first\tsecret and https://example.test/b#first\nsecret')
  error('Request failed: https://user:first\tsecret@example.test/a\nand https://example.test/c?token=first\vsecret')
  error(JSON.stringify({ detail: 'Preview failed\ndata:image/png;base64,c2VjcmV0' }))
  error('%cdata:image/png;base64,c2VjcmV0 color: red')
  assert.deepEqual(messages.report(undefined).slice(-4).map(({ text }) => text), [
    'Request failed: https://example.test/a and https://example.test/b',
    'Request failed: https:… https://example.test/c',
    '{"detail":"Preview failed\\ndata:…',
    '%cdata:…',
  ])
  // A data URL after a longer escape, a terminal colour or no space, and a word that ends in data: too.
  error(JSON.stringify({ detail: 'Preview failed\vdata:text/plain,secret' }))
  error(`Preview failed: ${encodeURI('\ndata:text/plain,secret')}`)
  error('Preview failed: \u001b[31mdata:image/png;base64,c2VjcmV0\u001b[0m')
  error('Load failed for imagedata:image/png;base64,c2VjcmV0')
  error('Cannot parse metadata: unexpected token')
  assert.deepEqual(messages.report(undefined).slice(-5).map(({ text }) => text), [
    '{"detail":"Preview failed\\u000bdata:…',
    'Preview failed: %0Adata:…',
    'Preview failed: \u001b[31mdata:…',
    'Load failed for imagedata:…',
    'Cannot parse metadata:…',
  ])
})

test('keeps the Playwright summary and locator without colored or plain call log details', () => {
  for (const color of ['', '\x1b[2m']) {
    const request = `apiRequestContext.get: socket hang up\n${color}Call log:\n${color}  - → GET /?secret\n${color}    - cookie: secret\n`
    assert.equal(publicMessage(new Error(request)), 'apiRequestContext.get: socket hang up')
    const fill = `locator.fill: Timeout\nCall log:\n${color}  - waiting for locator('input')\n${color}  - fill("secret")\nsecret")\n${color}    - element is not enabled`
    assert.equal(publicMessage(new Error(fill)), "locator.fill: Timeout\nCall log:\n  - waiting for locator('input')\n    - element is not enabled")
  }
  assert.equal(publicMessage(new Error('page.goto: net::ERR_FAILED at https://app.test/path?secret\nCall log:\n  - navigating to /?secret')), 'page.goto: net::ERR_FAILED at https://app.test/path')
  assert.equal(publicMessage(new Error('page.waitForURL: Timeout\n=== logs ===\n  navigated to "/callback?secret"')), 'page.waitForURL: Timeout')
  assert.equal(publicMessage(new Error('locator.fill: strict mode violation: resolved to 2 elements:\n  1) <input value="secret">\nCall log:\n  - waiting')),
    'locator.fill: strict mode violation: resolved to 2 elements. Use a more specific locator.')
  assert.equal(publicMessage(new Error('Flow failed\nExpected 2 items.')), 'Flow failed\nExpected 2 items.')
})

test('a browser launch failure keeps the cause from stderr without the launch arguments', () => {
  const message = 'browserType.launch: Target page, context or browser has been closed'
  const reason = '[pid=41][err] error while loading shared libraries: libsynthetic.so.1'
  const error = new Error(`${message}\nBrowser logs:\n\n<launching> browser --secret\n${reason}\nCall log:\n  - <launching> browser --secret`)
  assert.equal(publicMessage(error), `${message}\n${reason}`)
})

test('invalid JSON never quotes response data in a public message', async () => {
  await assert.rejects(new Response('secret response').json(), error => {
    assert.equal(publicMessage(error), 'Expected valid JSON.')
    assert.equal(publicMessage(new Error(`page.evaluate: ${error.stack}`)), 'page.evaluate: SyntaxError: Expected valid JSON.')
    assert.equal(publicMessage(`Loading invoices failed: ${error.message}`), 'Loading invoices failed: Expected valid JSON.')
    return true
  })
})

test('saves failure.json for any thrown value, and never replaces the failure', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'traceframe-failure-json-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const path = join(directory, 'failure.json')
  const read = async () => JSON.parse(await readFile(path, 'utf8'))
  const error = Object.assign(new TraceframeError('not ready', { code: 'READY_FAILED' }), { diagnostics: { flowLocations: [] } })
  await saveFailure(error, path)
  assert.deepEqual(await read(), { code: 'READY_FAILED', message: 'not ready', flowLocations: [] })
  assert.equal(error.diagnostics.failurePath, path)
  await saveFailure('plain failure', path)
  assert.deepEqual(await read(), { message: 'plain failure' })
  const callback = new Error('apiRequestContext.get: 403\nResponse text:\nsecret\nCall log:\n  - cookie: secret')
  await saveFailure(callback, path)
  assert.deepEqual(await read(), { message: 'apiRequestContext.get: 403' })
  assert.equal(formatFailure(callback), 'traceframe: apiRequestContext.get: 403\n')
  assert.match(callback.message, /secret/)
  // A frozen error, or frozen diagnostics, keeps the file without the path.
  await saveFailure(Object.freeze(new Error('frozen')), path)
  assert.deepEqual(await read(), { message: 'frozen' })
  const held = Object.assign(new Error('held'), { diagnostics: Object.freeze({ flowLocations: [] }) })
  await saveFailure(held, path)
  assert.deepEqual(await read(), { message: 'held', flowLocations: [] })
  assert.equal(held.diagnostics.failurePath, undefined)
})

test('removes secrets from a long token in linear time', () => {
  const listeners = new Map()
  const messages = collectPageMessages()
  messages.watch({ on: (event, listener) => listeners.set(event, listener), off() {} })
  const started = performance.now()
  listeners.get('pageerror')(new Error('a.'.repeat(200_000)))
  listeners.get('pageerror')(new Error('https://example.test/' + 'x'.repeat(200_000) + '?token=secret'))
  listeners.get('pageerror')(new Error('data:'.repeat(80_000)))
  listeners.get('pageerror')(new Error('a:"'.repeat(150_000)))
  listeners.get('pageerror')(new Error(('s'.repeat(31) + '-').repeat(15_000) + '\u00a0'.repeat(100_000)))
  listeners.get('pageerror')(new Error('/@\\a"'.repeat(100_000)))
  assert.ok(performance.now() - started < 2000)
  assert.ok(!messages.report(undefined).some(({ text }) => text.includes('secret')))
})
