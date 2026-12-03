/**
 * @import { SessionInfo } from '@domstack/sync'
 * @import { DomStackOpts } from '../builder.js'
 * @import { WatchRebuildStatus } from '../watch/control.js'
 */

import { relative } from 'node:path'
import { createSessionRegistry } from '@domstack/sync'
import { builder } from '../builder.js'
import { resolveCanonicalPath } from '../helpers/path.js'
import { checkCleanupTarget } from '../helpers/clean-dest.js'
import { normalizeWatchBuildOptions, requestWatchRebuild, requestWatchStop, WatchControlError } from '../watch/control.js'

/**
 * Format an elapsed millisecond interval into a short human-readable age.
 * @param {number} timestampMs
 * @returns {string}
 */
function formatRelativeAge (timestampMs) {
  const seconds = Math.max(0, Math.round((Date.now() - timestampMs) / 1000))
  if (seconds < 2) return 'just now'
  if (seconds < 60) return `${seconds}s ago`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  return `${hours}h ago`
}

/**
 * Format the latest watch build timestamp, age, duration, and activity for CLI output.
 * @param {WatchRebuildStatus} status
 * @returns {string}
 */
function formatLastBuild (status) {
  const activity = status.hadPendingWork ? 'processed pending changes' : 'no pending changes'
  if (status.lastBuildCompletedAt === null) return activity
  const iso = new Date(status.lastBuildCompletedAt).toISOString()
  const age = formatRelativeAge(status.lastBuildCompletedAt)
  const duration = status.lastBuildDurationMs !== null ? `, ${status.lastBuildDurationMs}ms` : ''
  return `${iso} (${age}${duration}, ${activity})`
}

/**
 * Print aligned metadata for an active watch session involved in a build hand-off or replacement.
 * @param {SessionInfo} session
 * @param {object} [extra]
 * @param {boolean} [extra.stopping]
 * @param {string | undefined} [extra.lastBuild]
 * @param {string | undefined} [extra.destinationNote]
 */
function printWatchSessionSummary (session, extra = {}) {
  const urlSuffix = extra.stopping ? ' (stopping)' : ''
  console.log(`  Site:        ${session.url ? `${session.url}${urlSuffix}` : 'not serving'}`)
  if (session.uiUrl) console.log(`  UI:          ${session.uiUrl}${urlSuffix}`)
  console.log(`  Started:     ${new Date(session.startedAt).toISOString()}`)
  if (extra.lastBuild) console.log(`  Last build:  ${extra.lastBuild}`)
  if (extra.destinationNote) console.log(`  Destination: ${extra.destinationNote}`)
}

/** @param {string} src @param {string} destination */
export async function findMatchingWatch (src, destination) {
  const source = await resolveCanonicalPath(src)
  const sessions = await createSessionRegistry().list().catch(error => {
    throw new WatchControlError('Could not discover the destination owner', { cause: error })
  })
  const matches = sessions.filter(session => session.kind === 'domstack-watch' &&
    session.source === source && session.destination === destination)
  if (matches.length > 1) throw new WatchControlError('Multiple watch sessions matched the claimed destination')
  return matches[0] ?? null
}

/** @param {string} src @param {string} destination @param {DomStackOpts} options */
export async function delegateWatchBuild (src, destination, options) {
  const session = await findMatchingWatch(src, destination)
  if (!session) return false
  if (options.domstackManifest) {
    throw new WatchControlError('Cannot delegate with --domstackManifest; use --replace-watch to stop the watcher and apply different build options')
  }
  const watchOptions = await normalizeWatchBuildOptions(options)
  console.log(`Checking pending builds in active watch session ${session.id} (PID ${session.pid})`)
  const status = await requestWatchRebuild(session.id, watchOptions)
  printWatchSessionSummary(session, {
    lastBuild: status ? formatLastBuild(status) : undefined,
  })
  console.log('Watch build queue checked successfully')
  console.log('Output is managed by the active watch session; pass --replace-watch to stop it and run a full production build.')
  return true
}

/** @param {string} src @param {string} dest @param {string} claimedDestination @param {DomStackOpts} options */
export async function replaceWatchBuild (src, dest, claimedDestination, options) {
  const session = await findMatchingWatch(src, claimedDestination)
  if (!session) return null
  const checkDestination = async () => {
    if (await resolveCanonicalPath(dest) !== claimedDestination) {
      throw new WatchControlError('The requested destination changed while replacing the watch session')
    }
    try {
      // A destination can contain source or copy inputs that cleanup would delete.
      // Check before stopping the watcher so a rejected build leaves it running.
      if (options.clean !== false) await checkCleanupTarget(src, claimedDestination, options.copy ?? [])
    } catch (error) {
      if (!(error instanceof Error)) throw error
      throw new WatchControlError(error.message, { cause: error })
    }
  }
  await checkDestination()
  const displayDest = relative(process.cwd(), claimedDestination) || '.'
  const cleanNote = options.clean === false ? 'preserved (--no-clean)' : 'cleaning before build'
  console.log(`Stopping active watch session ${session.id} (PID ${session.pid}) before a full production build`)
  printWatchSessionSummary(session, {
    stopping: true,
    destinationNote: `${displayDest} (${cleanNote})`,
  })
  await requestWatchStop(session.id)
  return builder(src, claimedDestination, { static: true, ...options }, async claim => {
    if (claim.destination !== claimedDestination) {
      throw new WatchControlError('The claimed destination changed while replacing the watch session')
    }
    await checkDestination()
  })
}
