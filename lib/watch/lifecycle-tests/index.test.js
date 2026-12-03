/**
 * @import { TestContext } from 'node:test'
 * @import { FSWatcher } from 'chokidar'
 */
import { test } from 'node:test'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import fsPromises, { mkdtemp, mkdir, writeFile, readFile, rm, access } from 'node:fs/promises'
import { Server } from 'node:net'
import { join, resolve } from 'node:path'
import { requestWatchRebuild, requestWatchStop, startWatchControl } from '../control.js'
import { claimDestination } from '../../destination-claim.js'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import chokidar from 'chokidar'
import { createSessionRegistry } from '@domstack/sync'
import { DomStack } from '../../../index.js'

/**
 * @param {TestContext} t
 * @param {(watcher: FSWatcher) => void} [onWatcher]
 * @param {string} [prefix]
 */
async function fixture (t, onWatcher, prefix = '.tmp-') {
  const root = await mkdtemp(join(import.meta.dirname, prefix))
  const src = join(root, 'src')
  const dest = join(root, 'public')
  await mkdir(src)
  await writeFile(join(src, 'root.layout.js'), 'export default ({ children }) => children\n')
  await writeFile(join(src, 'page.js'), "export default () => 'initial'\n")
  const dom = new DomStack(src, dest)
  /** @type {FSWatcher | undefined} */
  let watcher
  const watch = chokidar.watch
  /** @param {Parameters<typeof watch>} args */
  const captureWatcher = (...args) => {
    const result = watch(...args)
    // The dev server also uses Chokidar; only capture domstack's source watcher.
    if (args[0] === src) {
      watcher = result
      onWatcher?.(watcher)
    }
    return result
  }
  t.mock.method(chokidar, 'watch', captureWatcher)
  t.after(async () => {
    if (dom.watching) await dom.stopWatching()
    await rm(root, { recursive: true, force: true })
  })
  return {
    dom,
    src,
    dest,
    watcher: () => {
      assert.ok(watcher)
      return watcher
    }
  }
}

const run = promisify(execFile)
const cli = resolve(import.meta.dirname, '../../../bin.js')
const inUse = { code: 'DOMSTACK_DESTINATION_IN_USE' }

/** @param {{ src: string; dest: string }} site @param {string[]} args */
function runBuild (site, ...args) {
  return run(process.execPath, [cli, 'build', '--src', site.src, '--dest', site.dest, ...args], { timeout: 15_000 })
}

/** @param {RegExp} pattern */
function cliFailure (pattern) {
  return (/** @type {unknown} */ error) => {
    assert.ok(error instanceof Error && 'stderr' in error && 'code' in error)
    assert.equal(error.code, 1, String(error.stderr))
    assert.match(String(error.stderr), pattern)
    return true
  }
}

const checkConflict = cliFailure(/Destination is in use/)

test('a watch keeps its destination claimed until an in-flight copy finishes', { timeout: 15_000 }, async t => {
  const site = await fixture(t, undefined, 'tmp-claim-')
  const assets = join(site.src, 'assets')
  await mkdir(assets)
  await writeFile(join(assets, 'image.txt'), 'watch copied this')
  const entered = Promise.withResolvers()
  const unblock = Promise.withResolvers()
  const target = join(site.dest, 'assets')
  const mkdirOriginal = fsPromises.mkdir
  t.mock.method(fsPromises, 'mkdir', async (/** @type {string} */ dir, /** @type {{ recursive: true }} */ options) => {
    if (resolve(dir) === target) {
      entered.resolve(undefined)
      await unblock.promise
    }
    return mkdirOriginal(dir, options)
  })
  const starting = site.dom.watch({ serve: false })
  /** @type {Promise<void> | undefined} */
  let stopping
  try {
    await Promise.race([entered.promise, starting.then(() => { throw new Error('watch did not start the copy') })])
    const other = new DomStack(site.src, site.dest)
    await assert.rejects(other.watch({ serve: false }), inUse)
    stopping = site.dom.stopWatching()
    await assert.rejects(other.build(), inUse)
    await assert.rejects(runBuild(site), process.getuid ? cliFailure(/session is stopping/) : cliFailure(/not available on this platform/))
    await assert.rejects(access(join(target, 'image.txt')), { code: 'ENOENT' })
  } finally {
    unblock.resolve(undefined)
    await Promise.all([starting, stopping])
  }
  assert.equal(await readFile(join(target, 'image.txt'), 'utf8'), 'watch copied this')
  await runBuild(site)
})

