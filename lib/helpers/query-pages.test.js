/**
 * @import { PageData } from '../build-pages/page/page-data.js'
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { queryPages } from './query-pages.js'

/**
 * Create a minimal PageData-shaped fixture for unit testing queryPages.
 * @param {object} spec
 * @param {string} spec.path
 * @param {string} [spec.relname]
 * @param {boolean} [spec.draft]
 * @param {boolean} [spec.compose]
 * @param {Record<string, unknown>} [spec.vars]
 * @returns {PageData<Record<string, any>, any, any, any>}
 */
function makePage ({ path, relname, draft = false, compose = false, vars = {} }) {
  const sourceId = relname ?? (path ? `${path}/page.md` : 'page.md')
  return /** @type {any} */ ({
    sourceId,
    pageInfo: {
      path,
      draft,
      compose,
      url: path ? `/${path}/` : '/',
      pageFile: { relname: sourceId },
    },
    vars,
  })
}

test('queryPages filters by dir, includeDirIndex, drafts, compose, vars, and where', () => {
  const pages = [
    makePage({ path: '', vars: { layout: 'home' } }),
    makePage({ path: 'blog', vars: { layout: 'blog-index' } }),
    makePage({ path: 'blog/post-a', vars: { layout: 'blog', tags: ['js', 'web'] } }),
    makePage({ path: 'blog/2026/post-b', vars: { layout: 'blog', tags: ['css'] } }),
    makePage({ path: 'blog/draft-post', draft: true, vars: { layout: 'blog', tags: ['js'] } }),
    makePage({ path: 'blog/fragment', compose: true, vars: { layout: 'blog' } }),
    makePage({ path: 'blog-archive/old', vars: { layout: 'blog' } }),
  ]

  // Directory prefix matches exact dir and nested descendants, never sibling prefixes like blog-archive.
  assert.deepEqual(
    queryPages(pages, { dir: '/blog/' }).map(p => p.pageInfo.path),
    ['blog', 'blog/post-a', 'blog/2026/post-b', 'blog/draft-post']
  )

  // includeDirIndex: false excludes blog/ itself; includeDrafts: false excludes drafts.
  assert.deepEqual(
    queryPages(pages, { dir: 'blog', includeDirIndex: false, includeDrafts: false }).map(p => p.pageInfo.path),
    ['blog/post-a', 'blog/2026/post-b']
  )

  // includeCompose: true opts compose-only pages back in.
  assert.deepEqual(
    queryPages(pages, { dir: 'blog', includeCompose: true, where: p => p.pageInfo.compose }).map(p => p.pageInfo.path),
    ['blog/fragment']
  )

  // vars + where combine cleanly.
  assert.deepEqual(
    queryPages(pages, {
      vars: { layout: 'blog' },
      includeDrafts: false,
      where: p => Array.isArray(p.vars['tags']) && p.vars['tags'].includes('js'),
    }).map(p => p.pageInfo.path),
    ['blog/post-a']
  )

  // Missing pageInfo.path does not throw when filtering by dir.
  const partialMock = /** @type {any} */ ({ sourceId: 'docs/a.md', pageInfo: { url: '/docs/a/' }, vars: { layout: 'docs' } })
  assert.deepEqual(queryPages([partialMock], { dir: 'blog' }), [])
})

test('queryPages sorts by date, number, string, or getter with deterministic tie-breaking and limit', () => {
  const pages = [
    makePage({ path: 'blog/b', vars: { publishDate: '2026-03-01', order: 2 } }),
    makePage({ path: 'blog/no-date', vars: { order: 3 } }),
    makePage({ path: 'blog/a', vars: { publishDate: '2026-03-01', order: 1 } }),
    makePage({ path: 'blog/newest', vars: { publishDate: new Date('2026-10-15T00:00:00Z'), order: 10 } }),
    makePage({ path: 'blog/oldest', vars: { publishDate: '2025-01-10', order: 0 } }),
  ]

  // Newest first: mixed Date + ISO string compare chronologically, ties follow `order` (desc) by sourceId, missing sorts last.
  const newestFirst = queryPages(pages, { sortBy: 'publishDate', order: 'desc' })
  assert.deepEqual(
    newestFirst.map(p => p.pageInfo.path),
    ['blog/newest', 'blog/b', 'blog/a', 'blog/oldest', 'blog/no-date']
  )

  // Ascending sort breaks ties by sourceId ascending.
  const oldestFirst = queryPages(pages, { sortBy: 'publishDate', order: 'asc' })
  assert.deepEqual(
    oldestFirst.map(p => p.pageInfo.path),
    ['blog/oldest', 'blog/a', 'blog/b', 'blog/newest', 'blog/no-date']
  )

  // Ascending numeric sort + limit, without mutating input.
  const byOrder = queryPages(pages, { sortBy: 'order', order: 'asc', limit: 2 })
  assert.deepEqual(byOrder.map(p => p.pageInfo.path), ['blog/oldest', 'blog/a'])
  assert.equal(pages[0]?.pageInfo.path, 'blog/b', 'input array is not mutated')

  // Custom getter function.
  const byGetter = queryPages(pages, {
    sortBy: p => p.pageInfo.path,
    order: 'asc',
    limit: 3,
  })
  assert.deepEqual(byGetter.map(p => p.pageInfo.path), ['blog/a', 'blog/b', 'blog/newest'])

  // Custom compare(a, b) comparator with deterministic sourceId tie-breaking.
  const byCompare = queryPages(pages, {
    compare: (a, b) => Number(b.vars['order'] > 2) - Number(a.vars['order'] > 2),
  })
  assert.deepEqual(
    byCompare.map(p => p.pageInfo.path),
    ['blog/newest', 'blog/no-date', 'blog/a', 'blog/b', 'blog/oldest']
  )
})
