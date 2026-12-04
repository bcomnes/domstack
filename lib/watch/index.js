/// <reference path="../../types/thread-stream.d.ts" preserve="true" />

/**
 * @import { DomStackOpts, Results, SiteData } from '../builder.js'
 * @import { FSWatcher } from 'chokidar'
 * @import { PageBuildStepResult } from '../build-pages/index.js'
 * @import { BsInstance, SessionRegistration } from '@domstack/sync'
 * @import { Logger as PinoLogger } from 'pino'
 * @import { BuildResult, Metafile } from 'esbuild'
 * @import { DisposableBuildContext } from '../build-esbuild/index.js'
 * @import { WatchBuildOptions, WatchRebuildStatus } from './control.js'
 * @import { WatchDependencyState } from '../build-pages/global-data/watch-dependencies.js'
 * @import { WatchSnapshot, WatchEvent, WatchPlan } from './plan.js'
 * @import { GlobalDataBaseline, GlobalDataInputChanges } from '../build-pages/global-data/global-data-state.js'
 * @import { MarkdownPreparationState } from '../build-pages/source-preparation/markdown-cache.js'
 * @import { DependencyObservation } from './dependency-index.js'
 * @import { DestinationClaim } from '../destination-claim.js'

 * @typedef {object} WatchSession
 * @property {'starting' | 'watching' | 'stopping'} state
 * @property {AbortController} cancellation - Cancels event waits, not resource acquisition.
 * @property {Promise<unknown>} startupWork - The current resource-acquiring startup phase; never the user callback.
 * @property {Promise<void> | null} shutdown - Shared by explicit stops and startup failure cleanup.
 * @property {DestinationClaim | null} claim
 * @property {SessionRegistration | null} registration
 * @property {string | null} id
 * @property {number} startedAt
 * @property {string} cwd
 * @property {string} source
 * @property {(() => Promise<void>) | null} closeControl
 * @property {WatchEvent[]} pendingEvents
 * @property {{ metafile: Metafile, generation: number } | null} pendingEsbuildMetafile
 * @property {boolean} drainScheduled
 * @property {GlobalDataBaseline | null} globalDataBaseline
 * @property {MarkdownPreparationState | null} markdownPreparation
 *
 * @typedef {object} WatchInfo
 * @property {string | null} id - Assigned during startup.
 * @property {number} pid
 * @property {number} startedAt - Epoch milliseconds.
 * @property {'starting' | 'watching' | 'stopping'} state
 * @property {string} cwd
 * @property {string} source
 * @property {string} destination
 * @property {number | null} port
 * @property {number | null} uiPort
 * @property {string | null} url
 * @property {string | null} uiUrl
 *
 * @typedef {object} WatchOptions
 * @property {boolean} [serve=true]
 * @property {number | undefined} [port] - Preferred site port when serving.
 * @property {(results: Results) => void | Promise<void>} [onInitialBuild]
 */
import { once } from 'events'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'

import chokidar from 'chokidar'
import { realpath } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve, sep } from 'node:path'
import ignore from 'ignore'
import { watch as cpxWatch } from 'cpx2'

import { createServer, createSessionRegistry, parseOptions as parseSyncOptions } from '@domstack/sync'

import { getCopyGlob } from '../build-static/index.js'
import { getCopyDirs } from '../build-copy/index.js'
import { buildEsbuildWatch, syncSiteDataBundleAssets } from '../build-esbuild/index.js'
import { buildPages } from '../build-pages/index.js'
import { identifyPages } from '../identify-pages.js'
import { claimDestination } from '../destination-claim.js'
import { resolveCanonicalPath } from '../helpers/path.js'
import { diffWatchBuildOptions, normalizeWatchBuildOptions, startWatchControl, WatchControlError } from './control.js'
import { classifyWatchEvent, planWatchEvent, planWatchBatch, planBundleChange } from './plan.js'
import { ensureDest } from '../helpers/ensure-dest.js'
import { DomStackAggregateError } from '../helpers/domstack-aggregate-error.js'
import { PageOutputLedger } from './page-output-ledger.js'
import { WatchDependencyIndex } from './dependency-index.js'
import { buildLogger, errorLogger, logRebuildTree } from './logging.js'
import { applyMarkdownPreparationUpdate } from '../build-pages/source-preparation/markdown-cache.js'

/** Internal watch coordinator, retained across sessions by the public DomStack facade. */
export class DomStackWatcher {
  /** @type {string} */ #src = ''
  /** @type {string} */ #dest = ''
  /** @type {() => Readonly<DomStackOpts>} */ #getOptions
  /** @type {FSWatcher?} */ #watcher = null
  /** @type {ReturnType<typeof cpxWatch>[]} */ #cpxWatchers = []
  /** @type {BsInstance?} */ #syncServer = null
  /** @type {DisposableBuildContext?} */ #esbuildContext = null
  /** @type {SiteData?} */ #siteData = null
  /** @type {PinoLogger} */ #logger