for (const kind of ['static', 'extra']) {
  test(`failed ${kind} copies keep the one-shot claim until sibling writes finish`, { timeout: 15_000 }, async t => {
    const site = await fixture(t, undefined, 'tmp-claim-')
    const copySource = kind === 'static' ? site.src : join(site.src, '..', 'extra')
    const dom = kind === 'static' ? site.dom : new DomStack(site.src, site.dest, { copy: [copySource] })
    for (const name of ['slow', 'broken']) {
      await mkdir(join(copySource, name), { recursive: true })
      await writeFile(join(copySource, name, 'file.txt'), name)
    }
    const entered = Promise.withResolvers()
    const failed = Promise.withResolvers()
    const unblock = Promise.withResolvers()
    const mkdirOriginal = fsPromises.mkdir
    t.mock.method(fsPromises, 'mkdir', async (/** @type {string} */ dir, /** @type {{ recursive: true }} */ options) => {
      if (resolve(dir) === join(site.dest, 'slow')) {
        entered.resolve(undefined)
        await unblock.promise
      }
      if (resolve(dir) === join(site.dest, 'broken')) {
        await entered.promise
        failed.resolve(undefined)
        throw new Error('injected copy failure')
      }
      return mkdirOriginal(dir, options)
    })
    const checked = assert.rejects(dom.build(), /Prebuild finished but there were errors/)
    try {
      await Promise.race([failed.promise, checked.then(() => { throw new Error('build did not reach the failed copy') })])
      await assert.rejects(runBuild(site), checkConflict)
      await assert.rejects(access(join(site.dest, 'slow', 'file.txt')), { code: 'ENOENT' })
    } finally {
      unblock.resolve(undefined)
      await checked
    }
    assert.equal(await readFile(join(site.dest, 'slow', 'file.txt'), 'utf8'), 'slow')
    await runBuild(site)
  })
}

/** @param {TestContext} t @param {string} directory */
function useRegistry (t, directory) {
  const previous = process.env['DOMSTACK_SESSION_DIR']
  process.env['DOMSTACK_SESSION_DIR'] = directory
  t.after(() => {
    if (previous === undefined) delete process.env['DOMSTACK_SESSION_DIR']
    else process.env['DOMSTACK_SESSION_DIR'] = previous
  })
  return createSessionRegistry({ directory })
}

test('watchInfo exposes lifecycle without replacing the initial build report', async t => {
  const site = await fixture(t)
  const registry = useRegistry(t, join(site.dest, '..', 'registry'))
  const watchInfo = () => site.dom.watchInfo
  assert.equal(watchInfo(), null)
  let initial
  const report = await site.dom.watch({
    serve: false,
    port: undefined,
    async onInitialBuild (result) {
      initial = result
      const info = watchInfo()
      assert.ok(info?.id)
      assert.equal(info.state, 'starting')
      assert.equal((await registry.get(info.id))?.state, 'starting')
    },
  })
  assert.equal(report, initial)
  const info = watchInfo()
  assert.ok(info?.id)
  assert.equal(info.state, 'watching')
  assert.equal(info.port, null)
  assert.equal(info.url, null)
  assert.equal((await registry.get(info.id))?.state, 'watching')
  const stopping = site.dom.stopWatching()
  assert.equal(watchInfo()?.state, 'stopping')
  await stopping
  assert.equal(watchInfo(), null)
  assert.equal(await registry.get(info.id), null)
})

