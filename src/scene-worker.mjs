// Each recorded scene starts with a fresh module graph, including helpers imported
// by its flow. A retake in a long-lived API process must see the edited files.
import { parentPort, workerData } from 'node:worker_threads'
import { record } from './record.mjs'

const controller = new AbortController()
parentPort.once('message', () => controller.abort())
try {
  const take = await record({
    ...workerData.options,
    signal: controller.signal,
    onProgress: workerData.progress ? event => parentPort.postMessage({ event }) : undefined,
  })
  parentPort.postMessage({ take })
} catch (error) {
  parentPort.postMessage({ failure: { message: error.message, code: error.code, diagnostics: error.diagnostics } })
} finally {
  parentPort.close()
}
