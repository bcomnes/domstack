import { createDestinationClaimRegistry } from '@domstack/sync'

export { DestinationConflictError } from '@domstack/sync'

/** @typedef {{ destination: string, release: () => Promise<void> }} DestinationClaim */

/**
 * Claim a destination before cleaning or writing; the caller releases it after writes drain.
 * @param {string} path
 * @param {{ directory?: string, kind?: 'build' | 'watch' }} [options]
 * @returns {Promise<DestinationClaim>}
 */
export function claimDestination (path, { directory, kind = 'build' } = {}) {
  const registry = createDestinationClaimRegistry(directory === undefined ? {} : { directory })
  return registry.claim(path, kind)
}
