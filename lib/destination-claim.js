/**
 * @import { FileHandle } from 'node:fs/promises'
 * @import { Logger as PinoLogger } from 'pino'
 */

import { createHash } from 'node:crypto'
import { lstat, mkdir, open } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveCanonicalPath } from './helpers/path.js'

// Ownership ends only on explicit release or process exit, not garbage collection.
/** @type {Set<FileHandle[]>} */
const heldClaims = new Set()

/** @typedef {(fd: number, options: { shared: boolean }) => boolean} TryLockFn */
/** @typedef {{ supported: true, tryLock: TryLockFn } | { supported: false, tryLock: null, error: unknown }} DestinationClaimSupport */
/** @typedef {{ destination: string, supported: boolean, release: () => Promise<void> }} DestinationClaim */
/** @typedef {{ directory?: string | undefined, logger?: Pick<PinoLogger, 'warn'> | undefined, loadNativeLock?: (() => unknown | Promise<unknown>) | undefined }} ClaimDestinationOptions */

/** @type {Promise<DestinationClaimSupport> | null} */
let cachedSupport = null
let warnedUnsupported = false

/** @param {string} destination */
export function formatDestinationConflict (destination) {
  return `Destination is in use by another domstack build or watcher: ${destination}`
}

/** @param {unknown} [error] */
export function formatUnsupportedClaimWarning (error) {
  const reason = error instanceof Error && error.message ? ` (${error.message})` : ''
  return `Destination claims are not supported in this environment (${process.platform}/${process.arch}): optional native dependency "fs-native-extensions" is unavailable${reason}. Concurrent builds or watchers writing to overlapping destinations will not be blocked.`
}

export class DestinationConflictError extends Error {
  code = 'DOMSTACK_DESTINATION_IN_USE'

  /** @param {string} destination */
  constructor (destination) {
    super(formatDestinationConflict(destination))
    this.name = 'DestinationConflictError'
    this.destination = destination
  }
}

/**
 * Probe whether the optional `fs-native-extensions` addon can be loaded and exposes `tryLock`.
 * @param {() => unknown | Promise<unknown>} [loadNativeLock]
 * @returns {Promise<DestinationClaimSupport>}
 */
export function checkDestinationClaimSupport (loadNativeLock) {
  if (!loadNativeLock && cachedSupport) return cachedSupport
  const probe = (async () => {
    try {
      const mod = /** @type {{ tryLock?: unknown, default?: { tryLock?: unknown } } | null | undefined} */ (
        await (loadNativeLock ? loadNativeLock() : import('fs-native-extensions'))
      )
      const tryLock = typeof mod?.tryLock === 'function' ? mod.tryLock : mod?.default?.tryLock
      if (typeof tryLock === 'function') {
        return /** @type {DestinationClaimSupport} */ ({
          supported: true,
          tryLock: /** @type {TryLockFn} */ (tryLock),
        })
      }
      return /** @type {DestinationClaimSupport} */ ({
        supported: false,
        tryLock: null,
        error: new Error('fs-native-extensions does not export tryLock'),
      })
    } catch (error) {
      return /** @type {DestinationClaimSupport} */ ({ supported: false, tryLock: null, error })
    }
  })()
  if (!loadNativeLock) cachedSupport = probe
  return probe
}

/** @param {unknown} error */
function isUnsupportedLockErrno (error) {
  const code = /** @type {NodeJS.ErrnoException | null} */ (error)?.code
  return code === 'ENOSYS' || code === 'EOPNOTSUPP' || code === 'ENOTSUP'
}

/**
 * Emit a warning when native destination claims cannot be enforced.
 * Uses a once-per-process guard for the default loader so repeated builds do not spam logs.
 * @param {unknown} error
 * @param {Pick<PinoLogger, 'warn'> | undefined} logger
 * @param {boolean} once
 */
function warnUnsupported (error, logger, once) {
  if (once) {
    if (warnedUnsupported) return
    warnedUnsupported = true
  }
  const message = formatUnsupportedClaimWarning(error)
  if (logger) logger.warn(message)
  else console.warn(`domstack: ${message}`)
}

/** @param {string} path */
function lockKey (path) {
  // Conservative on platforms where a volume may fold case or Unicode.
  return process.platform === 'darwin' || process.platform === 'win32'
    ? path.normalize('NFC').toLowerCase()
    : path
}

/** @param {string} path */
function * ancestors (path) {
  yield path
  while (dirname(path) !== path) {
    path = dirname(path)
    yield path
  }
}

/** @param {FileHandle[]} handles */
async function closeHandles (handles) {
  const closed = await Promise.allSettled(handles.toReversed().map(handle => handle.close()))
  const errors = closed.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
  if (errors.length > 0) throw new AggregateError(errors, 'Could not release domstack destination locks')
}

function defaultClaimDirectory () {
  const uid = process.getuid?.()
  // A caller with a different TMPDIR must contend for the same claim.
  return uid === undefined ? join(tmpdir(), 'domstack-output-locks-user') : join('/tmp', `domstack-output-locks-${uid}`)
}

/**
 * Claim this destination exclusively and each ancestor in shared mode.
 * Acquire root first; a failed acquisition closes all partial locks before returning.
 * Lock files are stable inodes and must never be unlinked while processes may use them.
 * When the optional `fs-native-extensions` addon is unavailable, warns and returns a no-op claim.
 * @param {string} path
 * @param {ClaimDestinationOptions} [options]
 * @returns {Promise<DestinationClaim>}
 */
export async function claimDestination (path, { directory = defaultClaimDirectory(), logger, loadNativeLock } = {}) {
  const destination = await resolveCanonicalPath(path)
  const support = await checkDestinationClaimSupport(loadNativeLock)
  if (!support.supported) {
    warnUnsupported(support.error, logger, !loadNativeLock)
    return {
      destination,
      supported: false,
      release: async () => {},
    }
  }

  const namespace = await resolveCanonicalPath(directory)
  const destinationKey = lockKey(destination)
  const destinationAncestors = Array.from(ancestors(destination), lockKey)
  const namespaceAncestors = Array.from(ancestors(namespace), lockKey)
  if (destinationAncestors.includes(lockKey(namespace)) || namespaceAncestors.includes(destinationKey)) {
    throw new Error(`Build destination overlaps the domstack lock directory: ${destination}`)
  }
  await mkdir(namespace, { recursive: true, mode: 0o700 })
  const stat = await lstat(namespace)
  const uid = process.getuid?.()
  if (!stat.isDirectory() || (uid !== undefined && (stat.uid !== uid || (stat.mode & 0o077) !== 0))) {
    throw new Error(`domstack lock directory must be private: ${namespace}`)
  }

  /** @type {FileHandle[]} */
  const handles = []
  try {
    for (const key of destinationAncestors.reverse()) {
      const name = createHash('sha256').update(key).digest('hex')
      const handle = await open(join(namespace, name), 'a+', 0o600)
      handles.push(handle)
      if (!support.tryLock(handle.fd, { shared: key !== destinationKey })) {
        throw new DestinationConflictError(destination)
      }
    }
  } catch (error) {
    try {
      await closeHandles(handles)
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Could not acquire domstack destination locks')
    }
    if (isUnsupportedLockErrno(error)) {
      warnUnsupported(error, logger, !loadNativeLock)
      return {
        destination,
        supported: false,
        release: async () => {},
      }
    }
    throw error
  }

  heldClaims.add(handles)
  /** @type {Promise<void> | undefined} */
  let release
  return {
    destination,
    supported: true,
    release: () => (release ??= closeHandles(handles).then(() => { heldClaims.delete(handles) })),
  }
}
