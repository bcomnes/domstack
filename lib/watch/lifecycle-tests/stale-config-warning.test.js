import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import test from 'node:test'
import pino from 'pino'
import { DomStack } from '../../../index.js'

/**
 * @param {() => Promise<boolean> | boolean} check
 */
async function until (check) {
  for (let attempt = 0; !(await check()); attempt++) {
    assert.ok(attempt < 200, 'watch result did not arrive')
    await setTimeout(25)
  }
}

test('watch reloads global.vars browser defines without restarting', { timeout: 20000 }, async t => {
  const root = await mkdtemp(join(import.meta.dirname, 'reload-browser-vars-'))
  const src = join(root, 'src')
  const dest = join(root, 'dest')
  await mkdir(src)
  await Promise.all(Object.entries({
    'page.html': '<p>Hello</p>',
    'root.layout.js': 'export default ({ children }) => children',
    'global.client.js': 'console.log(API_URL)\n',
    'global.vars.js': `
      export default { layout: 'root' }
      export const browser = { API_URL: 'https://v1.example.com' }
    `,
  }).map(([file, content]) => writeFile(join(src, file), content)))

  const logger = pino({ level: 'silent' })
  const site = new DomStack(src, dest, { logger })
  t.after(async () => {
    if (site.watching) await site.stopWatching()
    await rm(root, { recursive: true, force: true })
  })

  await site.watch({ serve: false })
  const clientOutput = join(dest, 'global.client.js')
  assert.match(await readFile(clientOutput, 'utf8'), /https:\/\/v1\.example\.com/)

  await writeFile(join(src, 'global.vars.js'), `
    export default { layout: 'root' }
    export const browser = { API_URL: 'https://v2.example.com' }
  `)
  await until(async () => /https:\/\/v2\.example\.com/.test(await readFile(clientOutput, 'utf8')))
})

test('watch warns when esbuild.settings changes', { timeout: 20000 }, async t => {
  const root = await mkdtemp(join(import.meta.dirname, 'warn-esbuild-settings-'))
  const src = join(root, 'src')
  const dest = join(root, 'dest')
  await mkdir(src)
  await Promise.all(Object.entries({
    'page.html': '<p>Hello</p>',
    'root.layout.js': 'export default ({ children }) => children',
    'global.vars.js': "export default { layout: 'root' }",
    'esbuild.settings.js': 'export default opts => ({ ...opts, banner: { js: "// v1" } })\n',
  }).map(([file, content]) => writeFile(join(src, file), content)))

  /** @type {Array<{ level: number, msg: string }>} */
  const records = []
  const logger = pino({ level: 'info' }, { write: chunk => records.push(JSON.parse(chunk)) })
  const site = new DomStack(src, dest, { logger })
  t.after(async () => {
    if (site.watching) await site.stopWatching()
    await rm(root, { recursive: true, force: true })
  })

  await site.watch({ serve: false })
  assert.equal(records.filter(r => r.level === 40 && /esbuild\.settings/i.test(r.msg)).length, 0)

  await writeFile(join(src, 'esbuild.settings.js'), 'export default opts => ({ ...opts, banner: { js: "// v2" } })\n')
  await until(() => records.some(r => r.level === 40 && /esbuild\.settings/i.test(r.msg) && /restart/i.test(r.msg)))
})
