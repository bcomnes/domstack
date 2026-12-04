/**
 * One-shot worker used in watch mode to resolve `global.vars.*`'s `browser`
 * export outside Node's main-thread ESM cache. Running in a fresh worker lets
 * edits to `global.vars.*` (and its imports) take effect on watch rebuilds
 * without leaking cached modules into the main process.
 *
 * Values are serialized with `JSON.stringify` inside the worker so the payload
 * crosses `postMessage` as plain esbuild `define` strings, preserving `toJSON`
 * behavior and avoiding structured-clone failures on non-cloneable values.
 */
import { parentPort, workerData } from 'node:worker_threads'
import { resolveVars } from '../build-pages/vars/resolve-vars.js'

/** @type {{ varsPath: string }} */
const { varsPath } = workerData

const browserVars = await resolveVars({
  varsPath,
  key: 'browser',
})

/** @type {Record<string, string>} */
const defines = {}
for (const [k, v] of Object.entries(browserVars)) {
  defines[k] = JSON.stringify(v)
}

parentPort?.postMessage(defines)