test('delegated builds skip idle renders, process pending edits, and report failures', { timeout: 15_000, skip: !process.getuid }, async t => {
  const site = await fixture(t)
  useRegistry(t, join(site.dest, '..', 'registry'))
  await writeFile(join(site.src, '.value'), 'initial data')
  const page = join(site.src, 'page.js')
  const trace = join(site.src, '.trace')
  await writeFile(page, `import { appendFile, readFile } from 'node:fs/promises'
export default async () => {
  const value = await readFile(new URL('./.value', import.meta.url), 'utf8')
  if (value === 'broken') throw new Error('intentional render failure')
  await appendFile(new URL('./.trace', import.meta.url), value + '\\n')
  return value
}
`)
  await site.dom.watch({
    serve: false,
    async onInitialBuild () {
      const id = site.dom.watchInfo?.id
      assert.ok(id)
      await assert.rejects(requestWatchRebuild(id), /still starting/)
    },
  })
  const readOutput = () => readFile(join(site.dest, 'index.html'), 'utf8')
  assert.match(await readOutput(), /initial data/)
  const idleHandOff = await runBuild(site)
  assert.match(idleHandOff.stdout, /Watch build queue checked successfully/)
  assert.match(idleHandOff.stdout, /Site:\s+not serving/)
  assert.match(idleHandOff.stdout, /Last build:.*no pending changes/)
  assert.match(idleHandOff.stdout, /pass --replace-watch to stop it and run a full production build/)
  assert.equal(await readFile(trace, 'utf8'), 'initial data\n')
  await writeFile(join(site.src, '.value'), 'broken')
  site.watcher().emit('change', page)
  await assert.rejects(runBuild(site), cliFailure(/last watch build failed|Page build finished but there were errors/))
  await assert.rejects(runBuild(site, '--drafts'), cliFailure(/Cannot delegate with --drafts/))
  await assert.rejects(runBuild({ ...site, src: join(site.src, 'other') }), checkConflict)
  await assert.rejects(runBuild({ ...site, dest: join(site.dest, 'nested') }), checkConflict)
  assert.equal(site.dom.watching, true)
  await writeFile(join(site.src, '.value'), 'updated data')
  site.watcher().emit('change', page)
  const requests = await Promise.all([runBuild(site), runBuild(site)])
  for (const request of requests) assert.match(request.stdout, /Watch build queue checked successfully/)
  assert.equal(await readFile(trace, 'utf8'), 'initial data\nupdated data\n')
  assert.match(await readOutput(), /updated data/)
})

test('delegated builds succeed when output flags match the active watcher and refuse when they differ', { timeout: 20_000, skip: !process.getuid }, async t => {
  const site = await fixture(t)
  useRegistry(t, join(site.dest, '..', 'registry'))
  const copyA = join(site.src, '..', 'images')
  const copyB = join(site.src, '..', 'media')
  await mkdir(copyA)
  await mkdir(copyB)
  await writeFile(join(copyA, 'logo.txt'), 'logo')
  await writeFile(join(copyB, 'clip.txt'), 'clip')

  const dom = new DomStack(site.src, site.dest, {
    copy: [copyA, copyB],
    ignore: ['scratch', 'notes'],
    buildDrafts: true,
    metafile: false,
    clean: false,
    domstackManifest: true,
  })
  t.after(async () => {
    if (dom.watching) await dom.stopWatching()
  })
  await dom.watch({ serve: false })

  const matching = await runBuild(
    site,
    '--copy', copyB,
    '--copy', copyA,
    '--ignore', 'notes,scratch',
    '--drafts',
    '--noEsbuildMeta',
    '--no-clean'
  )
  assert.match(matching.stdout, /Watch build queue checked successfully/)

  await assert.rejects(runBuild(site), cliFailure(/Cannot delegate with --copy, --drafts, --ignore, --noEsbuildMeta, --no-clean/))
  await assert.rejects(
    runBuild(site, '--copy', copyA, '--ignore', 'notes,scratch', '--drafts', '--noEsbuildMeta', '--no-clean'),
    cliFailure(/Cannot delegate with --copy/)
  )
  await assert.rejects(
    runBuild(site, '--copy', copyA, '--copy', copyB, '--ignore', 'notes,scratch', '--drafts', '--noEsbuildMeta', '--no-clean', '--domstackManifest'),
    cliFailure(/Cannot delegate with --domstackManifest/)
  )
})

