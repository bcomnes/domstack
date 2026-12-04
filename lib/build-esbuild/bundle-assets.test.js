import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import pino from 'pino'
import { DomStack, testBuild } from '../../index.js'
import { extractBundleAssets } from './index.js'

test('extractBundleAssets collects CSS url-token, JS file-loader, and transitive chunk assets', () => {
  const metafile = /** @type {import('esbuild').Metafile} */ ({
    inputs: {},
    outputs: {
      'public/global-AAA.css': {
        bytes: 100,
        inputs: { 'src/global.css': { bytesInOutput: 100 } },
        imports: [
          { path: 'public/inter-latin-400-BBB.woff2', kind: 'url-token' },
          { path: 'public/global-AAA.css.map', kind: 'url-token' },
          { path: 'https://example.com/font.woff2', kind: 'url-token', external: true },
        ],
        exports: [],
        entryPoint: 'src/global.css',
      },
      'public/inter-latin-400-BBB.woff2': {
        bytes: 2048,
        inputs: { 'node_modules/@fontsource/inter/files/inter-latin-400-normal.woff2': { bytesInOutput: 2048 } },
        imports: [],
        exports: [],
      },
      'public/global-AAA.css.map': {
        bytes: 50,
        inputs: {},
        imports: [],
        exports: [],
      },
      'public/client-CCC.js': {
        bytes: 200,
        inputs: { 'src/client.js': { bytesInOutput: 200 } },
        imports: [
          { path: 'public/chunks/js/shared-DDD.js', kind: 'import-statement' },
          { path: 'public/lazy-FFF.js', kind: 'dynamic-import' },
        ],
        exports: [],
        entryPoint: 'src/client.js',
      },
      'public/lazy-FFF.js': {
        bytes: 90,
        inputs: { 'src/lazy.js': { bytesInOutput: 90 } },
        imports: [
          { path: 'public/lazy-font-GGG.woff2', kind: 'file-loader' },
        ],
        exports: [],
        entryPoint: 'src/lazy.js',
      },
      'public/lazy-font-GGG.woff2': {
        bytes: 1024,
        inputs: { 'src/fonts/lazy.woff2': { bytesInOutput: 1024 } },
        imports: [],
        exports: [],
      },
      'public/domstack-defaults/style-HHH.css': {
        bytes: 80,
        inputs: { 'src/domstack-defaults/style.css': { bytesInOutput: 80 } },
        imports: [
          { path: 'public/user-font-III.woff2', kind: 'url-token' },
        ],
        exports: [],
        entryPoint: 'src/domstack-defaults/style.css',
      },
      'public/user-font-III.woff2': {
        bytes: 1024,
        inputs: { 'src/domstack-defaults/user.woff2': { bytesInOutput: 1024 } },
        imports: [],
        exports: [],
      },
      'public/chunks/js/shared-DDD.js': {
        bytes: 120,
        inputs: { 'src/shared.js': { bytesInOutput: 120 } },
        imports: [
          { path: 'public/icon-EEE.ico', kind: 'file-loader' },
        ],
        exports: [],
      },
      'public/icon-EEE.ico': {
        bytes: 512,
        inputs: { 'src/assets/icon.ico': { bytesInOutput: 512 } },
        imports: [],
        exports: [],
      },
    },
  })

  const { byEntry, defaultAssets } = extractBundleAssets(metafile, 'src', 'public')
  assert.deepEqual(defaultAssets, [])
  assert.deepEqual(byEntry['global.css'], [
    {
      url: '/inter-latin-400-BBB.woff2',
      source: 'node_modules/@fontsource/inter/files/inter-latin-400-normal.woff2',
      ext: '.woff2',
      type: 'font/woff2',
      as: 'font',
      bundle: '/global-AAA.css',
    },
  ])
  assert.deepEqual(byEntry['client.js'], [
    {
      url: '/icon-EEE.ico',
      source: 'src/assets/icon.ico',
      ext: '.ico',
      type: 'image/vnd.microsoft.icon',
      as: 'image',
      bundle: '/client-CCC.js',
    },
    {
      url: '/lazy-font-GGG.woff2',
      source: 'src/fonts/lazy.woff2',
      ext: '.woff2',
      type: 'font/woff2',
      as: 'font',
      bundle: '/client-CCC.js',
    },
  ])
  assert.deepEqual(byEntry['domstack-defaults/style.css'], [
    {
      url: '/user-font-III.woff2',
      source: 'src/domstack-defaults/user.woff2',
      ext: '.woff2',
      type: 'font/woff2',
      as: 'font',
      bundle: '/domstack-defaults/style-HHH.css',
    },
  ])
})

