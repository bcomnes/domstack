/** @import { TestContext } from 'node:test' */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { checkDestinationClaimSupport, claimDestination } from './destination-claim.js'

/** @param {TestContext} t */
async function fixture (t) {
  const root = await mkdtemp(join(tmpdir(), 'domstack-claim-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'locks')
  const dest = join(root, 'dist')
  return { root, directory, dest }
}

const conflict = { code: 'DOMSTACK_DESTINATION_IN_USE' }
const nativeSupported = (await checkDestinationClaimSupport()).supported

test('claims block identical and nested destinations in both orders, but not siblings', { skip: !nativeSupported }, async t => {
  const { root, directory, dest } = await fixture(t)
  const nested = join(dest, 'docs')
  const orders = /** @type {const} */ ([[dest, nested], [nested, dest]])
  for (const [first, blocked] of orders) {
    const owner = await claimDestination(first, { directory })
    assert.equal(owner.supported, true)
    try {
      await assert.rejects(claimDestination(first, { directory }), conflict)
      await assert.rejects(claimDestination(blocked, { directory }), conflict)
      const peer = await claimDestination(join(root, 'dist-old'), { directory })
      await peer.release()
      if (first === nested) {
        const sibling = await claimDestination(join(dest, 'blog'), { directory })
        await sibling.release()
      }
      await assert.rejects(access(dest), { code: 'ENOENT' })
    } finally {
      await owner.release()
    }
  }
})

test('claims resolve aliases before creating a missing destination', { skip: !nativeSupported }, async t => {
  const { root, directory, dest } = await fixture(t)
  const alias = join(root, 'alias')
  await symlink(root, alias, 'junction')
  const owner = await claimDestination(join(alias, 'dist'), { directory })
  try {
    assert.equal(owner.destination, join(await realpath(root), 'dist'))
    await mkdir(dest)
    await assert.rejects(claimDestination(dest, { directory }), conflict)
  } finally {
    await owner.release()
  }
})

test('claims are shared across TMPDIR values and survive pauses but not process exit', { timeout: 10000, skip: !process.getuid || !nativeSupported }, async t => {
  const { root, dest } = await fixture(t)
  const alternateTmp = join(root, 'alternate-tmp')
  await mkdir(alternateTmp)
  const moduleUrl = new URL('./destination-claim.js', import.meta.url).href
  const script = `
    import { claimDestination } from ${JSON.stringify(moduleUrl)}
    const claim = await claimDestination(process.argv[1])
    setInterval(() => { if (!claim.destination) throw new Error('lost claim') }, 1000)
    process.send('claimed')
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dest], {
    env: { ...process.env, TMPDIR: alternateTmp },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  const exited = once(child, 'exit')
  try {
    await Promise.race([
      once(child, 'message'),
      exited.then(() => { throw new Error('Claim holder exited before reporting readiness') }),
    ])
    assert.equal(child.kill('SIGSTOP'), true)
    await assert.rejects(claimDestination(dest), conflict)
  } finally {
    child.kill('SIGKILL')
    await exited
  }
  const successor = await claimDestination(dest)
  await successor.release()
})

test('warns and returns a no-op claim when fs-native-extensions is unavailable', async t => {
  const { root, directory, dest } = await fixture(t)
  /** @type {string[]} */
  const warnings = []
  const logger = { warn: (/** @type {string} */ msg) => { warnings.push(msg) } }
  const loadNativeLock = () => { throw new Error('No native build was found') }

  assert.equal((await checkDestinationClaimSupport(loadNativeLock)).supported, false)
  const claim = await claimDestination(dest, { directory, logger, loadNativeLock })
  assert.equal(claim.supported, false)
  assert.equal(claim.destination, join(await realpath(root), 'dist'))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /Destination claims are not supported.*fs-native-extensions.*No native build was found/)
  await claim.release()
  await assert.rejects(access(directory), { code: 'ENOENT' })
})

test('warns and falls back when native tryLock reports ENOSYS', async t => {
  const { root, directory, dest } = await fixture(t)
  /** @type {string[]} */
  const warnings = []
  const logger = { warn: (/** @type {string} */ msg) => { warnings.push(msg) } }
  const loadNativeLock = () => ({
    tryLock () {
      throw Object.assign(new Error('Function not implemented'), { code: 'ENOSYS' })
    },
  })

  const claim = await claimDestination(dest, { directory, logger, loadNativeLock })
  assert.equal(claim.supported, false)
  assert.equal(claim.destination, join(await realpath(root), 'dist'))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /Destination claims are not supported.*Function not implemented/)
  await claim.release()
})

test('degrades gracefully with a single warning when optional native locking is unavailable in this environment', { skip: nativeSupported }, async t => {
  const { root, directory, dest } = await fixture(t)
  /** @type {string[]} */
  const warnings = []
  const logger = { warn: (/** @type {string} */ msg) => { warnings.push(msg) } }

  const first = await claimDestination(dest, { directory, logger })
  const second = await claimDestination(dest, { directory, logger })
  assert.equal(first.supported, false)
  assert.equal(second.supported, false)
  assert.equal(first.destination, join(await realpath(root), 'dist'))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0] ?? '', /Destination claims are not supported/)
  await first.release()
  await second.release()
})
