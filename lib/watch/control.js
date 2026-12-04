/**
 * @import { Socket } from 'node:net'
 * @import { DomStackOpts } from '../builder.js'
 */

import { lstat, mkdir } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'

import { join } from 'node:path'
import { parseCopyEntry } from '../helpers/copy-entry.js'
import { resolveCanonicalPath } from '../helpers/path.js'
import { isPlainObject, isStringArray } from '../helpers/type-guards.js'

const connectTimeout = 1000
const rebuildTimeout = 120_000
const shutdownTimeout = 30_000
const maxMessageLength = 65_536

/**
 * Normalized snapshot of output-affecting build options exchanged over the
 * watch control socket so a running watcher can decide whether a delegated
 * `domstack build` matches its configuration.
 * @typedef {object} WatchBuildOptions
 * @property {string[]} copy - Deduplicated, sorted canonical copy directory paths.
 * @property {string[]} ignore - Normalized ignore patterns (sorted unless order-sensitive `!` negations are present).
 * @property {boolean} buildDrafts - Whether draft pages are included.
 * @property {boolean} noEsbuildMeta - Whether esbuild metafile emission is disabled.
 * @property {boolean} noClean - Whether destination cleanup is disabled.
 */

/**
 * Summary returned by an active watch session after handling a delegated
 * rebuild check so the CLI can report build freshness and activity.
 * @typedef {object} WatchRebuildStatus
 * @property {boolean} hadPendingWork - Whether pending watch edits were processed during this request.
 * @property {number | null} lastBuildCompletedAt - Epoch timestamp (ms) of the last completed watch build, or `null`.
 * @property {number | null} lastBuildDurationMs - Elapsed duration (ms) of the last completed watch build, or `null`.
 */

export class WatchControlError extends Error {
  /** @override */
  name = 'WatchControlError'
}

/** @param {string} id @param {boolean} create */
export async function watchControlPath (id, create = false) {
  const uid = process.getuid?.()
  if (uid === undefined) throw new WatchControlError('Watch rebuild control is not available on this platform')
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new WatchControlError('Invalid watch session ID')
  // Use a short, shared root independent of each process's TMPDIR.
  const directory = join('/tmp', `dsw-${uid}`)
  if (create) await mkdir(directory, { recursive: true, mode: 0o700 })
  const stat = await lstat(directory)
  if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o077) !== 0) {
    throw new WatchControlError(`Watch control directory must be private: ${directory}`)
  }
  // Keep paths short enough for the Unix socket address limit on macOS.
  const name = Buffer.from(id.replaceAll('-', ''), 'hex').toString('base64url')
  const path = join(directory, name)
  if (Buffer.byteLength(path) >= 104) throw new WatchControlError('Temporary directory path is too long for watch control')
  return path
}

/** @param {Socket} socket @returns {Promise<Record<string, unknown>>} */
function readMessage (socket) {
  return new Promise((resolve, reject) => {
    let data = ''
    /** @param {string} chunk */
    function read (chunk) {
      data += chunk
      if (data.length > maxMessageLength) {
        cleanup()
        reject(new WatchControlError('Watch control message is too large'))
        return
      }
      const end = data.indexOf('\n')
      if (end < 0) return
      cleanup()
      try {
        const message = JSON.parse(data.slice(0, end))
        if (!isPlainObject(message)) throw new Error('Expected an object')
        resolve(message)
      } catch (error) {
        reject(new WatchControlError('Invalid watch control message', { cause: error }))
      }
    }
    function closed () {
      cleanup()
      reject(new WatchControlError('Watch control connection closed without a response'))
    }
    /** @param {Error} error */
    function failed (error) {
      cleanup()
      reject(error)
    }
    function cleanup () {
      socket.off('data', read)
      socket.off('close', closed)
      socket.off('error', failed)
    }
    socket.setEncoding('utf8')
    socket.on('data', read)
    socket.once('close', closed)
    socket.once('error', failed)
  })
}

/** @param {unknown} error */
function errorMessage (error) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500)
}

/**
 * Validate untrusted JSON received over the watch control socket before
 * passing it to the watcher's option-comparison logic.
 * @param {unknown} value
 * @returns {value is WatchBuildOptions}
 */
function isWatchBuildOptions (value) {
  if (!isPlainObject(value)) return false
  return isStringArray(value['copy']) &&
    isStringArray(value['ignore']) &&
    typeof value['buildDrafts'] === 'boolean' &&
    typeof value['noEsbuildMeta'] === 'boolean' &&
    typeof value['noClean'] === 'boolean'
}

/**
 * Validate a rebuild status payload returned over the watch control socket.
 * @param {unknown} value
 * @returns {value is WatchRebuildStatus}
 */
function isWatchRebuildStatus (value) {
  if (!isPlainObject(value)) return false
  const completedAt = value['lastBuildCompletedAt']
  const durationMs = value['lastBuildDurationMs']
  return typeof value['hadPendingWork'] === 'boolean' &&
    (completedAt === null || typeof completedAt === 'number') &&
    (durationMs === null || typeof durationMs === 'number')
}

/**
 * Compare two normalized string lists element-by-element in order.
 * @param {string[]} a
 * @param {string[]} b
 * @returns {boolean}
 */