  /** @type {WatchDependencyIndex} */ #dependencies
  /** @type {DependencyObservation} */ #isDependencyObserved = () => false
  /** @type {Set<string> | null} Lazy watcher membership snapshot for one analysis pass. */
  #observedDependencyPaths = null
  /** @type {PageOutputLedger} */ #outputs
  /** @type {WatchDependencyState | null} subscriptions and fingerprints from the last successful page build */
  #watchDependencies = null
  /** @type {boolean} Failed builds may leave the previous routing state incomplete. */
  #pageBuildFailed = false
  #esbuildGeneration = 0
  /** @type {number | null} */ #lastBuildCompletedAt = null
  /** @type {number | null} */ #lastBuildDurationMs = null

  // One session owns the resources above until shutdown finishes.
  // Normal path: absent → starting → watching → stopping → absent.
  // Startup failure or cancellation: starting → stopping → absent.
  /** @type {WatchSession | null} */
  #watchSession = null

  // Serialized lock so concurrent chokidar events don't pile up
  /** @type {Promise<void>} */
  #buildLock = Promise.resolve()

  /**
   * @param {string} src
   * @param {string} dest
   * @param {() => Readonly<DomStackOpts>} getOptions - Read the facade's current options, including replacements.
   * @param {PinoLogger} logger
   */
  constructor (src, dest, getOptions, logger) {
    this.#src = src
    this.#dest = dest
    this.#getOptions = getOptions
    this.#logger = logger
    this.#dependencies = new WatchDependencyIndex(logger)
    this.#outputs = new PageOutputLedger(dest)
  }

  get opts () {
    return this.#getOptions()
  }

  /** True from the start of watch() until shutdown completes, including startup. */
  get watching () {
    return this.#watchSession !== null
  }

