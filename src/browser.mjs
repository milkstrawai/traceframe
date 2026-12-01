import { access, constants, readdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { chromium } from 'playwright'

import { TraceframeError } from './errors.mjs'
import { withDeadline } from './deadline.mjs'

const { version: PLAYWRIGHT_VERSION } = createRequire(import.meta.url)('playwright/package.json')
const GPU_VENDORS = new Map([[0x8086, 'Intel GPU'], [0x10de, 'NVIDIA GPU'], [0x1002, 'AMD GPU'], [0x106b, 'Apple GPU']])
const GRAPHICS_CHECK_TIMEOUT = 5_000
const GRAPHICS_DETACH_TIMEOUT = 1_000
const SOFTWARE_RENDERER = /swiftshader|llvmpipe|softpipe|lavapipe|software|basic render|\bwarp\b/i

// Chromium launch arguments for hardware rendering, or for a caller that explicitly chooses software.
export function chromiumGpuArgs(mode = 'auto') {
  if (mode === 'off') return ['--disable-gpu', '--disable-accelerated-video-decode']
  if (mode !== 'auto') throw new TraceframeError('GPU must be auto or off.', { code: 'INVALID_CONFIG' })
  return [
    '--enable-gpu',
    ...(process.platform === 'linux' ? ['--use-angle=gl-egl'] : []),
    // Headless Linux cannot use GPU-decoded frames. Windows hardware decoding is unverified.
    ...(process.platform === 'darwin' ? [] : ['--disable-accelerated-video-decode']),
  ]
}

export async function launchBrowser(config, { handleSignals, signal }) {
  const baseArgs = [
    ...(config.scale === 2 ? ['--force-device-scale-factor=2'] : []),
    // The headless shell sizes DOM fullscreen from its window (800×600 pixels by default).
    // Match the recording's pixel size so a fullscreen page keeps the requested viewport.
    `--window-size=${config.video.width},${config.video.height}`,
  ]
  async function launch(mode) {
    try {
      return await chromium.launch({
        executablePath: config.browser,
        args: [...baseArgs, ...chromiumGpuArgs(mode)],
        handleSIGINT: handleSignals,
        handleSIGTERM: handleSignals,
        handleSIGHUP: handleSignals,
      })
    } catch (error) {
      throw missingBrowserError(error, config.browser) ?? error
    }
  }

  if (config.gpu === 'off') return { browser: await launch('off'), graphics: { hardwareAccelerated: false } }

  // Decide before navigation or ready(): application preparation runs only once.
  const candidate = await launch('auto')
    .catch(error => { if (error.code === 'PLAYWRIGHT_RUNTIME_MISSING') throw error })
  const graphics = candidate ? await inspectGraphics(candidate, signal) : { hardwareAccelerated: false, fallbackReason: 'gpu-launch-failed' }
  if (graphics.hardwareAccelerated) return { browser: candidate, graphics }
  if (!signal.aborted) await checkLocalRenderDevice(graphics)
  await candidate?.close()
  // The launch or check may have stopped because the caller cancelled.
  signal.throwIfAborted()
  return { browser: await launch('off'), graphics }
}

export async function launchDrawingBrowser(executablePath, signal) {
  signal?.throwIfAborted()
  try {
    return await chromium.launch({ executablePath, args: ['--disable-gpu'],
      handleSIGINT: !signal, handleSIGTERM: !signal, handleSIGHUP: !signal })
  } catch (error) {
    throw missingBrowserError(error, executablePath) ?? error
  }
}

// Playwright's error for a missing browser executable, as one that says what to install; undefined for other errors.
export function missingBrowserError(error, executablePath) {
  if (!/Executable doesn't exist/i.test(error.message)) return undefined
  const message = executablePath
    ? `Configured browser executable is unavailable: ${executablePath}`
    : `Playwright Chromium is not installed. Run \`npx playwright@${PLAYWRIGHT_VERSION} install --only-shell chromium\`, or pass --browser to a Chrome executable.`
  return new TraceframeError(message, { code: 'PLAYWRIGHT_RUNTIME_MISSING', cause: error })
}

// Use only browser-reported information here. A caller-owned browser can run on another machine.
export async function inspectGraphics(browser, signal) {
  const unavailable = { hardwareAccelerated: false, fallbackReason: 'graphics-check-unavailable' }
  if (!browser) return unavailable
  let session
  try {
    const { gpu } = await withDeadline(async (deadline) => {
      const opened = await browser.newBrowserCDPSession()
      if (deadline.aborted) {
        // A session that opens after cancellation still belongs to this check.
        await opened.detach().catch(() => {})
        deadline.throwIfAborted()
      }
      session = opened
      return session.send('SystemInfo.getInfo')
    }, GRAPHICS_CHECK_TIMEOUT, new Error('Graphics check timed out.'), signal)
    const compositing = gpu.featureStatus?.gpu_compositing
    const renderer = gpu.auxAttributes?.glRenderer
    if (!compositing || !renderer) return unavailable
    if (!compositing.startsWith('enabled') || SOFTWARE_RENDERER.test(renderer)) {
      const adapter = reportedAdapter(gpu.devices)
      return { hardwareAccelerated: false, fallbackReason: 'software-rendering', ...(adapter && { adapter }) }
    }
    return { hardwareAccelerated: true, renderer }
  } catch {
    return unavailable
  } finally {
    // Closing a managed Chromium while detach is pending can stall shutdown on Windows.
    // A disconnected browser can also leave detach pending indefinitely.
    if (session) await withDeadline(() => session.detach(), GRAPHICS_DETACH_TIMEOUT, new Error('Graphics detach timed out.')).catch(() => {})
  }
}

function reportedAdapter(devices = []) {
  let vendor
  for (const { deviceString, vendorId, vendorString } of devices) {
    const name = deviceString?.trim()
    if (name && !SOFTWARE_RENDERER.test(name)) return name
    vendor ??= GPU_VENDORS.get(vendorId)
    // A driver vendor on its own (e.g. Mesa or SwiftShader's Google) doesn't identify a GPU.
    const label = vendorString?.trim()
    if (!vendor && label && !SOFTWARE_RENDERER.test(label) && !/\b(google|mesa|microsoft|vmware)\b/i.test(label)) {
      vendor = label
    }
  }
  return vendor
}

// Only managed browsers are known to run on this host. An inaccessible device file and
// an absent device file need different remedies, even though both have the same fallbackReason.
async function checkLocalRenderDevice(graphics) {
  if (process.platform !== 'linux') return
  // A container can see the host's adapter in sysfs even when its device node is absent.
  if (!graphics.adapter) {
    const entries = await readdir('/sys/class/drm').catch(() => [])
    for (const card of entries.filter(name => /^card\d+$/.test(name))) {
      const vendor = await readFile(`/sys/class/drm/${card}/device/vendor`, 'utf8').catch(() => '')
      const adapter = GPU_VENDORS.get(Number(vendor))
      if (adapter) {
        graphics.adapter = adapter
        break
      }
    }
  }
  if (graphics.fallbackReason !== 'software-rendering') return
  const names = await readdir('/dev/dri').catch(() => [])
  const nodes = names.filter(name => /^renderD\d+$/.test(name))
  let denied = 0
  for (const node of nodes) {
    try {
      await access(`/dev/dri/${node}`, constants.R_OK | constants.W_OK)
      return
    } catch (error) {
      if (error.code === 'EACCES' || error.code === 'EPERM') denied++
    }
  }
  graphics.fallbackReason = 'gpu-device-unavailable'
  if (denied && denied === nodes.length) graphics.deviceAccess = 'permission-denied'
}

// The recording summary gives the observed fallback and a next step.
export function graphicsAdvice(graphics, callerOwned) {
  if (!graphics.fallbackReason) return undefined
  if (callerOwned && graphics.fallbackReason === 'graphics-check-unavailable') {
    return 'GPU acceleration could not be verified. Check the renderer in chrome://gpu on the browser host.'
  }
  const outcome = callerOwned ? 'Chromium reported a software renderer or compositor' : 'Chromium used software rendering'
  const adapter = graphics.adapter ? ` (${graphics.adapter} detected)` : ''
  let action
  if (graphics.deviceAccess === 'permission-denied') {
    action = 'The recording account was denied access to the GPU render device. Check its permissions and verify acceleration with a short take.'
  } else if (graphics.fallbackReason === 'gpu-device-unavailable') {
    action = 'No GPU render device was accessible. Check that the recording account can read and write a /dev/dri/renderD* device.'
  } else if (graphics.fallbackReason === 'graphics-check-unavailable') {
    action = 'GPU acceleration could not be verified at launch. Check chrome://gpu with the same Chromium settings.'
  } else if (graphics.fallbackReason === 'gpu-launch-failed') {
    action = 'The GPU-enabled launch failed. Rerun with DEBUG=pw:browser to inspect the launch error.'
  } else {
    action = callerOwned
      ? 'If you intended to use GPU compositing, check GPU access and Chromium launch flags on the browser host.'
      : 'Check the compositing status and reported problems in chrome://gpu on the recording machine.'
  }
  return `${outcome}${adapter}. ${action}`
}