test('replacement waits for an active rebuild and stops only the embedded session', { timeout: 20_000, skip: !process.getuid }, async t => {
  const site = await fixture(t)
  const other = await fixture(t)
  const registry = useRegistry(t, join(other.dest, '..', 'registry'))
  const block = join(site.src, '.block')
  const entered = join(site.src, '.entered')
  await writeFile(join(site.src, 'page.js'), `import { existsSync, writeFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
export default async () => {
  const block = new URL('./.block', import.meta.url)
  if (existsSync(block)) {
    writeFileSync(new URL('./.entered', import.meta.url), 'entered')
    while (existsSync(block)) await setTimeout(20)
  }
  return 'built'
}
`)
  await site.dom.watch({ serve: false })
  await other.dom.watch({ serve: false })
  const id = site.dom.watchInfo?.id
  assert.ok(id)
  const stale = join(site.dest, 'watch-only.txt')
  await writeFile(stale, 'old artifact')
  await writeFile(block, '')
  site.watcher().emit('change', join(site.src, 'page.js'))
  const waitForRebuild = async () => {
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      if (await access(entered).then(() => true, () => false)) return
      await delay(20)
    }
    assert.fail('Timed out waiting for the rebuild to start')
  }
  /** @type {ReturnType<typeof runBuild> | undefined} */
  let replace
  try {
    await waitForRebuild()
    replace = runBuild(site, '--replace-watch')
    replace.catch(() => {})
    const deadline = Date.now() + 5000
    while (site.dom.watchInfo?.state !== 'stopping' && Date.now() < deadline) await delay(20)
    assert.equal(site.dom.watchInfo?.state, 'stopping')
    await assert.rejects(requestWatchStop(id, 50), /Watch stop timed out/)
    assert.equal(await readFile(stale, 'utf8'), 'old artifact')
    await assert.rejects(new DomStack(site.src, site.dest).build(), inUse)
  } finally {
    await rm(block, { force: true })
    await replace
  }
  const replaceResult = await replace
  assert.match(replaceResult?.stdout ?? '', /Stopping active watch session .* \(PID \d+\) before a full production build/)
  assert.match(replaceResult?.stdout ?? '', /Destination:.*\(cleaning before build\)/)
  assert.match(replaceResult?.stdout ?? '', /Build Success!/)
  assert.equal(site.dom.watchInfo, null)
  assert.equal(await registry.get(id), null)
  assert.equal(other.dom.watching, true)
  await assert.rejects(access(stale), { code: 'ENOENT' })
})

test('remote stop can cancel watch startup from the initial build callback', { skip: !process.getuid }, async t => {
  const site = await fixture(t)
  const registry = useRegistry(t, join(site.dest, '..', 'registry'))
  await site.dom.watch({
    serve: false,
    async onInitialBuild () {
      const id = site.dom.watchInfo?.id
      assert.ok(id)
      await requestWatchStop(id)
    },
  })
  assert.equal(site.dom.watchInfo, null)
  assert.deepEqual(await registry.list(), [])
})

test('replacement refuses destinations containing the source before stopping the watcher', { skip: !process.getuid }, async t => {
  const site = await fixture(t)
  useRegistry(t, join(site.dest, '..', 'registry'))
  const dest = join(site.src, '..')
  const dom = new DomStack(site.src, dest)
  await dom.watch({ serve: false })
  try {
    await assert.rejects(runBuild({ ...site, dest }, '--replace-watch'), cliFailure(/Refusing to clean unsafe build destination/))
    await assert.rejects(runBuild({ ...site, src: join(site.src, 'other'), dest }, '--replace-watch'), checkConflict)
    await assert.rejects(runBuild({ ...site, dest: join(dest, 'nested') }, '--replace-watch'), checkConflict)
    assert.equal(dom.watching, true)
    await access(join(site.src, 'page.js'))
  } finally {
    await dom.stopWatching()
  }
})

test('replacement cannot clean if a competing writer claims the destination first', { skip: !process.getuid }, async t => {
  const site = await fixture(t)
  const registry = useRegistry(t, join(site.dest, '..', 'registry'))
  await mkdir(site.dest)
  const sentinel = join(site.dest, 'keep.txt')
  await writeFile(sentinel, 'competing owner')
  const owner = await claimDestination(site.dest)
  t.after(() => owner.release())
  const registration = await registry.register({
    kind: 'domstack-watch',
    state: 'watching',
    cwd: process.cwd(),
    source: await fsPromises.realpath(site.src),
    destination: owner.destination,
  })
  t.after(() => registration.dispose())
  const close = await startWatchControl(registration.id, async () => {}, async () => {
    await owner.release()
    const next = await claimDestination(site.dest)
    t.after(() => next.release())
  })
  t.after(close)
  await assert.rejects(runBuild(site, '--replace-watch'), checkConflict)
  assert.equal(await readFile(sentinel, 'utf8'), 'competing owner')
})

test('watch closes discovery on startup failure', async t => {
  const site = await fixture(t)
  const registry = useRegistry(t, join(site.dest, '..', 'registry'))
  await assert.rejects(site.dom.watch({
    serve: false,
    onInitialBuild () { throw new Error('initial callback failed') },
  }), /initial callback failed/)
  assert.equal(site.dom.watchInfo, null)
  assert.deepEqual(await registry.list(), [])
})

