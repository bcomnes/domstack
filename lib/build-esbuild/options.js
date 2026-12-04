/**
 * @import esbuild from 'esbuild'
 * @import { DomStackOpts, SiteData } from '../builder.js'
 */

import { Worker } from 'node:worker_threads'
import { join } from 'node:path'
import { globalBundleAssets, pageBundleAssets, layoutBundleAssets } from '../file-conventions.js'
import { resolveVars } from '../build-pages/vars/resolve-vars.js'
import {
  DEFAULT_DOMSTACK_MANIFEST_FILENAME,
  isDomstackManifestEnabled,
} from '../domstack-manifest/index.js'
import { importFile } from '#helpers/import-file.js'

const __dirname = import.meta.dirname
const DOM_STACK_DEFAULTS_PREFIX = 'domstack-defaults'
const SERVICE_WORKER_OUTPUT_RELNAME = 'service-worker.js'

/**
 * @typedef {esbuild.Format} EsbuildFormat
 * @typedef {esbuild.LogLevel} EsbuildLogLevel
 * @typedef {esbuild.BuildOptions} EsbuildBuildOptions
 * @typedef {{ define?: Record<string, string>, manifestVersion?: string }} ServiceWorkerBuildDefines
 */

/**
 * Resolve `global.vars.*`'s `browser` export in a fresh worker thread so watch
 * mode reloads changes without caching `global.vars.*` on the main thread.
 *
 * @param {string | undefined} varsPath
 * @returns {Promise<Record<string, string>>}
 */
function resolveBrowserVarsInWorker (varsPath) {
  if (!varsPath) return Promise.resolve({})

  return new Promise((resolve, reject) => {
    const worker = new Worker(join(__dirname, 'browser-vars-worker.js'), {
      workerData: { varsPath },
    })

    let settled = false
    /** @param {Record<string, string>} value */
    const settleResolve = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    /** @param {unknown} err */
    const settleReject = (err) => {
      if (settled) return
      settled = true
      reject(err)
    }

    worker.once('message', settleResolve)
    worker.once('error', settleReject)
    worker.once('exit', (code) => {
      if (settled) return
      settleReject(new Error(
        code !== 0
          ? `Browser vars worker stopped with exit code ${code}`
          : 'Browser vars worker exited with code 0 without posting a result'
      ))
    })
  })
}

/**
 * Create browser-side esbuild options from siteData + opts.
 * The root service worker intentionally uses a separate build derived from these base options.
 *
 * @param {string} src
 * @param {string} dest
 * @param {SiteData} siteData
 * @param {DomStackOpts | null} opts
 * @param {{ watch?: boolean }} [modeOpts]
 * @returns {Promise<esbuild.BuildOptions>}
 */
export async function createBrowserBuildOpts (src, dest, siteData, opts, modeOpts = {}) {
  const entryPoints = /** @type {(string | { in: string, out: string })[]} */ (globalBundleAssets(siteData).map(asset => join(src, asset.relname)))

  if (siteData.defaultLayout) {
    entryPoints.push(
      { in: join(__dirname, '../defaults/default.style.css'), out: join(DOM_STACK_DEFAULTS_PREFIX, 'default.style.css') },
      { in: join(__dirname, '../defaults/default.client.js'), out: join(DOM_STACK_DEFAULTS_PREFIX, 'default.client.js') }
    )
  }

  for (const page of siteData.pages) {
    for (const asset of pageBundleAssets(page)) entryPoints.push(join(src, asset.relname))
  }

  for (const layout of Object.values(siteData.layouts)) {
    for (const asset of layoutBundleAssets(layout)) entryPoints.push(join(src, asset.relname))
  }

  const target = Array.isArray(opts?.target) ? opts.target : []

  const watch = modeOpts.watch ?? false
  const browserDefines = watch
    ? await resolveBrowserVarsInWorker(siteData?.globalVars?.filepath)
    : Object.fromEntries(
      Object.entries(await resolveVars({
        varsPath: siteData?.globalVars?.filepath,
        key: 'browser',
      })).map(([k, v]) => [k, JSON.stringify(v)])
    )

  /** @type {{ [varName: string]: string }} */
  const domstackDefines = createDomstackDefines({ opts, siteData, watch })
  /** @type {{ [varName: string]: string }} */
  const define = { ...domstackDefines }
  for (const [k, v] of Object.entries(browserDefines)) {
    if (Object.hasOwn(define, k)) {
      throw new Error(`Conflict: "${k}" is reserved by domstack.`)
    }
    define[k] = v
  }

  /** @type {esbuild.BuildOptions} */
  const buildOpts = {
    entryPoints,
    /** @type {EsbuildLogLevel} */
    logLevel: 'silent',
    bundle: true,
    write: true,
    /** @type {EsbuildFormat} */
    format: 'esm',
    splitting: true,
    sourcemap: true,
    outdir: dest,
    outbase: src,
    target,
    define,
    metafile: true,
    // In watch mode use stable unhashed entry filenames so page HTML references remain stable.
    // Shared chunks still use content hashes so watch stays close to production behavior.
    entryNames: watch ? '[dir]/[name]' : '[dir]/[name]-[hash]',
    chunkNames: 'chunks/[ext]/[name]-[hash]',
    loader: {
      '.png': 'dataurl',
      '.jpg': 'dataurl',
      '.jpeg': 'dataurl',
      '.gif': 'dataurl',
      '.svg': 'dataurl',
      '.webp': 'dataurl',
      '.avif': 'dataurl',
      '.ico': 'file',
      '.woff': 'file',
      '.woff2': 'file',
      '.ttf': 'file',
      '.eot': 'file',
      '.otf': 'file',
    }
  }

  const esbuildSettingsExtends = siteData.esbuildSettings
    ? (await importFile(siteData.esbuildSettings.filepath)).default
    : (/** @type {typeof buildOpts} */ esbuildOpts) => esbuildOpts

  const extendedBuildOpts = await esbuildSettingsExtends(buildOpts)

  if (Object.keys(browserDefines).length > 0 && extendedBuildOpts.define !== buildOpts.define) {
    throw new Error(
      'Conflict: both the "browser" export in global.vars and "define" in esbuild.settings are set. ' +
      'Use one or the other to define browser constants.'
    )
  }

  return {
    ...extendedBuildOpts,
    define: preserveDomstackDefines(extendedBuildOpts.define, domstackDefines),
  }
}

