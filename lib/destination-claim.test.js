/** @import { TestContext } from 'node:test' */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createDestinationClaimRegistry } from '@domstack/sync'
import { claimDestination, DestinationConflictError } from './destination-claim.js'

/** @param {TestContext} t */
async function fixture (t) {
  const root = await mkdtemp(join(tmpdir(), 'domstack-claim-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const directory = join(root, 'claims')
  const dest = join(root, 'dist')
  return { root, directory, dest }
}

const conflict = { code: 'DOMSTACK_DESTINATION_IN_USE' }

test('claims block identical and nested destinations in both orders, but not siblings', async t => {
  const { root, directory, dest } = await fixture(t)
  const nested = join(dest, 'docs')
  const orders = /** @type {const} */ ([[dest, nested], [nested, dest]])
  for (const [first, blocked] of orders) {
    const owner = await claimDestination(first, { directory })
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

test('claims resolve aliases before creating a missing destination', async t => {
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

test('claims survive pauses and crashes until explicitly cleared', { timeout: 10000 }, async t => {
  const { directory, dest } = await fixture(t)
  const registry = createDestinationClaimRegistry({ directory })
  const moduleUrl = new URL('./destination-claim.js', import.meta.url).href
  const script = `
    import { claimDestination } from ${JSON.stringify(moduleUrl)}
    const claim = await claimDestination(process.argv[1], { directory: process.argv[2], kind: 'watch' })
    setInterval(() => { if (!claim.destination) throw new Error('lost claim') }, 1000)
    process.send('claimed')
  `
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, dest, directory], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  const exited = once(child, 'exit')
  let claimId = ''
  try {
    await Promise.race([
      once(child, 'message'),
      exited.then(() => { throw new Error('Claim holder exited before reporting readiness') }),
    ])
    if (process.platform !== 'win32') assert.equal(child.kill('SIGSTOP'), true)
    await assert.rejects(claimDestination(dest, { directory }), error => {
      assert.ok(error instanceof DestinationConflictError)
      assert.equal(error.owner.kind, 'watch')
      assert.equal(error.owner.pid, child.pid)
      claimId = error.owner.id
      return true
    })
    await assert.rejects(registry.clear(claimId), /may still be running/)
  } finally {
    child.kill('SIGKILL')
    await exited
  }
  await assert.rejects(claimDestination(dest, { directory }), conflict)
  await registry.clear(claimId)
  const successor = await claimDestination(dest, { directory })
  await successor.release()
})