test('watchInfo survives an unavailable registry', async t => {
  const site = await fixture(t)
  const directory = join(site.dest, '..', 'registry')
  await writeFile(directory, 'not a directory')
  useRegistry(t, directory)
  await site.dom.watch({ serve: false })
  assert.ok(site.dom.watchInfo?.id)
  assert.equal(site.dom.watchInfo.state, 'watching')
  await site.dom.stopWatching()
  assert.equal(site.dom.watchInfo, null)
})

test('idle facade reports no watch session before startup and after shutdown', { timeout: 15_000 }, async t => {
  const site = await fixture(t)
  assert.equal(site.dom.watching, false)
  await assert.doesNotReject(site.dom.settled())
  await assert.rejects(site.dom.stopWatching(), { message: 'Not watching' })

  await site.dom.watch({ serve: false })
  await site.dom.stopWatching()

  assert.equal(site.dom.watching, false)
  await assert.doesNotReject(site.dom.settled())
  await assert.rejects(site.dom.stopWatching(), { message: 'Not watching' })
})

test('watch uses replaced facade options before startup and across sessions', { timeout: 15_000 }, async t => {
  const site = await fixture(t)
  await writeFile(join(site.src, 'draft.draft.md'), '# Draft\n')

  for (const buildDrafts of [true, false]) {
    site.dom.opts = { ...site.dom.opts, buildDrafts }
    const built = await site.dom.build()
    const watched = await site.dom.watch({ serve: false })
    for (const report of [built, watched]) {
      assert.equal(report.siteData.pages.some(page => page.pageFile.relname === 'draft.draft.md'), buildDrafts)
    }
    await site.dom.stopWatching()
  }
})

test('shutdown during the initial build drains startup and permits a retry', { timeout: 15_000 }, async t => {
  const site = await fixture(t)
  let callbacks = 0
  const starting = site.dom.watch({
    serve: true,
    onInitialBuild () { callbacks++ },
  })
  assert.equal(site.dom.watching, true)
  const shutdown = site.dom.stopWatching()
  const repeatedShutdown = site.dom.stopWatching()
  await assert.rejects(site.dom.watch({ serve: false }), /Already watching/)
  await Promise.all([starting, shutdown, repeatedShutdown])
  assert.equal(callbacks, 0)
  assert.equal(site.dom.watching, false)
  assert.equal(site.watcher().closed, true)
  assert.equal(site.watcher().listenerCount('ready'), 0)
  await site.dom.watch({ serve: false })
  await site.dom.stopWatching()
})

test('shutdown cancels watcher readiness without waiting for a ready event', { timeout: 15_000 }, async t => {
  const reachedReady = Promise.withResolvers()
  let holdReady = true
  const site = await fixture(t, watcher => {
    if (!holdReady) return
    const emit = watcher.emit.bind(watcher)
    /** @param {Parameters<typeof emit>} args */
    const emitWithoutReady = (...args) => {
      if (args[0] === 'ready') {
        reachedReady.resolve(undefined)
        return false
      }
      return emit(...args)
    }
    t.mock.method(watcher, 'emit', emitWithoutReady)
  })
  const registry = useRegistry(t, join(site.dest, '..', 'registry'))
  let callbacks = 0
  const starting = site.dom.watch({
    serve: false,
    onInitialBuild () { callbacks++ },
  })
  await reachedReady.promise
  await Promise.all([site.dom.stopWatching(), starting])
  assert.deepEqual(await registry.list(), [])
  assert.equal(callbacks, 0)
  assert.equal(site.dom.watching, false)
  assert.equal(site.watcher().closed, true)
  assert.equal(site.watcher().listenerCount('ready'), 0)
  assert.equal(site.watcher().listenerCount('change'), 0)
  holdReady = false
  await site.dom.watch({ serve: false })
  await site.dom.stopWatching()
})

