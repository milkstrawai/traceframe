import { realpath, stat, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { stripVTControlCharacters } from 'node:util'

import { TraceframeError } from './errors.mjs'

// How many of the page's latest messages a failure reports, and how much of each.
const PAGE_MESSAGES = 5
const MESSAGE_LENGTH = 500

// Only report the supplied flow's locations, never the rest of a stack or error object.
export async function addDiagnostics(error, { flow, helperCalls, ...details }) {
  if (!(error instanceof Error)) return error
  try {
    const flowLocations = []
    if (flow) {
      const paths = new Set([flow, await realpath(flow).catch(() => flow)])
      const names = [...paths].flatMap((path) => [path, pathToFileURL(path).href])
      const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      const location = new RegExp(`^\\s+at (?:async )?(?:.+ \\()?(${escaped.join('|')}):(\\d+):(\\d+)\\)?$`)
      const seenErrors = new Set()
      const seenLocations = new Set()
      for (let current = error; current instanceof Error && !seenErrors.has(current); current = current.cause) {
        seenErrors.add(current)
        for (const frame of [current.stack, helperCalls?.get(current)?.stack].join('\n').split('\n')) {
          const match = frame.match(location)
          if (!match || seenLocations.has(`${match[2]}:${match[3]}`)) continue
          seenLocations.add(`${match[2]}:${match[3]}`)
          flowLocations.push({ file: flow, line: Number(match[2]), column: Number(match[3]) })
        }
      }
    }
    error.diagnostics = { flowLocations, ...Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined)) }
  } catch {
    // A frozen error or an unavailable stack must not replace the original failure.
  }
  return error
}

// The latest console errors and uncaught exceptions of the pages it watches, which often explain a step that waited in
// vain. Chromium logs each failed load, HTTP error and refused connection as a console error. `watch(page)` adds a
// page, `stop()` stops watching them all, and `report(clock)` gives the messages oldest first, each from the first
// frame on with its time in seconds from it.
export function collectPageMessages() {
  const messages = []
  const pages = new Set()
  const add = (kind, text) => {
    text = withoutSecrets(publicMessage(text))
    messages.push({ kind, text: text.length > MESSAGE_LENGTH ? text.slice(0, MESSAGE_LENGTH) + '…' : text, time: Date.now() })
    if (messages.length > PAGE_MESSAGES) messages.shift()
  }
  const listeners = {
    console(message) {
      if (message.type() !== 'error') return
      // A failed load names its resource only in the message's location.
      const text = message.text(), { url } = message.location()
      add('console', url && text.startsWith('Failed to load resource') ? `${text} (${cleanUrl(url)[0]})` : text)
    },
    pageerror: error => add('exception', error.message),
  }
  const each = (page, method) => { for (const [event, listener] of Object.entries(listeners)) page[method](event, listener) }
  return {
    watch(page) {
      if (!pages.has(page)) each(page, 'on')
      pages.add(page)
    },
    stop() {
      for (const page of pages) each(page, 'off')
      pages.clear()
    },
    report(clock) {
      return messages.map(({ time, ...message }) => clock === undefined || time < clock ? message : { ...message, at: Math.round(time - clock) / 1000 })
    },
  }
}

// A URL, or anything like one, starts with a run of letters, digits and + . : [ ] - that holds a colon, as in https:,
// mailto:, localhost:3000 or [::1]:3000, or with slashes or backslashes, as in /api or //host. Each match takes the
// whole run, which keeps the search linear. A URL can hold quotes, as in a query of JSON, so it runs to the end of its
// word. Only a space ends a word, since the browser removes tabs and line breaks from a URL and takes other spaces in.
const URL_START = /[a-z0-9+.:[\]-]+|[/\\]+/gi