test('layouts receive page-scoped hashed bundle assets for preloading fonts', async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'tmp-bundle-assets-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const src = join(root, 'src')
  await mkdir(join(src, 'fonts'), { recursive: true })
  await mkdir(join(src, 'article'), { recursive: true })

  await writeFile(join(src, 'fonts/body.woff2'), 'fake-body-woff2-bytes')
  await writeFile(join(src, 'fonts/display.woff2'), 'fake-display-woff2-bytes')
  await writeFile(join(src, 'global.css'), '@font-face { font-family: Body; src: url("./fonts/body.woff2") format("woff2"); }\n')
  await writeFile(join(src, 'article.layout.css'), '@font-face { font-family: Display; src: url("./fonts/display.woff2") format("woff2"); }\n')
  await writeFile(join(src, 'root.layout.js'), `export default ({ assets = [], children }) => {
  const preloads = assets
    .filter(asset => asset.ext === '.woff2')
    .map(asset => \`<link rel="preload" as="font" href="\${asset.url}" data-source="\${asset.source}">\`)
    .join('')
  return \`<!doctype html><head>\${preloads}</head><body>\${children}</body>\`
}
`)
  await writeFile(join(src, 'article.layout.js'), `export const parentLayout = 'root'
export default ({ children }) => \`<article>\${children}</article>\`
`)
  await writeFile(join(src, 'page.md'), '# Home\n')
  await writeFile(join(src, 'article/page.md'), '---\nlayout: article\n---\n# Article\n')

  const build = await testBuild(src)
  t.after(() => build.cleanup())

  const homeHtml = await build.readOutput('index.html')
  const articleHtml = await build.readOutput('article/index.html')

  const homeHrefs = [...homeHtml.matchAll(/href="(\/[^"]+\.woff2)"/g)].map(m => m[1])
  const articleHrefs = [...articleHtml.matchAll(/href="(\/[^"]+\.woff2)"/g)].map(m => m[1])

  assert.equal(homeHrefs.length, 1, 'home page sees only global font asset')
  assert.match(homeHtml, /data-source="[^"]*fonts\/body\.woff2"/)
  assert.doesNotMatch(homeHtml, /display\.woff2/)

  assert.equal(articleHrefs.length, 2, 'article page sees both global and article layout font assets')
  assert.match(articleHtml, /data-source="[^"]*fonts\/body\.woff2"/)
  assert.match(articleHtml, /data-source="[^"]*fonts\/display\.woff2"/)

  for (const href of articleHrefs) {
    assert.ok(href)
    await access(join(build.dest, href.slice(1)))
  }
})