/**
 * Keep domstack-owned browser build facts available even when esbuild.settings
 * replaces the define object. User settings may add custom defines, but they may
 * not override domstack's reserved DOMSTACK_* values.
 *
 * @param {esbuild.BuildOptions['define']} define
 * @param {{ [varName: string]: string }} domstackDefines
 * @returns {{ [varName: string]: string }}
 */
function preserveDomstackDefines (define, domstackDefines) {
  const mergedDefine = { ...(define ?? {}) }

  for (const [key, value] of Object.entries(domstackDefines)) {
    if (Object.hasOwn(mergedDefine, key) && mergedDefine[key] !== value) {
      throw new Error(`Conflict: "${key}" is reserved by domstack.`)
    }
    mergedDefine[key] = value
  }

  return mergedDefine
}

/**
 * Production entry filenames are content-hashed globally. Service workers need
 * a stable root URL, so they get a tiny second build with a fixed entry name.
 * Emitting at /service-worker.js also gives the worker root scope by default.
 *
 * @param {object} params
 * @param {esbuild.BuildOptions} params.buildOpts
 * @param {ServiceWorkerBuildDefines} params.defines
 * @param {NonNullable<SiteData['serviceWorker']>} params.serviceWorker
 * @param {string} params.src
 * @returns {esbuild.BuildOptions}
 */
export function createServiceWorkerBuildOpts ({ buildOpts, defines, serviceWorker, src }) {
  return {
    ...buildOpts,
    define: createServiceWorkerDefineMap(buildOpts.define, defines),
    entryPoints: [
      {
        in: join(src, serviceWorker.relname),
        out: 'service-worker',
      },
    ],
    entryNames: '[name]',
    splitting: false,
  }
}

/**
 * @param {esbuild.BuildOptions['define']} baseDefine
 * @param {ServiceWorkerBuildDefines} defines
 * @returns {{ [varName: string]: string }}
 */
function createServiceWorkerDefineMap (baseDefine, defines) {
  const define = { ...(baseDefine ?? {}) }
  const serviceWorkerDefine = defines.define ?? {}

  for (const [key, value] of Object.entries(serviceWorkerDefine)) {
    if (Object.hasOwn(define, key) && define[key] !== value) {
      throw new Error(`Conflict: "${key}" is already defined for the service-worker build.`)
    }
    define[key] = value
  }

  define['process.env.DOMSTACK_MANIFEST_VERSION'] = JSON.stringify(defines.manifestVersion ?? '')
  return define
}

/**
 * Provide domstack-owned build facts to all browser-side bundles.
 *
 * @param {object} params
 * @param {DomStackOpts | null} params.opts
 * @param {SiteData} params.siteData
 * @param {boolean} params.watch
 */
function createDomstackDefines ({ opts, siteData, watch }) {
  const hasServiceWorker = Boolean(siteData.serviceWorker)
  const domstackManifestSettingsPath = siteData?.domstackManifestSettings?.filepath

  return {
    'process.env.DOMSTACK_MANIFEST_URL': JSON.stringify(`/${DEFAULT_DOMSTACK_MANIFEST_FILENAME}`),
    'process.env.DOMSTACK_MANIFEST_VERSION': JSON.stringify(''),
    'process.env.DOMSTACK_MANIFEST_ENABLED': JSON.stringify(String(!watch && isDomstackManifestEnabled({ domstackManifestSettingsPath, opts: opts ?? undefined }))),
    'process.env.DOMSTACK_SERVICE_WORKER_URL': JSON.stringify(hasServiceWorker ? `/${SERVICE_WORKER_OUTPUT_RELNAME}` : ''),
    'process.env.DOMSTACK_SERVICE_WORKER_SCOPE': JSON.stringify(hasServiceWorker ? '/' : ''),
  }
}
