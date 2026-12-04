import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { importFile } from './import-file.js'

describe('importFile', () => {
  it('imports modules from paths containing # and ? characters', async () => {
    const root = await mkdtemp(join(tmpdir(), 'domstack-import-file-'))
    const dir = join(root, 'dir#hash?query')
    await mkdir(dir, { recursive: true })
    const modPath = join(dir, 'mod#1?v=2.js')
    await writeFile(modPath, 'export const value = 42\nexport default "ok"\n')

    try {
      const mod = await importFile(modPath)
      assert.equal(mod.value, 42)
      assert.equal(mod.default, 'ok')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
