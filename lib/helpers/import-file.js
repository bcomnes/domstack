import { pathToFileURL } from 'node:url'

/**
 * Dynamically import a module from a filesystem path using a `file://` URL.
 *
 * @param {string} filepath
 * @returns {Promise<any>}
 */
export function importFile (filepath) {
  return import(pathToFileURL(filepath).href)
}
