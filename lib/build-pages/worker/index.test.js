import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DomStack } from '../../../index.js'

describe('buildPages worker exit handling', () => {
  it('rejects instead of hanging when a page calls process.exit(0) in the worker', async () => {
    const root = await mkdtemp(join(tmpdir(), 'domstack-worker-exit-zero-'))
    const src = join(root, 'src')
    const dest = join(root, 'dest')
    await mkdir(src, { recursive: true })
    await writeFile(join(src, 'page.js'), 'export default function () { process.exit(0) }\n')

    try {
      const domstack = new DomStack(src, dest)
      await assert.rejects(
        () => domstack.build(),
        /exited with code 0 without posting a build result/i
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
