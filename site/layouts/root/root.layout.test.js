import assert from 'node:assert/strict'
import { test } from 'node:test'
import { load } from 'cheerio'
import { html, raw } from 'fragtml'
import rootLayout from './root.layout.ts'
import docsLayout from '../docs/docs.layout.js'

test('site shell preserves children, escapes metadata, and creates exactly one main landmark', async () => {
  const code = 'first line\n  indented\n\nlast line\n'
  const page = /** @type {any} */ ({ url: '/docs/layouts/' })
  for (const layout of ['root', 'docs']) {
    const contents = `<pre><code>${code}</code></pre>`
    // Exercise the real nested rendering path that previously stripped newlines.
    const children = layout === 'docs'
      ? await docsLayout({ children: html`<article>${raw(contents)}</article>`, page, vars: {}, data: { docsNavigation: [] } })
      : contents
    const output = await rootLayout({
      children,
      vars: { layout, title: '<Title>', lang: 'en', basePath: '/project' },
      page,
      data: {},
      scripts: ['/site/client.js'],
      styles: ['/site/styles.css'],
    })
    const $ = load(output)
    assert.equal($('title').text(), '<Title> | domstack')
    assert.equal($('link[rel="canonical"]').length, 0)
    assert.equal($('main').length, 1)
    assert.equal($('main pre code').text(), code)
    assert.equal($('main header, main footer').length, 0)
    assert.equal($('script').attr('src'), '/project/site/client.js')
    assert.equal($('link[rel="stylesheet"]').attr('href'), '/project/site/styles.css')
  }
})

test('site shell declares one absolute canonical URL matching og:url', async () => {
  const siteUrl = 'https://domstack.net'
  const pages = /** @type {const} */ ([
    ['/', '', '/'],
    ['/docs/layouts/', '', '/docs/layouts/'],
    ['/docs/layouts/', '/project', '/project/docs/layouts/'],
    ['/CHANGELOG.html', '', '/CHANGELOG'],
    ['/docs/migrations/v12-migration.html', '/project', '/project/docs/migrations/v12-migration'],
  ])
  for (const [url, basePath, path] of pages) {
    const output = await rootLayout({
      children: '',
      vars: { siteUrl, basePath },
      page: /** @type {Parameters<typeof rootLayout>[0]['page']} */ ({ url }),
      data: {},
    })
    const $ = load(output)
    assert.deepEqual($('link[rel="canonical"]').map((_, link) => $(link).attr('href')).get(), [`${siteUrl}${path}`])
    assert.equal($('head link[rel="canonical"]').length, 1)
    assert.equal($('head meta[property="og:url"]').attr('content'), `${siteUrl}${path}`)
  }
})
