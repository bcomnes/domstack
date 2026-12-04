/**
 * @import { BuildResult, Metafile } from 'esbuild'
 * @import { Logger as PinoLogger } from 'pino'
 * @import { DomStackOpts, SiteData } from '../builder.js'
 * @import { DisposableBuildContext } from '../build-esbuild/index.js'
 */

import { buildEsbuildWatch } from '../build-esbuild/index.js'

/**
 * Owns the active watch-mode esbuild context, generation fencing for disposed
 * contexts, and startup metafile buffering until the watch session is ready.
 */
export class WatchEsbuildManager {
  /** @type {string} */ #src
  /** @type {string} */ #dest
  /** @type {PinoLogger} */ #logger
  /** @type {DisposableBuildContext | null} */ #context = null
  #generation = 0
  #ready = false
  /** @type {{ metafile: Metafile, generation: number } | null} */ #pendingMetafile = null
  /** @type {((metafile: Metafile, generation: number) => void) | null} */ #onMetafile = null

  /**
   * @param {string} src
   * @param {string} dest
   * @param {PinoLogger} logger
   */
  constructor (src, dest, logger) {
    this.#src = src
    this.#dest = dest
    this.#logger = logger
  }

  /**
   * Check whether a queued rebuild callback still belongs to the active esbuild context.
   * @param {number} generation
   * @returns {boolean}
   */
  isCurrent (generation) {
    return generation === this.#generation
  }

  /**
   * Start (or replace) the watch-mode esbuild context for `siteData`.
   * Any previous context is disposed first, and callbacks from superseded
   * generations are ignored.
   *
   * @param {SiteData} siteData
   * @param {Readonly<DomStackOpts>} opts
   * @param {(metafile: Metafile, generation: number) => void} onMetafile
   * @returns {Promise<void>}
   */
  async start (siteData, opts, onMetafile) {
    if (this.#context) {
      const previous = this.#context
      this.#context = null
      await previous.dispose()
    }
    this.#pendingMetafile = null
    this.#onMetafile = onMetafile
    const generation = ++this.#generation
    const { context } = await buildEsbuildWatch(this.#src, this.#dest, siteData, opts, {
      logger: this.#logger,
      onEnd: result => this.#handleRebuild(result, generation),
    })
    this.#context = context
  }

  /**
   * Mark the watch session ready and synchronously flush any metafile that
   * arrived while startup was still in progress.
   */
  markReady () {
    this.#ready = true
    if (this.#pendingMetafile && this.#onMetafile) {
      const { metafile, generation } = this.#pendingMetafile
      this.#pendingMetafile = null
      if (this.isCurrent(generation)) this.#onMetafile(metafile, generation)
    }
  }

  /**
   * Invalidate the current generation, clear buffered startup state, and
   * dispose the active esbuild watch context if one exists.
   * @returns {Promise<void>}
   */
  async dispose () {
    this.#generation++
    this.#ready = false
    this.#pendingMetafile = null
    this.#onMetafile = null
    const context = this.#context
    this.#context = null
    await context?.dispose()
  }

  /**
   * @param {BuildResult} result
   * @param {number} generation
   */
  #handleRebuild (result, generation) {
    if (result.errors.length > 0 || !result.metafile || !this.isCurrent(generation)) return
    if (!this.#ready) {
      this.#pendingMetafile = { metafile: result.metafile, generation }
      return
    }
    this.#onMetafile?.(result.metafile, generation)
  }
}
