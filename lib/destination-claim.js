/** @import { FileHandle } from 'node:fs/promises' */

import { createHash } from 'node:crypto'
import { lstat, mkdir, open } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveCanonicalPath } from './helpers/path.js'

const require = createRequire(import.meta.url)

// Ownership ends only on explicit release or process exit, not garbage collection.
/** @type {Set<FileHandle[]>} */
const heldClaims = new Set()

/** @typedef {{ destination: string, release: () => Promise<void> }} DestinationClaim */

/** @param {string} destination */
export function formatDestinationConflict (destination) {
  return `Destination is in use by another domstack build or watcher: ${destination}`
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
 * @param {string} path
 * @param {string} [directory]
 * @returns {Promise<DestinationClaim>}
 */
export async function claimDestination (path, directory = defaultClaimDirectory()) {
  const destination = await resolveCanonicalPath(path)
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

  const { tryLock } = /** @type {{ tryLock: (fd: number, options: { shared: boolean }) => boolean }} */ (require('fs-native-extensions'))
  /** @type {FileHandle[]} */
  const handles = []
  try {
    for (const key of destinationAncestors.reverse()) {
      const name = createHash('sha256').update(key).digest('hex')
      const handle = await open(join(namespace, name), 'a+', 0o600)
      handles.push(handle)
      if (!tryLock(handle.fd, { shared: key !== destinationKey })) {
        throw new DestinationConflictError(destination)
      }
    }
  } catch (error) {
    try {
      await closeHandles(handles)
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Could not acquire domstack destination locks')
    }
    throw error
  }

  heldClaims.add(handles)
  /** @type {Promise<void> | undefined} */
  let release
  return {
    destination,
    release: () => (release ??= closeHandles(handles).then(() => { heldClaims.delete(handles) })),
  }
}
