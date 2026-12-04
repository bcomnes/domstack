import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { reconcileDomstackManifest } from './reconcile.js'

describe('reconcileDomstackManifest KIND_PRIORITY', () => {
  it('prefers page-output over static, copy, sourcemap, and metadata records', async () => {
    const dest = await mkdtemp(join(tmpdir(), 'domstack-manifest-reconcile-'))
    try {
      const filepath = join(dest, 'feed.xml')
      await writeFile(filepath, '<feed />')

      for (const lowerKind of /** @type {const} */ (['static', 'copy', 'sourcemap', 'metadata'])) {
        const { manifest } = await reconcileDomstackManifest({
          dest,
          records: [
            {
              outputRelname: 'feed.xml',
              filepath,
              kind: 'page-output',
              sourceRelname: 'index.md',
            },
            {
              outputRelname: 'feed.xml',
              filepath,
              kind: lowerKind,
              sourceRelname: 'other.xml',
            },
          ],
        })

        assert.equal(manifest.entries.length, 1)
        assert.equal(manifest.entries[0]?.kind, 'page-output', `expected page-output to beat ${lowerKind}`)
      }
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })

  it('prefers page over page-output when both target the same output path', async () => {
    const dest = await mkdtemp(join(tmpdir(), 'domstack-manifest-reconcile-'))
    try {
      const filepath = join(dest, 'index.html')
      await writeFile(filepath, '<!doctype html><title>Home</title>')

      const { manifest } = await reconcileDomstackManifest({
        dest,
        records: [
          {
            outputRelname: 'index.html',
            filepath,
            kind: 'page',
            sourceRelname: 'index.md',
            page: { path: '', url: '/' },
          },
          {
            outputRelname: 'index.html',
            filepath,
            kind: 'page-output',
            sourceRelname: 'index.md',
          },
        ],
      })

      assert.equal(manifest.entries.length, 1)
      assert.equal(manifest.entries[0]?.kind, 'page')
    } finally {
      await rm(dest, { recursive: true, force: true })
    }
  })
})