test('shutdown cancels a pending copy scan without acquiring late native watchers', { timeout: 15_000 }, async t => {
  const site = await fixture(t)
  const copyDir = join(site.src, '..', 'copy')
  await mkdir(copyDir)
  await writeFile(join(copyDir, 'asset.txt'), 'copied')
  const dom = new DomStack(site.src, site.dest, { copy: [copyDir] })
  t.after(async () => { if (dom.watching) await dom.stopWatching() })
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const resumed = Promise.withResolvers()
  const lstat = fsPromises.lstat
  let rootChecks = 0
  /** @param {Parameters<typeof lstat>} args */
  const lstatWithGate = async (...args) => {
    // Hold the symlink check after cpx2's first session guard: the 9.0.1 leak window.
    if (resolve(String(args[0])) === copyDir && ++rootChecks === 2) {
      entered.resolve(undefined)
      await release.promise
      try {
        return await Reflect.apply(lstat, fsPromises, args)
      } finally {
        resumed.resolve(undefined)
      }
    }
    return Reflect.apply(lstat, fsPromises, args)
  }
  t.mock.method(fsPromises, 'lstat', lstatWithGate)
  const watch = fs.watch
  /** @type {ReturnType<typeof watch>[]} */
  const handles = []
  /** @type {Promise<unknown>[]} */
  const closures = []
  /** @param {Parameters<typeof watch>} args */
  const trackNativeWatcher = (...args) => {
    const watcher = Reflect.apply(watch, fs, args)
    if (resolve(String(args[0])) === copyDir) {
      handles.push(watcher)
      closures.push(once(watcher, 'close'))
    }
    return watcher
  }
  t.mock.method(fs, 'watch', trackNativeWatcher)
  const starting = dom.watch({ serve: false })
  try {
    await entered.promise
    // Shutdown must finish while the scan is still held, not wait for watch-ready.
    await Promise.all([starting, dom.stopWatching()])
    assert.equal(dom.watching, false)
    release.resolve(undefined)
    await resumed.promise
    await setImmediate()
    assert.equal(handles.length, 0)
    await assert.rejects(access(join(site.dest, 'asset.txt')), { code: 'ENOENT' })

    await dom.watch({ serve: false })
    assert.equal(await readFile(join(site.dest, 'asset.txt'), 'utf8'), 'copied')
    assert.ok(handles.length > 0)
    await dom.stopWatching()
    await Promise.all(closures)
    assert.equal(dom.watching, false)
  } finally {
    release.resolve(undefined)
    await starting
    await resumed.promise
    await setImmediate()
    // Also close any leaked handles when checking against a regressed dependency.
    for (const handle of handles) handle.close()
    await Promise.all(closures)
  }
})

test('copy watcher startup errors settle watch and permit a retry', { timeout: 15_000 }, async t => {
  const site = await fixture(t)
  const copyDir = join(site.src, '..', 'missing-copy')
  const dom = new DomStack(site.src, site.dest, { copy: [copyDir] })
  t.after(async () => { if (dom.watching) await dom.stopWatching() })
  await assert.rejects(dom.watch({ serve: false }), error => {
    assert.ok(error instanceof AggregateError)
    assert.equal(error.message, 'Copy watch startup failed')
    assert.equal(error.errors[0].code, 'ENOENT')
    return true
  })
  assert.equal(dom.watching, false)
  await mkdir(copyDir)
  await writeFile(join(copyDir, 'asset.txt'), 'copied')
  await dom.watch({ serve: false })
  assert.equal(await readFile(join(site.dest, 'asset.txt'), 'utf8'), 'copied')
  await dom.stopWatching()
})

