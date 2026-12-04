import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import pMap from 'p-map'
import { divideConcurrency } from './build.js'

describe('divideConcurrency', () => {
  it('clamps both halves to at least 1 on single-vCPU machines', async () => {
    const [pagesConcurrency, templatesConcurrency] = divideConcurrency(1)
    assert.deepEqual([pagesConcurrency, templatesConcurrency], [1, 1])

    const results = await pMap(['a', 'b'], async item => item, { concurrency: templatesConcurrency })
    assert.deepEqual(results, ['a', 'b'])
  })

  it('clamps non-positive values to [1, 1]', () => {
    assert.deepEqual(divideConcurrency(0), [1, 1])
    assert.deepEqual(divideConcurrency(-2), [1, 1])
  })

  it('splits even and odd concurrency values across both halves', () => {
    assert.deepEqual(divideConcurrency(2), [1, 1])
    assert.deepEqual(divideConcurrency(3), [2, 1])
    assert.deepEqual(divideConcurrency(4), [2, 2])
    assert.deepEqual(divideConcurrency(5), [3, 2])
    assert.deepEqual(divideConcurrency(24), [12, 12])
  })
})
