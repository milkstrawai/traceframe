// Each recorded scene starts with a fresh module graph, including helpers imported
// by its flow. A retake in a long-lived API process must see the edited files.
import { parentPort, workerData } from 'node:worker_threads'
import { publicMessage } from './diagnostics.mjs'
import { recordCommand } from './record.mjs'

// Name the scene in Traceframe's warnings, such as a choppy scroll. Traceframe writes each one whole, and other
// output passes through unchanged.
const write = process.stderr.write
process.stderr.write = (chunk, ...rest) => write.call(process.stderr, typeof chunk === 'string' && chunk.startsWith('traceframe: ')
  ? 'traceframe: ' + workerData.id + ': ' + chunk.slice('traceframe: '.length) : chunk, ...rest)

const controller = new AbortController()
parentPort.once('message', () => controller.abort())
try {
  const take = await recordCommand({
    ...workerData.options,
    signal: controller.signal,
    onProgress: workerData.progress ? event => parentPort.postMessage({ event }) : undefined,
  })
  parentPort.postMessage({ take })
} catch (error) {
  parentPort.postMessage({ failure: { message: publicMessage(error), code: error.code, diagnostics: error.diagnostics } })
} finally {
  parentPort.close()
}
