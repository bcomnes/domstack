import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import {
  diffWatchBuildOptions,
  normalizeWatchBuildOptions,
  requestWatchRebuild,
  requestWatchStop,
  startWatchControl,
  watchControlPath,
} from './control.js'

test('control checks the session ID and stops accepting requests after close', { skip: !process.getuid }, async () => {
  const id = randomUUID()
  let requests = 0
  const close = await startWatchControl(id, async () => { requests++ })
  try {
    const path = await watchControlPath(id)
    const reply = await new Promise((resolve, reject) => {
      const socket = createConnection(path)
      socket.once('error', reject)
      socket.setTimeout(2000, () => socket.destroy(new Error('test control response timed out')))
      socket.once('connect', () => socket.write(`${JSON.stringify({ command: 'rebuild', id: randomUUID() })}\n`))
      let result = ''
      socket.setEncoding('utf8').on('data', chunk => { result += chunk })
      socket.once('end', () => resolve(JSON.parse(result)))
    })
    assert.deepEqual(reply, { ok: false, error: 'Watch session or command does not match' })
    assert.equal(requests, 0)
    await requestWatchRebuild(id)
    assert.equal(requests, 1)
  } finally {
    await close()
  }
  await assert.rejects(requestWatchRebuild(id), /Could not reach watch session/)
})

test('an accepted stop outlives its caller timing out', { skip: !process.getuid, timeout: 5000 }, async () => {
  const id = randomUUID()
  const accepted = Promise.withResolvers()
  const release = Promise.withResolvers()
  let stopped = false
  const close = await startWatchControl(id, async () => {}, async () => {
    accepted.resolve(undefined)
    await release.promise
    stopped = true
  })
  try {
    const timedOut = assert.rejects(requestWatchStop(id, 50), /Watch stop timed out/)
    await accepted.promise
    await timedOut
    assert.equal(stopped, false)
    release.resolve(undefined)
    await setImmediate()
    assert.equal(stopped, true)
  } finally {
    release.resolve(undefined)
    await close()
  }
})

test('normalizeWatchBuildOptions and diffWatchBuildOptions compare output options', async () => {
  const a = await normalizeWatchBuildOptions({
    copy: ['/tmp/b', '/tmp/a', '/tmp/a'],
    ignore: ['dist', 'tmp'],
    buildDrafts: true,
    metafile: false,
    clean: false,
  })
  const b = await normalizeWatchBuildOptions({
    copy: ['/tmp/a', '/tmp/b'],
    ignore: ['tmp', 'dist'],
    buildDrafts: true,
    metafile: false,
    clean: false,
  })
  assert.deepEqual(diffWatchBuildOptions(a, b), [])

  const different = await normalizeWatchBuildOptions({
    copy: ['/tmp/a'],
    ignore: ['other'],
    buildDrafts: false,
    metafile: true,
    clean: true,
  })
  assert.deepEqual(diffWatchBuildOptions(different, a), ['copy', 'drafts', 'ignore', 'noEsbuildMeta', 'no-clean'])

  const negA = await normalizeWatchBuildOptions({ ignore: ['*', '!keep.txt'] })
  const negB = await normalizeWatchBuildOptions({ ignore: ['!keep.txt', '*'] })
  assert.deepEqual(diffWatchBuildOptions(negA, negB), ['ignore'])

  const mappedString = await normalizeWatchBuildOptions({ copy: ['/tmp/a:assets/images'] })
  const mappedObject = await normalizeWatchBuildOptions({ copy: [{ from: '/tmp/a', to: 'assets/images' }] })
  const mappedOther = await normalizeWatchBuildOptions({ copy: ['/tmp/a:other'] })
  const mappedRoot = await normalizeWatchBuildOptions({ copy: ['/tmp/a'] })
  assert.deepEqual(diffWatchBuildOptions(mappedString, mappedObject), [])
  assert.deepEqual(diffWatchBuildOptions(mappedString, mappedOther), ['copy'])
  assert.deepEqual(diffWatchBuildOptions(mappedString, mappedRoot), ['copy'])
})

test('control forwards normalized build options and rejects malformed option payloads', { skip: !process.getuid }, async () => {
  const id = randomUUID()
  /** @type {import('./control.js').WatchBuildOptions | undefined} */
  let received
  const expectedStatus = {
    hadPendingWork: true,
    lastBuildCompletedAt: 1_700_000_000_000,
    lastBuildDurationMs: 42,
  }
  const close = await startWatchControl(id, async options => {
    received = options
    return expectedStatus
  })
  try {
    const opts = await normalizeWatchBuildOptions({ copy: ['/tmp/a'], buildDrafts: true })
    const status = await requestWatchRebuild(id, opts)
    assert.deepEqual(received, opts)
    assert.deepEqual(status, expectedStatus)

    const path = await watchControlPath(id)
    const reply = await new Promise((resolve, reject) => {
      const socket = createConnection(path)
      socket.once('error', reject)
      socket.setTimeout(2000, () => socket.destroy(new Error('test control response timed out')))
      socket.once('connect', () => socket.write(`${JSON.stringify({ command: 'rebuild', id, options: { copy: 'bad' } })}\n`))
      let result = ''
      socket.setEncoding('utf8').on('data', chunk => { result += chunk })
      socket.once('end', () => resolve(JSON.parse(result)))
    })
    assert.deepEqual(reply, { ok: false, error: 'Invalid watch build options' })
  } finally {
    await close()
  }
})
