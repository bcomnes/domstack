/**
 * @import { BuildStep, SiteData } from '../builder.js'
 * @import {
 *   BundleAsset as MetafileBundleAsset,
 *   BundleAssetAs as MetafileBundleAssetAs,
 *   BundleAssetsMap as MetafileBundleAssetsMap,
 *   OutputMap as MetafileOutputMap,
 * } from './metafile.js'
 * @import {
 *   EsbuildBuildOptions as OptionsEsbuildBuildOptions,
 *   EsbuildFormat as OptionsEsbuildFormat,
 *   EsbuildLogLevel as OptionsEsbuildLogLevel,
 *   ServiceWorkerBuildDefines as OptionsServiceWorkerBuildDefines,
 * } from './options.js'
 * @import { DisposableBuildContext as WatchDisposableBuildContext } from './watch.js'
 */

import esbuild from 'esbuild'
import { serializeEsbuildError } from './errors.js'
import { applyBuildOutputMap, writeMetafile } from './metafile.js'
import { createBrowserBuildOpts, createServiceWorkerBuildOpts } from './options.js'
import { createEsbuildOutputRecords } from './outputs.js'

export { serializeEsbuildError } from './errors.js'
export { extractBundleAssets, extractOutputMap, syncSiteDataBundleAssets } from './metafile.js'
export { createEsbuildOutputRecords } from './outputs.js'
export { buildEsbuildWatch } from './watch.js'

/**
 * @typedef {MetafileBundleAssetAs} BundleAssetAs
 * @typedef {MetafileBundleAsset} BundleAsset
 * @typedef {MetafileOutputMap} OutputMap
 * @typedef {MetafileBundleAssetsMap} BundleAssetsMap
 * @typedef {OptionsEsbuildFormat} EsbuildFormat
 * @typedef {OptionsEsbuildLogLevel} EsbuildLogLevel
 * @typedef {OptionsEsbuildBuildOptions} EsbuildBuildOptions
 * @typedef {WatchDisposableBuildContext} DisposableBuildContext
 * @typedef {OptionsServiceWorkerBuildDefines} ServiceWorkerBuildDefines
 * @typedef {{
 *   buildResults?: esbuild.BuildResult,
 *   buildOpts?: EsbuildBuildOptions,
 *   outputMap?: OutputMap
 * }} EsbuildReport
 *
 * @typedef {BuildStep<
 *   'esbuild',
 *   EsbuildReport
 * >} EsBuildStep
 *
 * @typedef {Awaited<ReturnType<EsBuildStep>>} EsBuildStepResults
 */

/**
 * @returns {EsbuildReport}
 */
function emptyEsbuildReport () {
  return {}
}

/**
 * Build all of the bundles using esbuild.
 *
 * @type {EsBuildStep}
 */
export async function buildEsbuild (src, dest, siteData, opts) {
  try {
    const extendedBuildOpts = await createBrowserBuildOpts(src, dest, siteData, opts, { watch: false })

    const buildResults = await esbuild.build(extendedBuildOpts)

    await writeMetafile({ dest, result: buildResults, shouldWrite: opts?.metafile !== false })
    const outputMap = applyBuildOutputMap({ dest, result: buildResults, siteData, src })
    const outputs = createEsbuildOutputRecords({
      src,
      dest,
      siteData,
      buildResults,
      includeMetafileRecord: opts?.metafile !== false,
    })

    return {
      type: 'esbuild',
      errors: buildResults.errors,
      warnings: buildResults.warnings,
      outputs,
      report: {
        buildResults,
        buildOpts: extendedBuildOpts,
        outputMap,
      },
    }
  } catch (err) {
    return {
      type: 'esbuild',
      errors: [
        new Error('Error building JS+CSS with esbuild', { cause: serializeEsbuildError(err) }),
      ],
      warnings: [],
      outputs: [],
      report: emptyEsbuildReport(),
    }
  }
}

/**
 * Build the site service worker after the domstack manifest is finalized.
 * The service worker is deliberately omitted from the domstack manifest so the
 * finalized manifest version can be embedded into the worker without a circular
 * content hash dependency.
 *
 * @param {string} src
 * @param {string} dest
 * @param {SiteData} siteData
 * @param {EsbuildBuildOptions | undefined} browserBuildOpts
 * @param {ServiceWorkerBuildDefines} [defines]
 * @returns {Promise<EsBuildStepResults>}
 */
export async function buildServiceWorkerEsbuild (src, dest, siteData, browserBuildOpts, defines = {}) {
  if (!siteData.serviceWorker) {
    return {
      type: 'esbuild',
      errors: [],
      warnings: [],
      outputs: [],
      report: emptyEsbuildReport(),
    }
  }

  try {
    if (!browserBuildOpts) {
      throw new Error('Cannot build the service worker without resolved browser build options.')
    }
    const serviceWorkerBuildOpts = createServiceWorkerBuildOpts({
      buildOpts: browserBuildOpts,
      defines,
      serviceWorker: siteData.serviceWorker,
      src,
    })
    const serviceWorkerBuildResults = await esbuild.build(serviceWorkerBuildOpts)
    const outputMap = applyBuildOutputMap({ dest, result: serviceWorkerBuildResults, siteData, src })

    return {
      type: 'esbuild',
      errors: serviceWorkerBuildResults.errors,
      warnings: serviceWorkerBuildResults.warnings,
      outputs: [],
      report: {
        buildResults: serviceWorkerBuildResults,
        buildOpts: serviceWorkerBuildOpts,
        outputMap,
      },
    }
  } catch (err) {
    return {
      type: 'esbuild',
      errors: [
        new Error('Error building service worker with esbuild', { cause: serializeEsbuildError(err) }),
      ],
      warnings: [],
      outputs: [],
      report: emptyEsbuildReport(),
    }
  }
}