function sameStringList (a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

/**
 * Normalize output-affecting build options into a comparable snapshot for
 * build-to-watcher hand-off checks. Canonicalizes copy paths to resolve
 * symlinks/relative segments and sorts order-independent lists so equivalent
 * CLI invocations match even when flags are passed in a different order.
 * @param {Pick<DomStackOpts, 'copy' | 'ignore' | 'buildDrafts' | 'metafile' | 'clean'>} [opts]
 * @returns {Promise<WatchBuildOptions>}
 */
export async function normalizeWatchBuildOptions (opts = {}) {
  /** @type {Set<string>} */
  const seenCopy = new Set()
  if (opts.copy?.length) {
    await Promise.all(opts.copy.map(async entry => {
      const { from, to } = parseCopyEntry(entry)
      const canonicalFrom = await resolveCanonicalPath(from)
      seenCopy.add(to ? `${canonicalFrom}\0${to}` : canonicalFrom)
    }))
  }
  const copy = [...seenCopy].sort()

  const rawIgnore = opts.ignore ?? []
  const seenIgnore = new Set()
  let hasNegation = false
  for (const pattern of rawIgnore) {
    if (pattern.startsWith('!')) {
      hasNegation = true
      break
    }
    seenIgnore.add(pattern)
  }
  const ignore = hasNegation ? [...rawIgnore] : [...seenIgnore].sort()

  return {
    copy,
    ignore,
    buildDrafts: Boolean(opts.buildDrafts),
    noEsbuildMeta: opts.metafile === false,
    noClean: opts.clean === false,
  }
}

/**
 * Compare a delegated build's normalized options against the active watch
 * session and return the CLI flag names that differ (empty when compatible).
 * @param {WatchBuildOptions} requested
 * @param {WatchBuildOptions} active
 * @returns {string[]}
 */
export function diffWatchBuildOptions (requested, active) {
  /** @type {string[]} */
  const mismatched = []
  if (!sameStringList(requested.copy, active.copy)) mismatched.push('copy')
  if (requested.buildDrafts !== active.buildDrafts) mismatched.push('drafts')
  if (!sameStringList(requested.ignore, active.ignore)) mismatched.push('ignore')
  if (requested.noEsbuildMeta !== active.noEsbuildMeta) mismatched.push('noEsbuildMeta')
  if (requested.noClean !== active.noClean) mismatched.push('no-clean')
  return mismatched
}

/**
 * @param {string} id
 * @param {(options?: WatchBuildOptions) => Promise<WatchRebuildStatus | void>} rebuild
 * @param {() => Promise<void>} [stop]
 * @returns {Promise<() => Promise<void>>}
 */
export async function startWatchControl (id, rebuild, stop) {
  const path = await watchControlPath(id, true)
  /** @type {Set<Socket>} */
  const connections = new Set()
  const server = createServer(socket => {
    connections.add(socket)
    socket.once('close', () => connections.delete(socket))
    socket.on('error', () => {})
    socket.setTimeout(connectTimeout, () => socket.destroy())
    handle(socket)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(path, () => {
      server.off('error', reject)
      resolve(undefined)
    })
  })
  server.unref()

  /** @param {Socket} socket */
  async function handle (socket) {
    try {
      const message = await readMessage(socket)
      socket.setTimeout(0)
      const command = message['command']
      if (message['id'] !== id || (command !== 'rebuild' && command !== 'stop')) {
        throw new WatchControlError('Watch session or command does not match')
      }
      if (command === 'rebuild') {
        const rawOptions = message['options']
        if (rawOptions !== undefined && !isWatchBuildOptions(rawOptions)) {
          throw new WatchControlError('Invalid watch build options')
        }
        const status = await rebuild(rawOptions)
        socket.end(`${JSON.stringify(status ? { ok: true, status } : { ok: true })}\n`)
      } else {
        if (!stop) throw new WatchControlError('Watch session or command does not match')
        await stop()
        socket.end('{"ok":true}\n')
      }
    } catch (error) {
      if (!socket.destroyed) socket.end(`${JSON.stringify({ ok: false, error: errorMessage(error) })}\n`)
    }
  }

  return async () => {
    const deadline = setTimeout(() => {
      for (const socket of connections) socket.destroy()
    }, connectTimeout).unref()
    try {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve(undefined)))
    } finally {
      clearTimeout(deadline)
    }
  }
}

/**
 * Ask an active watch session to process any pending rebuilds and report its
 * latest build status.
 * @param {string} id
 * @param {WatchBuildOptions} [options]
 * @returns {Promise<WatchRebuildStatus | null>}
 */
export async function requestWatchRebuild (id, options) {
  const message = await requestWatchCommand(id, 'rebuild', rebuildTimeout, options)
  return isWatchRebuildStatus(message['status']) ? message['status'] : null
}

/** @param {string} id @param {number} [timeout] */
export async function requestWatchStop (id, timeout = shutdownTimeout) {
  await requestWatchCommand(id, 'stop', timeout)
}

/**
 * @param {string} id
 * @param {'rebuild' | 'stop'} command
 * @param {number} timeout
 * @param {WatchBuildOptions} [options]
 * @returns {Promise<Record<string, unknown>>}
 */
async function requestWatchCommand (id, command, timeout, options) {
  /** @type {Socket | undefined} */
  let socket
  try {
    const path = await watchControlPath(id, false)
    const connection = createConnection(path)
    socket = connection
    connection.on('error', () => {})
    connection.setTimeout(connectTimeout, () => connection.destroy(new WatchControlError('Watch control connection timed out')))
    const response = readMessage(connection)
    connection.once('connect', () => {
      connection.removeAllListeners('timeout')
      connection.setTimeout(timeout, () => connection.destroy(new WatchControlError(`Watch ${command} timed out`)))
      const payload = options === undefined ? { id, command } : { id, command, options }
      connection.write(`${JSON.stringify(payload)}\n`)
    })
    const message = await response
    if (message['ok'] !== true) {
      throw new WatchControlError(typeof message['error'] === 'string' ? message['error'] : `Watch ${command} failed`)
    }
    return message
  } catch (error) {
    if (error instanceof WatchControlError) throw error
    throw new WatchControlError(`Could not reach watch session ${id}: ${errorMessage(error)}`, { cause: error })
  } finally {
    socket?.destroy()
  }
}
