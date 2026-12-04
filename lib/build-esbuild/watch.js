/**
 * @import { Logger as PinoLogger } from 'pino'
 * @import { DomStackOpts, SiteData } from '../builder.js'
 * @import { OutputMap } from './metafile.js'
 * @import { EsbuildBuildOptions } from './options.js'
 */

import esbuild from 'esbuild'
import { createDomStackLogger } from '../logger.js'
import { serializeEsbuildError, serializeEsbuildMessage } from './errors.js'
import { applyBuildOutputMap, writeMetafile } from './metafile.js'
import { createBrowserBuildOpts, createServiceWorkerBuildOpts } from './options.js'

/**
 * @typedef {{ dispose: () => Promise<void> }} DisposableBuildContext
 */

/**
 * Create esbuild watch contexts with stable unhashed entry filenames.
 * The browser context keeps production-like code splitting.
 * The service-worker context is separate and self-contained so watch-mode cleanup can run reliably.
 *
 * @param {string} src
 * @param {string} dest
 * @param {SiteData} siteData
 * @param {DomStackOpts} opts
 * @param {{ onEnd?: (result: esbuild.BuildResult) => void, logger?: PinoLogger }} [watchOpts]
 * @returns {Promise<{ context: DisposableBuildContext, outputMap: OutputMap, buildResults: esbuild.BuildResult, buildOpts: EsbuildBuildOptions }>}
 */
export async function buildEsbuildWatch (src, dest, siteData, opts, watchOpts = {}) {
  const logger = watchOpts.logger ?? opts.logger ?? createDomStackLogger()
  const extendedBuildOpts = await createBrowserBuildOpts(src, dest, siteData, opts, { watch: true })
  const browserWatch = await createWatchBuild({
    buildOpts: extendedBuildOpts,
    dest,
    label: 'JS/CSS',
    logger,
    onEnd: watchOpts.onEnd,
    shouldWriteMetafile: opts?.metafile !== false,
  })

  const initialResult = browserWatch.initialResult

  /** @type {esbuild.BuildContext[]} */
  const contexts = [browserWatch.context]
  try {
    const outputMap = applyBuildOutputMap({ dest, result: initialResult, siteData, src })

    if (siteData.serviceWorker) {
      // Keep service-worker-only defines and no-policy watch cleanup behavior out of browser bundles.
      const serviceWorkerBuildOpts = createServiceWorkerBuildOpts({
        buildOpts: extendedBuildOpts,
        defines: {},
        serviceWorker: siteData.serviceWorker,
        src,
      })
      const serviceWorkerWatch = await createWatchBuild({
        buildOpts: serviceWorkerBuildOpts,
        dest,
        label: 'Service worker',
        logger,
        shouldWriteMetafile: false,
      })
      contexts.push(serviceWorkerWatch.context)
      applyBuildOutputMap({
        dest,
        result: serviceWorkerWatch.initialResult,
        siteData,
        src,
      })
    }

    return {
      context: createDisposableBuildContext(contexts),
      outputMap,
      buildResults: initialResult,
      buildOpts: extendedBuildOpts,
    }
  } catch (error) {
    const cleanup = await Promise.allSettled(contexts.map(context => context.dispose()))
    const failures = cleanup.filter(result => result.status === 'rejected').map(result => result.reason)
    if (failures.length) throw new AggregateError([error, ...failures], 'Esbuild watch startup and cleanup failed')
    throw error
  }
}

/**
 * @param {object} params
 * @param {esbuild.BuildOptions} params.buildOpts
 * @param {string} params.dest
 * @param {string} params.label
 * @param {PinoLogger} params.logger
 * @param {((result: esbuild.BuildResult) => void | Promise<void>) | undefined} [params.onEnd]
 * @param {boolean} params.shouldWriteMetafile
 * @returns {Promise<{ context: esbuild.BuildContext, initialResult: esbuild.BuildResult }>}
 */
async function createWatchBuild ({ buildOpts, dest, label, logger, onEnd, shouldWriteMetafile }) {
  const initial = Promise.withResolvers()
  // Attach a rejection handler before watch() can deliver a failing initial build.
  initial.promise.catch(() => {})
  let isInitialBuild = true
  const plugins = buildOpts.plugins ?? []

  /** @type {esbuild.Plugin} */
  const onEndPlugin = {
    name: `domstack-${label.toLowerCase().replaceAll(/[^a-z0-9]+/g, '-')}-on-end`,
    setup (build) {
      build.onEnd(async result => {
        const first = isInitialBuild
        isInitialBuild = false
        try {
          if (result.errors.length > 0) {
            const failure = Object.assign(new Error(`${label} build failed`), {
              errors: result.errors.map(serializeEsbuildMessage),
              warnings: result.warnings.map(serializeEsbuildMessage),
            })
            if (first) {
              initial.reject(failure)
              return
            }
            logger.error({ errors: failure.errors, warnings: failure.warnings }, `${label} rebuild failed`)
          } else {
            if (result.warnings.length) {
              logger.warn({ warnings: result.warnings.map(serializeEsbuildMessage) }, `${label} build warnings`)
            }
            await writeMetafile({ dest, result, shouldWrite: shouldWriteMetafile })
            if (first) logger.debug(`${label} initial build complete`)
            else logger.info(`${label} rebuild complete`)
          }
          if (first) initial.resolve(result)
          else if (onEnd) await onEnd(result)
        } catch (error) {
          if (first) initial.reject(error)
          else logger.error({ err: error }, `${label} rebuild processing failed`)
        }
      })
    }
  }

  const contextOpts = { ...buildOpts, plugins: [...plugins, onEndPlugin] }

  /** @type {esbuild.BuildContext | undefined} */
  let context
  try {
    context = await esbuild.context(contextOpts)
    await context.watch()
    const initialResult = await initial.promise

    return { context, initialResult }
  } catch (err) {
    await context?.dispose()
    throw serializeEsbuildError(err)
  }
}

/**
 * @param {esbuild.BuildContext[]} contexts
 * @returns {DisposableBuildContext}
 */
function createDisposableBuildContext (contexts) {
  return {
    async dispose () {
      const results = await Promise.allSettled(contexts.map(context => context.dispose()))
      const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
      if (errors.length) throw new AggregateError(errors, 'Esbuild watch cleanup failed')
    },
  }
}
