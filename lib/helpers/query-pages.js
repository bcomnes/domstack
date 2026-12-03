/**
 * @import { PageData } from '../build-pages/page/page-data.js'
 */

import { toPosix } from './path.js'

/**
 * Comparable value returned by a `sortBy` var lookup or getter function.
 * @typedef {string | number | Date | null | undefined} PageSortValue
 */

/**
 * Filter, sort, and slice options for {@link queryPages}.
 * @template {PageData<any, any, any, any>} [P=PageData<Record<string, any>, any, any, any>]
 * @typedef {object} QueryPagesOptions
 * @property {string} [dir] - Directory prefix relative to `src` (e.g. `'blog'` or `'/blog/'`). Matches pages in that directory and its subdirectories.
 * @property {boolean} [includeDirIndex=true] - When `dir` is set, include a page located directly at `dir` (such as `blog/page.md`). Set `false` to match only descendants.
 * @property {boolean} [includeDrafts=true] - Include pages marked as drafts (`pageInfo.draft === true`).
 * @property {boolean} [includeCompose=false] - Include compose-only source fragments (`pageInfo.compose === true`).
 * @property {Record<string, unknown>} [vars] - Shallow equality filter matched against each page's resolved `vars` object.
 * @property {(page: P) => boolean} [where] - Additional predicate applied after built-in filters.
 * @property {string | ((page: P) => PageSortValue)} [sortBy] - Var key name or getter function producing a sort value (`Date`, `number`, or `string`). Missing/invalid values sort last.
 * @property {'asc' | 'desc'} [order='asc'] - Sort direction used with `sortBy` (including its `sourceId` tie-breaker).
 * @property {(a: P, b: P) => number} [compare] - Custom comparator function taking precedence over `sortBy`. Ties still break deterministically by `sourceId`.
 * @property {number} [limit] - Maximum number of pages to return after filtering and sorting.
 */

/**
 * Normalize a relative directory path into a slash-trimmed POSIX prefix.
 * @param {string} dir
 * @returns {string}
 */
function normalizeDir (dir) {
  return toPosix(dir).replace(/^\/+|\/+$/g, '')
}

/**
 * Check whether a page's `pageInfo.path` falls within the normalized directory prefix.
 * @param {string | undefined} pagePath
 * @param {string} normalizedDir
 * @param {boolean} includeDirIndex
 * @returns {boolean}
 */
function matchesDir (pagePath, normalizedDir, includeDirIndex) {
  if (typeof pagePath !== 'string') return false
  const normalizedPagePath = normalizeDir(pagePath)
  if (!normalizedDir) return includeDirIndex || normalizedPagePath.length > 0
  if (normalizedPagePath === normalizedDir) return includeDirIndex
  return normalizedPagePath.startsWith(`${normalizedDir}/`)
}

/**
 * Coerce a sort value to a comparable primitive (`number` timestamp/number or `string`),
 * returning `null` for missing or non-finite values so they always sort last.
 * @param {unknown} value
 * @returns {{ kind: 'number', value: number } | { kind: 'string', value: string } | null}
 */
function normalizeSortValue (value) {
  if (value === null || value === undefined) return null
  if (value instanceof Date) {
    const time = value.getTime()
    return Number.isNaN(time) ? null : { kind: 'number', value: time }
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { kind: 'number', value } : null
  }
  if (typeof value === 'string') {
    return { kind: 'string', value }
  }
  return null
}

/**
 * Compare two normalized sort values, placing missing values last regardless of
 * sort direction and parsing date strings when paired with a `Date` timestamp.
 * @param {unknown} rawA
 * @param {unknown} rawB
 * @param {'asc' | 'desc'} order
 * @returns {number}
 */
function compareSortValues (rawA, rawB, order) {
  const a = normalizeSortValue(rawA)
  const b = normalizeSortValue(rawB)
  if (a === null && b === null) return 0
  if (a === null) return 1
  if (b === null) return -1

  const direction = order === 'desc' ? -1 : 1
  if (a.kind === 'number' && b.kind === 'number') {
    return (a.value - b.value) * direction
  }
  if (a.kind === 'number' && b.kind === 'string') {
    const parsedB = Date.parse(b.value)
    if (!Number.isNaN(parsedB)) return (a.value - parsedB) * direction
  }
  if (a.kind === 'string' && b.kind === 'number') {
    const parsedA = Date.parse(a.value)
    if (!Number.isNaN(parsedA)) return (parsedA - b.value) * direction
  }
  return String(a.value).localeCompare(String(b.value)) * direction
}

/**
 * Filter, sort, and optionally slice a collection of `PageData` entries without
 * mutating the input array. Ties break deterministically by `page.sourceId` so
 * derived collections remain stable for watch-mode fingerprinting.
 *
 * @template {PageData<any, any, any, any>} P
 * @param {readonly P[]} pages - Source page collection (typically `pages` from `global.data`).
 * @param {QueryPagesOptions<P>} [options] - Filter, sort, and limit options.
 * @returns {P[]} A new array of matching pages.
 */
export function queryPages (pages, options = {}) {
  const {
    dir,
    includeDirIndex = true,
    includeDrafts = true,
    includeCompose = false,
    vars,
    where,
    sortBy,
    order = 'asc',
    compare,
    limit,
  } = options

  const normalizedDir = dir !== undefined ? normalizeDir(dir) : undefined
  const varEntries = vars ? Object.entries(vars) : undefined

  const matched = pages.filter(page => {
    if (!includeDrafts && page.pageInfo?.draft) return false
    if (!includeCompose && page.pageInfo?.compose) return false
    if (normalizedDir !== undefined && !matchesDir(page.pageInfo?.path, normalizedDir, includeDirIndex)) {
      return false
    }
    if (varEntries) {
      const pageVars = page.vars
      for (const [key, expected] of varEntries) {
        if (pageVars[key] !== expected) return false
      }
    }
    if (where && !where(page)) return false
    return true
  })

  if (compare !== undefined) {
    matched.sort((a, b) => {
      const cmp = compare(a, b)
      if (cmp !== 0) return cmp
      return a.sourceId.localeCompare(b.sourceId)
    })
  } else if (sortBy !== undefined) {
    const direction = order === 'desc' ? -1 : 1
    const getSortValue = typeof sortBy === 'function'
      ? sortBy
      : (/** @type {P} */ page) => page.vars[sortBy]

    matched.sort((a, b) => {
      const cmp = compareSortValues(getSortValue(a), getSortValue(b), order)
      if (cmp !== 0) return cmp
      return a.sourceId.localeCompare(b.sourceId) * direction
    })
  }

  if (limit !== undefined) {
    return matched.slice(0, Math.max(0, limit))
  }
  return matched
}