  /** @returns {Readonly<WatchInfo> | null} */
  get watchInfo () {
    const session = this.#watchSession
    if (!session) return null
    return {
      id: session.id,
      pid: process.pid,
      startedAt: session.startedAt,
      state: session.state,
      cwd: session.cwd,
      source: session.source,
      destination: session.claim?.destination ?? resolve(session.cwd, this.#dest),
      port: this.#syncServer?.port ?? null,
      uiPort: this.#syncServer?.uiPort ?? null,
      url: this.#syncServer?.url ?? null,
      uiUrl: this.#syncServer?.uiUrl ?? null,
    }
  }

  /**
   * Build and watch a domstack build
   *
   * Stopping during startup still returns the initial build report, but does not
   * activate watch events. Await stopWatching() for completed resource cleanup.
   *
   * @param {WatchOptions} [params]
   * @return {Promise<Results>}
   */
  async watch ({
    serve = true,
    port,
    onInitialBuild,
  } = {}) {
    if (this.watching) throw new Error('Already watching.')
    /** @type {WatchSession} */
    const session = {
      state: 'starting',
      cancellation: new AbortController(),
      startupWork: Promise.resolve(),
      shutdown: null,
      claim: null,
      registration: null,
      id: null,
      startedAt: Date.now(),
      cwd: process.cwd(),
      source: resolve(this.#src),
      closeControl: null,
      pendingEvents: [],
      pendingEsbuildMetafile: null,
      drainScheduled: false,
      globalDataBaseline: null,
      markdownPreparation: null,
    }
    this.#watchSession = session
    this.#dependencies.clearAnalysis()
    try {
      return await this.#startWatch(session, serve, port, onInitialBuild)
    } catch (error) {
      try {
        await this.#stopWatchSession(session)
      } catch (cleanupError) {
        // The callback may already be propagating this same shutdown failure.
        if (error === cleanupError) throw error
        throw new AggregateError([error, cleanupError], 'Watch startup and cleanup failed')
      }
      throw error
    }
  }

  /**
   * Resource acquisition must finish before shutdown can release its results.
   * Readiness waits, on the other hand, must be cancelled when watchers close.
   * The user callback is outside the acquisition phases so it can await a stop.
   *
   * @param {WatchSession} session
   * @param {boolean} serve
   * @param {number | undefined} port
   * @param {WatchOptions['onInitialBuild']} onInitialBuild
   */
  async #startWatch (session, serve, port, onInitialBuild) {
    const { signal } = session.cancellation
    const preparation = this.#prepareWatch(session)
    session.startupWork = preparation
    const report = await preparation
    if (signal.aborted) return report

    await onInitialBuild?.(report)
    if (signal.aborted) return report

    if (serve) {
      session.startupWork = this.#startWatchServer(port)
      await session.startupWork
      if (signal.aborted) return report
    }

    session.state = 'watching'
    if (session.pendingEsbuildMetafile) {
      const pending = session.pendingEsbuildMetafile
      session.pendingEsbuildMetafile = null
      this.#enqueueEsbuildAssetSync(session, pending.metafile, pending.generation)
    }
    session.startupWork = this.#publishWatchState(session)
    await session.startupWork
    if (!signal.aborted) {
      const { url, uiUrl } = this.watchInfo ?? {}
      const addresses = [url, uiUrl].filter(Boolean).join(', ')
      this.#logger.info(`Watch session ${session.id} ready${addresses ? ` (${addresses})` : ' (no server)'}`)
      this.#scheduleWatchBatch(session)
    }

    return report
  }

  /** @param {WatchSession} session */
  async #prepareWatch (session) {
    const { signal } = session.cancellation
    session.claim = await claimDestination(this.#dest)
    session.source = await resolveCanonicalPath(session.source)
    await this.#registerWatchSession(session)
    if (session.id && process.getuid) {
      try {
        session.closeControl = await startWatchControl(
          session.id,
          options => this.#enqueueRebuild(session, options),
          () => this.#stopWatchSession(session)
        )
      } catch (error) {
        this.#logger.warn({ err: error }, 'Watch rebuild control unavailable')
      }
    }
    // Establish observation before discovery. Initial scan adds are not edits;
    // subsequent events stay buffered until startup and the user callback finish.
    await this.#createSourceWatcher(session)
    // ── Initial build (inline, not via builder()) ────────────────────────
    const initialBuildStartedAt = Date.now()
    const siteData = await identifyPages(this.#src, this.opts)

    if (siteData.errors.length > 0) {
      throw new DomStackAggregateError(siteData.errors, 'Page walk finished but there were errors.', siteData)
    }

    await ensureDest(this.#dest, siteData)

    // Start esbuild in watch mode (stable filenames, no hash)
    let esbuildContext
    const esbuildGeneration = ++this.#esbuildGeneration
    try {
      const { context } = await buildEsbuildWatch(this.#src, this.#dest, siteData, this.opts, {
        logger: this.#logger,
        onEnd: result => this.#handleEsbuildRebuild(session, result, esbuildGeneration),
      })
      esbuildContext = context
    } catch (err) {
      throw new Error('Error starting esbuild watch context', { cause: err })
    }
    this.#esbuildContext = esbuildContext
    this.#siteData = siteData

    // Build pages (initial full build)
    let report
    try {
      const pageBuildResults = await buildPages(this.#src, this.#dest, siteData, {
        ...this.opts,
        trackWatchDependencies: true,
      })
      await this.#acceptPageBuild(siteData, pageBuildResults, { filtered: false })
      report = {
        warnings: [...siteData.warnings, ...pageBuildResults.warnings],
        siteData,
        pageBuildResults,
      }
      buildLogger(report, this.#logger)
      const completedAt = Date.now()
      this.#lastBuildCompletedAt = completedAt
      this.#lastBuildDurationMs = completedAt - initialBuildStartedAt
      this.#logger.debug('Initial JS, CSS and Page Build Complete')
    } catch (err) {
      if (!(err instanceof DomStackAggregateError)) throw new Error('Non-aggregate error thrown', { cause: err })
      this.#pageBuildFailed = true
      report = err.results
      errorLogger(err, this.#logger)
      // Failed initial builds still need discovery-based routing for recovery.
      await this.#dependencies.rebuild(siteData)
    }

    // Copy readiness is cancellable: cpx2 invalidates pending scans on close.
    const copyDirs = getCopyDirs(this.opts.copy ?? [])
    const copyStartup = await Promise.allSettled([
      this.#startCopyWatcher(getCopyGlob(this.#src), signal, this.opts.ignore ?? []),
      ...copyDirs.map(copyDir => this.#startCopyWatcher(copyDir, signal)),
    ])
    const copyErrors = copyStartup.filter(result => result.status === 'rejected').map(result => result.reason)
    if (copyErrors.length) throw new AggregateError(copyErrors, 'Copy watch startup failed')

    return report
  }

  /** @param {WatchSession} session */
  #createSourceWatcher (session) {
    const { signal } = session.cancellation
    const ig = ignore().add(this.opts.ignore ?? [])

    const anymatch = (/** @type {string} */name) => ig.ignores(relname(this.#src, name))
    const sourceRoot = resolve(this.#src)
    let reliable = true
    const watcher = chokidar.watch(this.#src, {
      // Observe non-page extensions too (for example statically imported JSON).
      // Route only processed files and known dependencies after maps are ready.
      ignored: filePath => anymatch(filePath),
      persistent: true,
      ignoreInitial: true,
      // Increase the atomic write window so editors that do slow atomic saves
      // (write to a temp file then rename) emit a `change` event rather than
      // `unlink` + `add`, which would otherwise trigger unnecessary full rebuilds.
      atomic: 300,
    })

    this.#watcher = watcher
    const observing = () => reliable && this.#watchSession === session && session.state !== 'stopping' && !watcher.closed
    this.#isDependencyObserved = async filepath => {
      if (!observing()) return false
      const name = relative(sourceRoot, filepath)
      if (!name || name === '..' || name.startsWith(`..${sep}`) || isAbsolute(name) || anymatch(filepath)) return false
      try {
        // Matching the final path is insufficient: traversal can exclude a parent,
        // and Chokidar also ignores atomic-save paths. Require actual membership.
        // Snapshot lazily once per analysis pass, not once per dependency. Events
        // invalidate it and the index epoch prevents in-flight cache publication.
        if (!this.#observedDependencyPaths) {
          const paths = new Set()
          for (const [directory, names] of Object.entries(watcher.getWatched())) {
            for (const name of names) paths.add(resolve(directory, name))
          }
          this.#observedDependencyPaths = paths
        }
        if (!this.#observedDependencyPaths.has(filepath)) return false
        // Missing inputs and symlink aliases cannot establish complete coverage.
        // Observation may also be lost while realpath is pending.
        return await realpath(filepath) === filepath && observing()
      } catch {
        return false
      }
    }
    const record = (/** @type {string} */ path, /** @type {WatchEvent['type']} */ type) => {
      if (session.state === 'stopping' || this.#watchSession !== session) return
      const event = classifyWatchEvent(type, path)
      this.#dependencies.recordEvent(event)
      this.#observedDependencyPaths = null
      session.pendingEvents.push(event)
      this.#scheduleWatchBatch(session)
    }
    watcher.on('add', path => record(path, 'added'))
    watcher.on('change', path => record(path, 'change'))
    watcher.on('unlink', path => record(path, 'removed'))
    watcher.on('error', err => {
      if (session.state === 'stopping' || this.#watchSession !== session) return
      // Lost observation cannot be repaired merely by one successful analysis pass.
      reliable = false
      this.#observedDependencyPaths = null
      this.#dependencies.clearAnalysis()
      errorLogger(err, this.#logger)
    })
    // Attach the listener before returning; the watcher can become ready before
    // the caller resumes. Cancellation settles this wait even without a ready event.
    return once(watcher, 'ready', { signal }).catch(error => {
      if (!signal.aborted || error.name !== 'AbortError') throw error
    })
  }

  /**
   * @param {string} source
   * @param {AbortSignal} signal
   * @param {string[]} [ignores]
   */
  async #startCopyWatcher (source, signal, ignores = []) {
    const watcher = cpxWatch(source, this.#dest, { ignore: ignores })
    this.#cpxWatchers.push(watcher)
    let ready = false
    let initialCopies = 0
    watcher.on('copy', (/** @type{{ srcPath: string, dstPath: string }} */e) => {
      if (!ready) initialCopies++
      this.#logger.debug(`Copy ${e.srcPath} to ${e.dstPath}`)
      if (ready) this.#logger.info(`Static asset updated: ${e.srcPath}`)
    })
    watcher.on('remove', (/** @type{{ path: string }} */e) => {
      this.#logger.info(`Remove ${e.path}`)
    })
    watcher.on('watch-error', (/** @type{Error} */err) => {
      this.#logger.error(`Copy error: ${err.message}`)
    })

    // cpx2 reports startup failure as "watch-error", not EventEmitter's "error".
    // A closed session may never emit readiness, so cancellation must also settle
    // this wait. Shutdown separately drains file operations already started by cpx2.
    const { promise, resolve, reject } = Promise.withResolvers()
    const onAbort = () => resolve(undefined)
    watcher.once('watch-ready', resolve)
    watcher.once('watch-error', reject)
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      if (signal.aborted) return
      await promise
      ready = true
      if (!signal.aborted) this.#logger.info(`Static asset watcher ready (${initialCopies} initial copy operations)`)
    } finally {
      watcher.off('watch-ready', resolve)
      watcher.off('watch-error', reject)
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** @param {number | undefined} port */
  async #startWatchServer (port) {
    this.#syncServer = await createServer({
      port: port ?? parseSyncOptions().port,
      server: this.#dest,
      files: basename(this.#dest),
      ignore: ['**/domstack-esbuild-meta.json'],
      logger: this.#logger.child({ component: 'sync', logPrefix: '[domstack-sync]' }),
    })
  }

  /** @param {unknown} error */
  #warnSessionRegistry (error) {
    this.#logger.warn({ err: error }, 'Watch session discovery unavailable')
  }

  /** @param {WatchSession} session */
  async #registerWatchSession (session) {
    const info = this.watchInfo
    if (!info) return
    try {
      const registry = createSessionRegistry({ onRefreshError: error => this.#warnSessionRegistry(error) })
      session.registration = await registry.register({
        kind: 'domstack-watch',
        state: info.state,
        cwd: info.cwd,
        source: info.source,
        destination: info.destination,
      })
      session.id = session.registration.id
    } catch (error) {
      session.id = randomUUID()
      this.#warnSessionRegistry(error)
    }
  }

  /** @param {WatchSession} session */
  async #publishWatchState (session) {
    await session.registration?.update({
      state: session.state,
      port: this.#syncServer?.port ?? null,
      uiPort: this.#syncServer?.uiPort ?? null,
    }).catch(error => this.#warnSessionRegistry(error))
  }

  /**
   * Full rebuild: re-identify pages, restart esbuild, rebuild all pages, rebuild maps.
   * Used for structural changes (add/unlink), global.vars.*, esbuild.settings.*.
   */
  async #fullRebuild (/** @type {GlobalDataInputChanges} */ inputChanges) {
    this.#logger.info('Triggering full rebuild...')
    // Dispose the old esbuild context
    if (this.#esbuildContext) {
      await this.#esbuildContext.dispose()
      this.#esbuildContext = null
    }

    const siteData = await identifyPages(this.#src, this.opts)

    if (siteData.errors.length > 0) {
      throw new DomStackAggregateError(siteData.errors, 'Page discovery failed.', siteData)
    }

    await ensureDest(this.#dest, siteData)

    const esbuildGeneration = ++this.#esbuildGeneration
    const { context } = await buildEsbuildWatch(this.#src, this.#dest, siteData, this.opts, {
      logger: this.#logger,
      onEnd: result => {
        if (this.#watchSession) this.#handleEsbuildRebuild(this.#watchSession, result, esbuildGeneration)
      },
    })
    this.#esbuildContext = context
    this.#siteData = siteData

    await this.#runPageBuild(siteData, null, null, null, inputChanges)
  }

  /** @returns {WatchSnapshot | undefined} */
  #watchSnapshot () {
    if (!this.#siteData) return
    return {
      siteData: this.#siteData,
      ...this.#dependencies.snapshot(),
      pageBuildFailed: this.#pageBuildFailed,
    }
  }

  /**
   * Plan and execute a batch of filesystem events, returning `true` only when
   * actual build work ran.
   * @param {WatchEvent[]} events
   * @returns {Promise<boolean>}
   */
  async #handleWatchBatch (events) {
    const snapshot = this.#watchSnapshot()
    if (!snapshot) return false
    events = this.#dependencies.filterEvents(events, { pageBuildFailed: this.#pageBuildFailed })
    const event = events[0]
    if (!event) return false
    const { plan, inputChanges } = planWatchBatch(snapshot, events)
    // Bundle replanning can skip page work, so it must not bypass a required reset.
    const singlePlan = inputChanges.resetReason === undefined &&
      events.length === 1 && event.type !== 'change' && event.convention?.bundleScope
      ? planWatchEvent(snapshot, event)
      : null
    return this.#executeWatchPlan(
      snapshot.pageBuildFailed
        ? { kind: 'full', message: 'Rediscovering and retrying all pages after the previous build failure...' }
        : singlePlan?.kind === 'restart' ? singlePlan : plan,
      event, inputChanges
    )
  }

  /**
   * Keep resource ownership and successful-build state updates in the executor.
   * @param {WatchPlan} plan
   * @param {WatchEvent} event
   * @param {GlobalDataInputChanges} inputChanges
   * @returns {Promise<boolean>}
   */
  async #executeWatchPlan (plan, event, inputChanges) {
    if (plan.message) this.#logger.info(plan.message)
    if (plan.kind === 'skip') return false
    if (plan.kind === 'full') {
      await this.#fullRebuild(inputChanges)
      return true
    }
    if (plan.kind === 'restart') {
      await this.#restartEsbuildForEvent(event, inputChanges)
      return true
    }
    if (!this.#siteData) return false
    if (this.#logger.isLevelEnabled?.('info') !== false && (plan.pages || plan.templates)) {
      logRebuildTree(event.name, this.#logger, new Set(plan.pages), new Set(plan.templates))
    }
    await this.#runPageBuild(this.#siteData, plan.pageFilterPaths, plan.templateFilterPaths, plan.pagesFileFilterPaths, inputChanges)
    return true
  }

  /** @param {WatchEvent} event @param {GlobalDataInputChanges} inputChanges */
  async #restartEsbuildForEvent (event, inputChanges) {
    const siteData = await identifyPages(this.#src, this.opts)
    if (siteData.errors.length > 0) {
      throw new DomStackAggregateError(siteData.errors, 'Page discovery failed.', siteData)
    }
    await ensureDest(this.#dest, siteData)
    if (this.#esbuildContext) {
      await this.#esbuildContext.dispose()
      this.#esbuildContext = null
    }
    const esbuildGeneration = ++this.#esbuildGeneration
    const { context } = await buildEsbuildWatch(this.#src, this.#dest, siteData, this.opts, {
      logger: this.#logger,
      onEnd: result => {
        if (this.#watchSession) this.#handleEsbuildRebuild(this.#watchSession, result, esbuildGeneration)
      },
    })
    this.#esbuildContext = context
    this.#siteData = siteData
    const snapshot = this.#watchSnapshot()
    if (!snapshot) return
    const plan = planBundleChange(snapshot, event, this.#src)
    // Successful page builds refresh their own maps. Service workers have no
    // HTML consumers, but their entry map still changes.
    if (plan.kind === 'skip') await this.#dependencies.rebuild(siteData)
    await this.#executeWatchPlan(plan, event, inputChanges)
  }

  /**
   * Handle an incremental esbuild watch rebuild, buffering metafiles that
   * finish during startup and discarding callbacks from superseded contexts.
   * @param {WatchSession} session
   * @param {BuildResult} result
   * @param {number} generation
   */
  #handleEsbuildRebuild (session, result, generation) {
    if (result.errors.length > 0 || !result.metafile || generation !== this.#esbuildGeneration || session.state === 'stopping') return
    if (session.state === 'starting') {
      session.pendingEsbuildMetafile = { metafile: result.metafile, generation }
      return
    }
    this.#enqueueEsbuildAssetSync(session, result.metafile, generation)
  }

  /**
   * Re-sync emitted non-entry bundle assets on the serialized build queue and
   * rebuild only affected pages (with matching `GlobalDataInputChanges` upserts)
   * when any bundle's emitted asset list changed.
   * @param {WatchSession} session
   * @param {Metafile} metafile
   * @param {number} generation
   */
  #enqueueEsbuildAssetSync (session, metafile, generation) {
    const job = this.#buildLock.then(async () => {
      if (session.state !== 'watching' || generation !== this.#esbuildGeneration || !this.#siteData) return
      const { globalChanged, changedLayouts, changedPagePaths } = syncSiteDataBundleAssets(metafile, this.#src, this.#dest, this.#siteData)
      if (!globalChanged && changedLayouts.length === 0 && changedPagePaths.length === 0) return

      const startedAt = Date.now()
      const resetReason = this.#pageBuildFailed ? 'page-build-failed' : undefined
      if (globalChanged) {
        /** @type {GlobalDataInputChanges} */
        const inputChanges = {
          ...(resetReason ? { resetReason } : {}),
          upsertedPaths: this.#siteData.pages.map(page => page.pageFile.filepath),
          events: [],
        }
        await this.#runPageBuild(this.#siteData, null, null, null, inputChanges)
      } else {
        const snapshot = this.#watchSnapshot()
        if (!snapshot) return
        const pagePaths = new Set(changedPagePaths)
        const pagesFilePaths = new Set()
        if (changedLayouts.length > 0) {
          const changedLayoutSet = new Set(changedLayouts)
          for (const layoutName of changedLayoutSet) {
            for (const page of snapshot.layoutPageMap.get(layoutName) ?? []) pagePaths.add(page.pageFile.filepath)
          }
          for (const [factoryPath, layouts] of snapshot.pagesFileLayoutMap) {
            for (const layoutName of layouts) {
              if (changedLayoutSet.has(layoutName)) {
                pagesFilePaths.add(factoryPath)
                break
              }
            }
          }
        }
        if (pagePaths.size === 0 && pagesFilePaths.size === 0) return
        /** @type {GlobalDataInputChanges} */
        const inputChanges = {
          ...(resetReason ? { resetReason } : {}),
          upsertedPaths: [...pagePaths],
          events: [],
        }
        await this.#runPageBuild(this.#siteData, [...pagePaths], [], [...pagesFilePaths], inputChanges)
      }
      if (!this.#pageBuildFailed) {
        const completedAt = Date.now()
        this.#lastBuildCompletedAt = completedAt
        this.#lastBuildDurationMs = completedAt - startedAt
      }
    })
    this.#buildLock = job.catch(error => {
      this.#pageBuildFailed = true
      errorLogger(error, this.#logger)
    })
  }

  /**
   * Run a full or filtered page build with the existing esbuild context.
   *
   * @param {SiteData} siteData
   * @param {string[] | null} [pageFilterPaths]
   * @param {string[] | null} [templateFilterPaths]
   * @param {string[] | null} [pagesFileFilterPaths]
   * @param {GlobalDataInputChanges} [inputChanges]
   */
  async #runPageBuild (siteData, pageFilterPaths = null, templateFilterPaths = null, pagesFileFilterPaths = null, inputChanges) {
    // Retry the complete page phase after a failure: neither subscriptions nor
    // layout routing from a failed build can safely drive an incremental retry.
    if (this.#pageBuildFailed) pageFilterPaths = templateFilterPaths = pagesFileFilterPaths = null
    const pageBuildResults = await buildPages(this.#src, this.#dest, siteData, {
      ...this.opts,
      ...(pageFilterPaths ? { pageFilterPaths } : {}),
      ...(templateFilterPaths ? { templateFilterPaths } : {}),
      ...(pagesFileFilterPaths ? { pagesFileFilterPaths } : {}),
      previousGlobalDataBaseline: this.#watchSession?.globalDataBaseline,
      previousMarkdownPreparation: this.#watchSession?.markdownPreparation,
      globalDataInputChanges: inputChanges,
      previousWatchDependencies: this.#watchDependencies,
      previousPageOutputCache: this.#outputs.cache,
      trackWatchDependencies: true,
    })
    const isFiltered = pageFilterPaths !== null || templateFilterPaths !== null || pagesFileFilterPaths !== null
    await this.#acceptPageBuild(siteData, pageBuildResults, { filtered: isFiltered })
    buildLogger(
      isFiltered ? pageBuildResults : { warnings: pageBuildResults.warnings, siteData, pageBuildResults },
      this.#logger,
      isFiltered ? this.#dest : undefined
    )
    return pageBuildResults
  }

  /**
   * Account for filesystem effects before accepting a new successful baseline.
   * Used by both initial builds and rebuilds; callers own their error policy.
   * @param {SiteData} siteData
   * @param {PageBuildStepResult} pageBuildResults
   * @param {{ filtered: boolean }} options
   */
  async #acceptPageBuild (siteData, pageBuildResults, { filtered }) {
    const preparationUpdate = pageBuildResults.report.markdownPreparationUpdate
    delete pageBuildResults.report.markdownPreparationUpdate
    this.#outputs.recordWrites(pageBuildResults)
    delete pageBuildResults.report.pageOutputCache
    if (pageBuildResults.errors.length > 0) {
      throw new DomStackAggregateError(pageBuildResults.errors, 'Page build finished but there were errors.', {
        siteData,
        pageBuildResults,
      })
    }

    // A cleanup failure leaves writes recorded, but cannot advance data state.
    await this.#outputs.reconcileSuccessfulBuild(pageBuildResults, { filtered })
    this.#dependencies.recordLayouts(pageBuildResults.report, { filtered })
    try {
      await this.#dependencies.rebuild(siteData, {
        reuseAnalysis: filtered && !this.#pageBuildFailed && this.#watchSession?.state === 'watching',
        isObserved: this.#isDependencyObserved,
      })
    } finally {
      this.#observedDependencyPaths = null
    }
    this.#watchDependencies = pageBuildResults.report.watchDependencies ?? this.#watchDependencies
    if (this.#watchSession) {
      this.#watchSession.globalDataBaseline = pageBuildResults.report.globalDataBaseline ?? null
      // Failed dependency analysis is recoverable, but cannot accept preparation
      // whose next invalidation would depend on incomplete routing information.
      if (!this.#dependencies.snapshot().dependencyAnalysisFailed) {
        this.#watchSession.markdownPreparation = preparationUpdate
          ? applyMarkdownPreparationUpdate(this.#watchSession.markdownPreparation, preparationUpdate)
          : null
      }
    }
    delete pageBuildResults.report.globalDataBaseline
    delete pageBuildResults.report.watchDependencies
    delete pageBuildResults.report.rebuiltPagesFilePaths
    this.#pageBuildFailed = false
  }

  /** @param {WatchSession} session */
  #scheduleWatchBatch (session) {
    if (session.state !== 'watching' || session.drainScheduled || !session.pendingEvents.length) return
    session.drainScheduled = true
    this.#buildLock = this.#buildLock.then(async () => {
      try {
        // Yield between batches so continuous filesystem events cannot starve requests.
        await setImmediate()
        if (session.state !== 'watching') return
        await this.#drainPendingWatchEvents(session)
      } catch {
        // The failure is already logged. Keep the queue usable for later edits.
      } finally {
        session.drainScheduled = false
        this.#scheduleWatchBatch(session)
      }
    })
  }

  /**
   * Drain buffered filesystem events for the active session, returning `true`
   * if a rebuild batch ran.
   * @param {WatchSession} session
   * @returns {Promise<boolean>}
   */
  async #drainPendingWatchEvents (session) {
    const events = session.pendingEvents
    if (!events.length) return false
    session.pendingEvents = []
    const startedAt = Date.now()
    try {
      const built = await this.#handleWatchBatch(events)
      if (built && !this.#pageBuildFailed) {
        const completedAt = Date.now()
        this.#lastBuildCompletedAt = completedAt
        this.#lastBuildDurationMs = completedAt - startedAt
      }
      return built
    } catch (error) {
      this.#pageBuildFailed = true
      errorLogger(error, this.#logger)
      throw error
    }
  }

  /**
   * Validate delegated build options, drain any pending watch work, and return
   * a status summary for the CLI hand-off output.
   * @param {WatchSession} session
   * @param {WatchBuildOptions} [requestedOptions]
   * @returns {Promise<WatchRebuildStatus>}
   */
  async #enqueueRebuild (session, requestedOptions) {
    if (session.state === 'starting') throw new WatchControlError('Watch session is still starting; retry when ready')
    if (session.state !== 'watching') throw new WatchControlError('Watch session is stopping')
    if (requestedOptions) {
      const activeOptions = await normalizeWatchBuildOptions(this.opts)
      const mismatched = diffWatchBuildOptions(requestedOptions, activeOptions)
      if (mismatched.length > 0) {
        throw new WatchControlError(`Cannot delegate with ${mismatched.map(flag => `--${flag}`).join(', ')} (differs from active watch session); use --replace-watch to stop the watcher and apply different build options`)
      }
    }
    let hadPendingWork = false
    const priorCompletedAt = this.#lastBuildCompletedAt
    const job = this.#buildLock.then(async () => {
      if (session.state !== 'watching') throw new WatchControlError('Watch session is stopping')
      // Events can pile up while the previous batch is running, before it
      // schedules its successor. Take that batch here rather than waiting
      // for another turn or chasing edits arriving during this build.
      const drained = await this.#drainPendingWatchEvents(session)
      if (this.#pageBuildFailed) {
        throw new WatchControlError('The last watch build failed; see the watch session logs')
      }
      hadPendingWork = drained || this.#lastBuildCompletedAt !== priorCompletedAt
    })
    this.#buildLock = job.catch(() => {})
    await job
    return {
      hadPendingWork,
      lastBuildCompletedAt: this.#lastBuildCompletedAt,
      lastBuildDurationMs: this.#lastBuildDurationMs,
    }
  }

  /**
   * Cancel startup/event waits, drain owned work, and release the session.
   * The user callback is not drained: it may itself be awaiting this stop.
   * Concurrent stops share cleanup; a new watch may start once cleanup settles.
   */
  async stopWatching () {
    if (!this.#watchSession) throw new Error('Not watching')
    return this.#stopWatchSession(this.#watchSession)
  }

  /** @param {WatchSession} session */
  #stopWatchSession (session) {
    // Retain this promise on the session even after cleanup. An old callback may
    // finish or throw after a new session starts; it must not clean up that session.
    if (session.shutdown) return session.shutdown
    session.state = 'stopping'
    this.#dependencies.clearAnalysis()
    session.cancellation.abort()
    session.shutdown = this.#disposeWatchResources(session)
    return session.shutdown
  }

  /** @param {WatchSession} session */
  async #disposeWatchResources (session) {
    // 1. Drain resource acquisition. No new startup phase may begin after a stop.
    //    watch() reports startup errors; shutdown still releases partial resources.
    await session.startupWork.catch(() => {})
    await this.#publishWatchState(session)

    // 2. Stop filesystem producers. The session state already rejects new and
    //    queued rebuilds, including callbacks retained by a previous watch session.
    const [sourceClose, ...copyDrains] = await Promise.allSettled([
      Promise.resolve().then(() => this.#watcher?.close()),
      ...this.#cpxWatchers.map(w => Promise.resolve().then(() => {
        const drained = w.close({ drain: true })
        if (!drained) throw new Error('The installed cpx2 does not support draining watcher writes')
        return drained
      })),
    ])

    // 3. Drain the active rebuild before releasing the esbuild context it may replace.
    const [buildDrain] = await Promise.allSettled([this.#buildLock])

    // 4. Release the final contexts and server, even if another cleanup step failed.
    const [esbuildDrain, serverClose] = await Promise.allSettled([
      Promise.resolve().then(() => this.#esbuildContext?.dispose()),
      Promise.resolve().then(() => this.#syncServer?.exit()),
    ])
    // Stop accepting connections without waiting for the stop request to get its reply.
    session.closeControl?.().catch(error => this.#logger.warn({ err: error }, 'Could not close watch control'))
    const results = [sourceClose, ...copyDrains, buildDrain, esbuildDrain, serverClose]
    const errors = results.flatMap(result => result.status === 'rejected' ? [result.reason] : [])
    if ([...copyDrains, esbuildDrain].some(result => result.status === 'rejected')) {
      // Keep the session and claim when a writer could not be shut down safely.
      await session.registration?.dispose().catch(error => this.#warnSessionRegistry(error))
      throw new AggregateError(errors, 'Watch cleanup failed; destination remains claimed until process exit')
    }
    try {
      await session.claim?.release()
    } catch (error) {
      errors.push(error)
    }
    await session.registration?.dispose().catch(error => this.#warnSessionRegistry(error))
    session.pendingEvents = []
    session.globalDataBaseline = null
    session.markdownPreparation = null
    this.#dependencies.clearAnalysis()
    this.#isDependencyObserved = () => false
    this.#observedDependencyPaths = null
    this.#watchDependencies = null
    this.#pageBuildFailed = false
    this.#watcher = null
    this.#cpxWatchers = []
    this.#esbuildContext = null
    this.#esbuildGeneration++
    this.#syncServer = null
    this.#siteData = null
    this.#buildLock = Promise.resolve()
    this.#watchSession = null
    if (errors.length > 0) throw new AggregateError(errors, 'Watch cleanup failed')
  }

  /**
   * Returns a promise that resolves when all queued rebuilds have finished.
   * @returns {Promise<void>}
   */
  async settled () {
    let pending
    do {
      pending = this.#buildLock
      await pending
    } while (pending !== this.#buildLock)
  }
}

/**
 * relanem is the bsaename if (root === name), otherwise relative(root, name)
 * @param  {string} root The root path string
 * @param  {string} name The name string
 * @return {string}      the relname
 */
function relname (root, name) {
  return root === name ? basename(name) : relative(root, name)
}