test('watch mode updates layout asset URLs when CSS changes its imported font', { timeout: 20_000 }, async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'tmp-watch-assets-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const src = join(root, 'src')
  const dest = join(root, 'public')
  await mkdir(join(src, 'fonts'), { recursive: true })

  await writeFile(join(src, 'fonts/font-a.woff2'), 'font-a-bytes')
  await writeFile(join(src, 'fonts/font-b.woff2'), 'font-b-bytes')
  await writeFile(join(src, 'global.css'), '@font-face { font-family: A; src: url("./fonts/font-a.woff2") format("woff2"); }\n')
  await writeFile(join(src, 'root.layout.js'), `export default ({ assets = [], children }) => {
  const fonts = assets.map(a => \`\${a.url}|\${a.source}\`).join(',')
  return \`<!doctype html><meta name="fonts" content="\${fonts}"><body>\${children}</body>\`
}
`)
  await writeFile(join(src, 'page.md'), '# Watch fonts\n')

  const dom = new DomStack(src, dest, { logger: pino({ level: 'silent' }) })
  t.after(async () => {
    if (dom.watching) await dom.stopWatching()
  })
  await dom.watch({ serve: false })

  const initial = await readFile(join(dest, 'index.html'), 'utf8')
  assert.match(initial, /font-a-[A-Z0-9]+\.woff2\|[^"]*fonts\/font-a\.woff2/)

  await writeFile(join(src, 'global.css'), '@font-face { font-family: B; src: url("./fonts/font-b.woff2") format("woff2"); }\n')

  const deadline = Date.now() + 10_000
  let updated = initial
  while (Date.now() < deadline) {
    updated = await readFile(join(dest, 'index.html'), 'utf8')
    if (updated.includes('font-b-')) break
    await delay(50)
  }
  assert.match(updated, /font-b-[A-Z0-9]+\.woff2\|[^"]*fonts\/font-b\.woff2/)
  assert.doesNotMatch(updated, /font-a-/)
})

test('watch mode flushes font changes during startup and upserts incremental global.data caches', { timeout: 20_000 }, async (t) => {
  const root = await mkdtemp(join(import.meta.dirname, 'tmp-watch-startup-assets-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const src = join(root, 'src')
  const dest = join(root, 'public')
  await mkdir(join(src, 'fonts'), { recursive: true })

  await writeFile(join(src, 'fonts/font-a.woff2'), 'font-a-bytes')
  await writeFile(join(src, 'fonts/font-b.woff2'), 'font-b-bytes')
  await writeFile(join(src, 'global.css'), '@font-face { font-family: A; src: url("./fonts/font-a.woff2") format("woff2"); }\n')
  await writeFile(join(src, 'global.data.js'), `export default async ({ pages, previousState, changes, setState }) => {
  const cache = changes.kind === 'reset' || !previousState ? new Map() : new Map(previousState)
  const inputs = changes.kind === 'reset' || !previousState ? pages : changes.upserted
  for (const page of inputs) {
    cache.set(page.sourceId, await page.renderInnerPage())
  }
  setState(cache)
  return { cachedHtml: [...cache.values()].join('|') }
}
`)
  await writeFile(join(src, 'root.layout.js'), `export const vars = { dataDeps: ['cachedHtml'] }
export default ({ assets = [], data, children }) => {
  const fonts = assets.map(a => a.url).join(',')
  return \`<!doctype html><meta name="fonts" content="\${fonts}"><meta name="cached" content="\${data.cachedHtml}"><body>\${children}</body>\`
}
`)
  await writeFile(join(src, 'page.js'), "export default ({ assets = [] }) => assets.map(a => a.url).join(',')\n")

  const dom = new DomStack(src, dest, { logger: pino({ level: 'silent' }) })
  t.after(async () => {
    if (dom.watching) await dom.stopWatching()
  })

  await dom.watch({
    serve: false,
    async onInitialBuild () {
      await writeFile(join(src, 'global.css'), '@font-face { font-family: B; src: url("./fonts/font-b.woff2") format("woff2"); }\n')
      await delay(300)
    },
  })

  const deadline = Date.now() + 10_000
  let html = ''
  while (Date.now() < deadline) {
    html = await readFile(join(dest, 'index.html'), 'utf8')
    if (html.includes('content="/font-b-') && html.includes('name="cached" content="/font-b-')) break
    await delay(50)
  }
  assert.match(html, /name="fonts" content="\/font-b-[A-Z0-9]+\.woff2"/)
  assert.match(html, /name="cached" content="\/font-b-[A-Z0-9]+\.woff2"/)
})
