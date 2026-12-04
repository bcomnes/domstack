import { join, resolve } from 'node:path'
import { assertInsideDest } from './path.js'
import { isPlainObject } from './type-guards.js'

/**
 * Explicit source-to-destination mapping for a `--copy` directory.
 * @typedef {object} CopyMapping
 * @property {string} from - Source directory path (relative to `cwd` or absolute).
 * @property {string} [to] - Optional subdirectory inside `dest` (empty string or omitted copies into `dest` root).
 */

/**
 * A copy directory specification accepted by `DomStackOpts.copy` and `--copy`.
 * Plain strings copy contents into `dest` root; `'src:dest'` strings and
 * `{ from, to }` objects copy contents into `dest/<to>`.
 * @typedef {string | CopyMapping} CopyEntry
 */

/**
 * Parsed copy entry with normalized `to` subpath (empty string for `dest` root).
 * @typedef {{ from: string, to: string }} ParsedCopyEntry
 */

/**
 * Resolved copy target ready for `cpx2` build or watch execution.
 * @typedef {object} ResolvedCopyTarget
 * @property {string} from - Resolved source directory path.
 * @property {string} to - Normalized destination subpath (empty string for `dest` root).
 * @property {string} glob - Source glob (`join(from, '**')`) passed to `cpx2`.
 * @property {string} targetDest - Absolute destination directory passed to `cpx2`.
 * @property {string} reportKey - Stable key used in `CopyBuilderReport`.
 */

/**
 * Find the separator colon in a `'src:dest'` copy string without splitting on
 * a Windows drive-letter prefix such as `C:\path`.
 * @param {string} value
 * @returns {number}
 */
function findMappingSeparator (value) {
  const start = /^[A-Za-z]:[/\\]/.test(value) ? 2 : 0
  return value.indexOf(':', start)
}

/**
 * Validate and normalize an optional destination subpath, requiring POSIX-style
 * forward-slash relative paths (no backslashes, drive prefixes, or `.`/`..`
 * traversal segments).
 * @param {string | undefined} rawTo
 * @returns {string}
 */
function normalizeTargetSubpath (rawTo) {
  if (rawTo === undefined || rawTo === '') return ''
  if (rawTo.includes('\\') || rawTo.includes(':')) {
    throw new Error(`Invalid copy destination subpath "${rawTo}": use POSIX-style relative paths with "/" separators`)
  }
  const trimmed = rawTo.replace(/^\/+|\/+$/g, '')
  if (trimmed === '') return ''
  const segments = trimmed.split('/')
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`Invalid copy destination subpath "${rawTo}": must be a relative path inside dest`)
  }
  return segments.join('/')
}

/**
 * Parse a `CopyEntry` (`'dir'`, `'dir:subpath'`, or `{ from, to }`) into its
 * raw `from` path and normalized `to` subpath.
 * @param {CopyEntry} entry
 * @returns {ParsedCopyEntry}
 */
export function parseCopyEntry (entry) {
  if (typeof entry === 'string') {
    const separator = findMappingSeparator(entry)
    const from = separator >= 0 ? entry.slice(0, separator) : entry
    const rawTo = separator >= 0 ? entry.slice(separator + 1) : ''
    if (!from) throw new TypeError(`Invalid copy entry "${entry}": source directory is required`)
    return { from, to: normalizeTargetSubpath(rawTo) }
  }
  if (isPlainObject(entry) && typeof entry['from'] === 'string' && entry['from'].length > 0) {
    const rawTo = entry['to']
    if (rawTo !== undefined && typeof rawTo !== 'string') {
      throw new TypeError('Copy entry "to" must be a string when provided')
    }
    return { from: entry['from'], to: normalizeTargetSubpath(rawTo) }
  }
  throw new TypeError('Copy entry must be a non-empty string or { from, to? } object')
}

/**
 * Normalize a `CopyEntry` for storage on `DomStack.opts.copy`: resolves `from`
 * to an absolute path, validates `to` stays inside `dest`, and preserves plain
 * `string` entries when targeting the `dest` root.
 * @param {CopyEntry} entry
 * @param {string} dest
 * @returns {CopyEntry}
 */
export function normalizeCopyEntry (entry, dest) {
  const { from, to } = parseCopyEntry(entry)
  const resolvedFrom = resolve(from)
  if (!to && findMappingSeparator(resolvedFrom) < 0) return resolvedFrom
  const absDest = resolve(dest)
  if (to) assertInsideDest(absDest, resolve(absDest, to))
  return { from: resolvedFrom, to }
}

/**
 * Resolve a `CopyEntry` into the concrete `cpx2` glob and destination directory.
 * @param {CopyEntry} entry
 * @param {string} dest
 * @returns {ResolvedCopyTarget}
 */
export function resolveCopyTarget (entry, dest) {
  const { from, to } = parseCopyEntry(entry)
  const absDest = resolve(dest)
  const targetDest = to ? join(absDest, to) : absDest
  if (to) assertInsideDest(absDest, targetDest)
  const glob = join(from, '**')
  return {
    from,
    to,
    glob,
    targetDest,
    reportKey: to ? `${glob}:${to}` : glob,
  }
}