test('shutdown drains late server creation and closes its listening ports', { timeout: 15_000 }, async t => {
  const site = await fixture(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const listen = Server.prototype.listen
  /** @type {Set<Server>} */
  const servers = new Set()
  let holdListen = true
  /**
   * @this {Server}
   * @param {Parameters<typeof listen>} args
   */
  function listenWithGate (...args) {
    if (typeof args[0] === 'string') return Reflect.apply(listen, this, args)
    servers.add(this)
    if (holdListen) {
      holdListen = false
      entered.resolve(undefined)
      // Hold the real server factory at its first TCP bind, not a replacement
      // server implementation. After release, all normal server resources start.
      release.promise.then(() => Reflect.apply(listen, this, args))
      return this
    }
    return Reflect.apply(listen, this, args)
  }
  t.mock.method(Server.prototype, 'listen', listenWithGate)
  const starting = site.dom.watch({ serve: true })
  try {
    await entered.promise
    let stopped = false
    const shutdown = site.dom.stopWatching().then(() => { stopped = true })
    await delay(20)
    assert.equal(stopped, false)
    await assert.rejects(site.dom.watch({ serve: false }), /Already watching/)
    release.resolve(undefined)
    await Promise.all([starting, shutdown])
    assert.ok(servers.size > 0)
    assert.ok([...servers].every(server => !server.listening))
    assert.equal(site.dom.watching, false)
    assert.equal(site.watcher().listenerCount('change'), 0)

    // A normal served session must still start, serve the page, and stop afterward.
    await site.dom.watch({ serve: true })
    const pages = await Promise.all([...servers].filter(server => server.listening).map(async server => {
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      const response = await fetch(`http://127.0.0.1:${address.port}/`)
      return response.text()
    }))
    assert.ok(pages.some(page => page.includes('initial')))
    await site.dom.stopWatching()
    assert.ok([...servers].every(server => !server.listening))
  } finally {
    release.resolve(undefined)
    await starting
  }
})

test('shutdown awaits asynchronous watcher closure and supports repeated cycles', async t => {
  const site = await fixture(t)
  await site.dom.watch({ serve: false })
  const watcher = site.watcher()
  const close = watcher.close.bind(watcher)
  const gate = Promise.withResolvers()
  t.mock.method(watcher, 'close', async () => {
    await close()
    await gate.promise
  })
  let stopped = false
  const shutdown = site.dom.stopWatching().then(() => { stopped = true })
  await delay(20)
  assert.equal(stopped, false)
  await assert.rejects(site.dom.watch({ serve: false }), /Already watching/)
  gate.resolve(undefined)
  await shutdown
  assert.equal(site.dom.watching, false)
  for (let i = 0; i < 3; i++) {
    await site.dom.watch({ serve: false })
    await site.dom.stopWatching()
    assert.equal(site.watcher().closed, true)
  }
})

test('failed startup closes acquired watchers and permits a retry', async t => {
  const site = await fixture(t)
  await assert.rejects(site.dom.watch({
    serve: false,
    onInitialBuild () { throw new Error('callback failed') },
  }), /callback failed/)
  assert.equal(site.watcher().closed, true)
  assert.equal(site.dom.watching, false)
  await site.dom.watch({ serve: false })
  await site.dom.stopWatching()
})

test('stopping in the initial-build callback does not resume watch startup', async t => {
  const site = await fixture(t)
  await site.dom.watch({
    serve: true,
    onInitialBuild: () => site.dom.stopWatching(),
  })
  assert.equal(site.dom.watching, false)
  assert.equal(site.watcher().closed, true)
  assert.equal(site.watcher().listenerCount('change'), 0)
  await site.dom.watch({ serve: false })
  await site.dom.stopWatching()
})

test('a late callback failure cannot clean up a replacement session', { timeout: 15_000 }, async t => {
  const site = await fixture(t)
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const starting = site.dom.watch({
    serve: true,
    async onInitialBuild () {
      entered.resolve(undefined)
      await release.promise
      throw new Error('old callback failed')
    },
  })
  const failed = assert.rejects(starting, /old callback failed/)
  try {
    await entered.promise
    await site.dom.stopWatching()
    await site.dom.watch({ serve: false })
    const replacement = site.watcher()
    release.resolve(undefined)
    await failed
    assert.equal(site.dom.watching, true)
    assert.equal(replacement.closed, false)
    assert.equal(replacement.listenerCount('change'), 1)
    await site.dom.stopWatching()
  } finally {
    release.resolve(undefined)
    await failed
  }
})

test('cleanup reports close failures after releasing remaining resources', async t => {
  const site = await fixture(t)
  await site.dom.watch({ serve: false })
  const watcher = site.watcher()
  const close = watcher.close.bind(watcher)
  t.mock.method(watcher, 'close', async () => {
    await close()
    throw new Error('close failed')
  })
  await assert.rejects(site.dom.stopWatching(), error => {
    assert.ok(error instanceof AggregateError)
    assert.match(error.errors[0].message, /close failed/)
    return true
  })
  assert.equal(site.dom.watching, false)
  await site.dom.watch({ serve: false })
  await site.dom.stopWatching()
})

test('readiness failure preserves both startup and cleanup errors', { timeout: 15_000 }, async t => {
  const startupError = new Error('watcher failed before ready')
  const cleanupError = new Error('watcher close failed')
  let failReady = true
  let closes = 0
  const site = await fixture(t, watcher => {
    if (!failReady) return
    const emit = watcher.emit.bind(watcher)
    /** @param {Parameters<typeof emit>} args */
    const emitErrorInsteadOfReady = (...args) => {
      if (args[0] === 'ready') return emit('error', startupError)
      return emit(...args)
    }
    t.mock.method(watcher, 'emit', emitErrorInsteadOfReady)
    const close = watcher.close.bind(watcher)
    t.mock.method(watcher, 'close', async () => {
      closes++
      await close()
      throw cleanupError
    })
  })
  await assert.rejects(site.dom.watch({ serve: false }), error => {
    assert.ok(error instanceof AggregateError)
    assert.equal(error.errors[0], startupError)
    assert.ok(error.errors[1] instanceof AggregateError)
    assert.deepEqual(error.errors[1].errors, [cleanupError])
    return true
  })
  assert.equal(closes, 1)
  assert.equal(site.dom.watching, false)
  assert.equal(site.watcher().closed, true)
  failReady = false
  await site.dom.watch({ serve: false })
  await site.dom.stopWatching()
})

test('a callback-requested stop reports its cleanup failure only once', { timeout: 15_000 }, async t => {
  const site = await fixture(t)
  const cleanupError = new Error('watcher close failed')
  let closes = 0
  await assert.rejects(site.dom.watch({
    serve: true,
    onInitialBuild () {
      const watcher = site.watcher()
      const close = watcher.close.bind(watcher)
      t.mock.method(watcher, 'close', async () => {
        closes++
        await close()
        throw cleanupError
      })
      return site.dom.stopWatching()
    },
  }), error => {
    assert.ok(error instanceof AggregateError)
    assert.deepEqual(error.errors, [cleanupError])
    return true
  })
  assert.equal(closes, 1)
  assert.equal(site.dom.watching, false)
  await site.dom.watch({ serve: false })
  await site.dom.stopWatching()
})

test('service-worker startup failure disposes both esbuild contexts', async t => {
  const site = await fixture(t)
  await writeFile(join(site.src, 'client.js'), 'console.log("client")\n')
  await writeFile(join(site.src, 'service-worker.js'), 'export default (\n')
  await writeFile(join(site.src, 'esbuild.settings.js'), `import { appendFileSync } from 'node:fs'
export default options => ({ ...options, plugins: [{
  name: 'observe-disposal',
  setup (build) {
    build.onDispose(() => appendFileSync(import.meta.dirname + '/.disposed', 'disposed\\n'))
  },
}] })
`)
  await assert.rejects(site.dom.watch({ serve: false }), /Error starting esbuild watch context/)
  for (let i = 0; i < 100; i++) {
    const contents = await readFile(join(site.src, '.disposed'), 'utf8').catch(() => '')
    if (contents === 'disposed\ndisposed\n') break
    await delay(10)
  }
  assert.equal(await readFile(join(site.src, '.disposed'), 'utf8'), 'disposed\ndisposed\n')
  assert.equal(site.dom.watching, false)
})

test('shutdown drains an active page build and cancels queued events', { timeout: 15_000 }, async t => {
  const site = await fixture(t)
  await writeFile(join(site.src, 'page.js'), `import { existsSync, writeFileSync, appendFileSync } from 'node:fs'
import { setTimeout } from 'node:timers/promises'
export default async () => {
  const root = import.meta.dirname
  if (existsSync(root + '/.block')) {
    appendFileSync(root + '/.runs', 'run\\n')
    writeFileSync(root + '/.started', '')
    while (!existsSync(root + '/.release')) await setTimeout(10)
  }
  return 'rendered'
}
`)
  await site.dom.watch({ serve: false })
  await writeFile(join(site.src, '.block'), '')
  site.watcher().emit('change', join(site.src, 'page.js'))
  for (let i = 0; i < 500; i++) {
    if (await access(join(site.src, '.started')).then(() => true, () => false)) break
    await delay(10)
  }
  await access(join(site.src, '.started'))
  site.watcher().emit('change', join(site.src, 'page.js'))
  let stopped = false
  const shutdown = site.dom.stopWatching().then(() => { stopped = true })
  await delay(20)
  assert.equal(stopped, false)
  await writeFile(join(site.src, '.release'), '')
  await shutdown
  assert.equal(await readFile(join(site.src, '.runs'), 'utf8'), 'run\n')
  assert.equal(await readFile(join(site.dest, 'index.html'), 'utf8'), 'rendered')
})