// A URL, or anything like one, without what can hold a token, and whether it holds a data URL. With an @ it keeps only
// its scheme, since a user name and password come before one, unless the @ starts a path segment, as in /@vite/client.
// Otherwise it loses its query and fragment, and a data URL loses its type and data. A data URL starts at any data:,
// since an escape such as \n, \u000b or %0A, a console style such as %c, or a missing space can join it to the text
// before; so does a word such as metadata:.
function cleanUrl(url) {
  const data = url.search(/data:/i)
  if (/(?<!\/)@/.test(url)) return [`${url.match(/^(?:[/\\]+|[^:]*:)/)?.[0] ?? ''}…`, data >= 0]
  return [data < 0 ? url.replace(/[?#].*/s, '') : `${url.slice(0, data + 5).replace(/[?#].*/s, '')}…`, data >= 0]
}

// `text` without what in its URLs can hold a token: user names and passwords, queries and fragments, and data. The
// text ends at a data URL, since its data can hold anything, quotes and spaces too.
function withoutSecrets(text) {
  let ended = false
  text = text.replace(/[^ ]+/g, word => {
    if (ended) return ''
    URL_START.lastIndex = 0
    for (let name; (name = URL_START.exec(word)); ) {
      if (!name[0].includes(':') && !/^[/\\]/.test(name[0])) continue
      const [url, data] = cleanUrl(word.slice(name.index))
      ended = data
      return word.slice(0, name.index) + url
    }
    return word
  })
  return ended ? text.trimEnd() : text
}

// A relative URL may contain queries, fragments and even "]". Mask through the last bracket,
// leaving ordinary labels like "Discard changes?" and CSS selectors like li:has(#total) alone.
export function describeLocator(locator) {
  const text = String(locator).replace(/(\b(?:href|src|(?<!-)action)\s*[*^$|~]?=).*\]/is, '$1…]')
  return /[/\\@]|data:/i.test(text) ? withoutSecrets(text) : text
}

// Playwright includes DOM previews, typed text, request headers and response bodies in failures.
// Keep the summary, initial locator and fixed actionability reasons. Values can span lines.
export function publicMessage(error) {
  let message = String(error instanceof Error ? error.message : error)
  // V8 can quote the input in a JSON.parse failure, even across page.evaluate() without a call log.
  const token = message.indexOf('Unexpected token')
  if (token !== -1 && message.includes('is not valid JSON', token)) message = message.slice(0, token) + 'Expected valid JSON.'
  const text = stripVTControlCharacters(message)
  if (!/\n(?:Call log:|=+ logs =+|Response text:)\r?\n/.test(text)) return message
  const [summary, heading, first] = text.split(/\r?\n/, 3)
  // A missing system library, for example, is only named on the browser's stderr.
  if (heading === 'Browser logs:' && summary.startsWith('browserType.launch:')) {
    const errors = text.split('\n').filter(line => /^\[pid=\d+\]\[err\]/.test(line))
    return [summary, ...errors].map(withoutSecrets).join('\n')
  }
  const reason = withoutSecrets(summary).replace(/(resolved to \d+ elements):$/, '$1. Use a more specific locator.')
  if (heading !== 'Call log:' || !/^ +- waiting for (?:getBy\w+|locator|frameLocator)\(/.test(first)) return reason
  const state = text.match(/^ +- element is not (?:enabled|visible|editable|stable)$/m)
  return [reason, 'Call log:', withoutSecrets(first), ...(state ? [state[0]] : [])].join('\n')
}

// failure.json in a run directory: the error's code, message and diagnostics, and its path in diagnostics.failurePath.
// Best effort, like the screenshot. A thrown string, or a frozen error, keeps its file without the path.
export async function saveFailure(error, path) {
  try {
    const message = publicMessage(error)
    const report = error instanceof Error ? { code: error.code, message, ...error.diagnostics } : { message }
    await writeFile(path, JSON.stringify(report, null, 2) + '\n')
    error.diagnostics.failurePath = path
  } catch {
    // Neither a failed write nor a frozen error may replace the original failure.
  }
}

export async function retainedFile(path) {
  const info = await stat(path).catch(() => undefined)
  return info?.isFile() && info.size > 0 ? path : undefined
}

export function formatFailure(error) {
  const message = publicMessage(error)
  const code = error instanceof TraceframeError && error.code ? `[${error.code}] ` : ''
  const lines = [`traceframe: ${code}${message.trimEnd()}`]
  const diagnostics = error?.diagnostics
  for (const { file, line, column } of diagnostics?.flowLocations ?? []) {
    lines.push(`  Flow: ${file}:${line}:${column}`)
  }
  if (Number.isFinite(diagnostics?.recordingTime)) lines.push(`  Recording time: ${diagnostics.recordingTime.toFixed(2)} s`)
  for (const { kind, text, at } of diagnostics?.pageMessages ?? []) {
    const label = { console: 'console error', exception: 'uncaught error' }[kind]
    lines.push(`  Page${at === undefined ? '' : ` at ${at.toFixed(2)} s`}, ${label}: ${text.split('\n')[0]}`)
  }
  if (diagnostics?.capturePath) lines.push(`  Capture: ${diagnostics.capturePath}`)
  if (diagnostics?.screenshotPath) lines.push(`  Screenshot: ${diagnostics.screenshotPath}`)
  if (diagnostics?.failurePath) lines.push(`  Details: ${diagnostics.failurePath}`)
  return `${lines.join('\n')}\n`
}
