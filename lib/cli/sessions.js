/** @import { SessionInfo } from '@domstack/sync' */

import { relative } from 'node:path'
import { createSessionRegistry } from '@domstack/sync'
import { inspectProcess } from './process-info.js'

/** @param {SessionInfo} record */
async function watchSessionDetails (record) {
  const processInfo = await inspectProcess(record.pid)
  /** @param {string | undefined} path */
  const projectPath = path => path ? relative(record.cwd, path) || '.' : '(unknown)'
  const unavailable = record.state === 'starting' ? 'not available yet' : 'not serving'
  return [
    `Watch session ${record.id} (${record.state}, PID ${record.pid})`,
    ...(processInfo?.tty ? [`Terminal:    ${processInfo.tty}`] : []),
    ...(processInfo?.host ? [`Host:        ${processInfo.host}`] : []),
    ...(processInfo?.parent ? [`Parent:      ${processInfo.parent}`] : []),
    `Started:     ${new Date(record.startedAt).toISOString()}`,
    `Project:     ${record.cwd}`,
    `Source:      ${projectPath(record.source)}`,
    `Destination: ${projectPath(record.destination)}`,
    `Site:        ${record.url ?? unavailable}`,
    `UI:          ${record.uiUrl ?? unavailable}`,
  ]
}

/** @param {string} destination Canonical destination from the failed claim. */
export async function describeWatchConflict (destination) {
  try {
    const records = await createSessionRegistry().list()
    const matches = records.filter(record => record.kind === 'domstack-watch' && record.destination === destination)
    const [match, other] = matches
    if (!match || other) return ''
    const details = await watchSessionDetails(match)
    return details.map(line => `  ${line}`).join('\n')
  } catch {
    // Discovery is optional; a failed lookup must not obscure the lock conflict.
    return ''
  }
}

/** @param {string | undefined} id @param {boolean} json */
export async function showWatchSessions (id, json) {
  const registry = createSessionRegistry()
  try {
    if (id !== undefined) {
      const record = await registry.get(id)
      if (record?.kind !== 'domstack-watch') {
        console.error(`domstack: No active watch session: ${id}`)
        process.exitCode = 1
        return
      }
      if (json) console.log(JSON.stringify(record))
      else console.log((await watchSessionDetails(record)).join('\n'))
      return
    }
    const records = (await registry.list()).filter(record => record.kind === 'domstack-watch')
    if (json) console.log(JSON.stringify(records))
    else if (records.length === 0) console.log('No active domstack watch sessions.')
    else {
      for (const record of records) {
        console.log(`${record.id}  ${record.state}  ${record.source} → ${record.destination}  ${record.url ?? '(no server)'}`)
      }
    }
  } catch (error) {
    console.error(`domstack: Could not read watch sessions: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
