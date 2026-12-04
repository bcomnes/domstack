/**
 * @import esbuild from 'esbuild'
 * @import { SiteData } from '../builder.js'
 */

import { writeFile } from 'node:fs/promises'
import { basename, extname, join, relative, resolve } from 'node:path'
import mime from 'mime-types'
import { toPosix } from '#helpers/path.js'

const __dirname = import.meta.dirname
const DEFAULT_STYLE_INPUT = resolve(__dirname, '../defaults/default.style.css')
const DEFAULT_CLIENT_INPUT = resolve(__dirname, '../defaults/default.client.js')

/**
 * Preload destination derived from an emitted asset's MIME type.
 * @typedef {'font' | 'image' | 'audio' | 'video'} BundleAssetAs
 */

/**
 * Metadata for a non-entry asset emitted by esbuild (such as a hashed font or
 * file-loader asset referenced from a CSS or JS bundle).
 * @typedef {object} BundleAsset
 * @property {string} url - Public root-relative URL of the emitted asset (e.g. `"/inter-latin-400-XYZ.woff2"`).
 * @property {string | null} source - Original unhashed input path (POSIX) reported by esbuild, or `null` if unavailable.
 * @property {string} ext - Lowercase file extension including the leading dot (e.g. `".woff2"`).
 * @property {string | null} type - MIME type derived from `ext` (e.g. `"font/woff2"`), or `null` if unknown.
 * @property {BundleAssetAs | null} as - HTML `<link rel="preload" as="...">` destination when applicable, or `null`.
 * @property {string} bundle - Public root-relative URL of the entry bundle that referenced this asset.
 */

/**
 * @typedef {{[relpath: string]: string}} OutputMap
 * @typedef {{ byEntry: Record<string, BundleAsset[]>, defaultAssets: BundleAsset[] }} BundleAssetsMap
 */

/**
 * Extract entry output paths, default bundle paths, and per-entry non-entry
 * emitted assets from an esbuild metafile in a single pass.
 *
 * @param {esbuild.Metafile} metafile
 * @param {string} src
 * @param {string} dest
 * @returns {{
 *   outputMap: OutputMap,
 *   byEntry: Record<string, BundleAsset[]>,
 *   defaultClient: string | null,
 *   defaultStyle: string | null,
 *   defaultAssets: BundleAsset[],
 * }}
 */
function extractBuildOutputs (metafile, src, dest) {
  /** @type {OutputMap} */
  const outputMap = {}
  /** @type {Record<string, BundleAsset[]>} */
  const byEntry = {}
  /** @type {string | null} */
  let defaultClient = null
  /** @type {string | null} */
  let defaultStyle = null
  /** @type {BundleAsset[]} */
  const defaultAssets = []
  const seenDefaultUrls = new Set()
  /** @type {Map<string, Omit<BundleAsset, 'bundle'>>} */
  const assetMetaCache = new Map()

  /**
   * Resolve and memoize bundle-independent metadata for a non-entry emitted asset.
   * @param {string} assetPath
   * @param {esbuild.Metafile['outputs'][string]} target
   * @returns {Omit<BundleAsset, 'bundle'>}
   */
  const getAssetMeta = (assetPath, target) => {
    const cached = assetMetaCache.get(assetPath)
    if (cached) return cached
    const assetRelname = toPosix(relative(dest, assetPath))
    let source = null
    if (target.inputs) {
      for (const inputKey in target.inputs) {
        if (Object.hasOwn(target.inputs, inputKey)) {
          source = toPosix(inputKey)
          break
        }
      }
    }
    const ext = extname(assetRelname).toLowerCase()
    const lookedUp = mime.lookup(ext)
    const type = typeof lookedUp === 'string' ? lookedUp : null
    const meta = {
      url: `/${assetRelname}`,
      source,
      ext,
      type,
      as: preloadAsForMime(type),
    }
    assetMetaCache.set(assetPath, meta)
    return meta
  }

  for (const outputFile in metafile.outputs) {
    if (!Object.hasOwn(metafile.outputs, outputFile)) continue
    const outputInfo = metafile.outputs[outputFile]
    const entryPoint = outputInfo?.entryPoint
    if (!entryPoint) continue

    // Esbuild metafiles can use platform separators, while siteData keys are POSIX relnames.
    const entryRelname = toPosix(relative(src, entryPoint))
    const entryOutputRelname = toPosix(relative(dest, outputFile))
    outputMap[entryRelname] = entryOutputRelname

    const resolvedEntryPoint = resolve(entryPoint)
    const isDefaultStyle = resolvedEntryPoint === DEFAULT_STYLE_INPUT
    const isDefaultClient = resolvedEntryPoint === DEFAULT_CLIENT_INPUT
    const isDefaultBundle = isDefaultStyle || isDefaultClient
    if (isDefaultClient && defaultClient === null) defaultClient = entryOutputRelname
    else if (isDefaultStyle && defaultStyle === null) defaultStyle = entryOutputRelname

    const bundleUrl = `/${entryOutputRelname}`
    /** @type {BundleAsset[]} */
    const assets = []
    const seenUrls = new Set()
    const visitedOutputs = new Set([outputFile])

    /** @param {string} currentFile */
    const walk = (currentFile) => {
      const currentOutput = metafile.outputs[currentFile]
      if (!currentOutput) return

      if (currentOutput.cssBundle && !visitedOutputs.has(currentOutput.cssBundle)) {
        visitedOutputs.add(currentOutput.cssBundle)
        walk(currentOutput.cssBundle)
      }

      for (const imp of currentOutput.imports ?? []) {
        if (imp.external || !Object.hasOwn(metafile.outputs, imp.path)) continue
        const target = metafile.outputs[imp.path]
        if (!target) continue

        if (!target.entryPoint && (imp.kind === 'url-token' || imp.kind === 'file-loader')) {
          if (imp.path.endsWith('.map')) continue
          const meta = getAssetMeta(imp.path, target)
          if (seenUrls.has(meta.url)) continue
          seenUrls.add(meta.url)
          assets.push({ ...meta, bundle: bundleUrl })
          continue
        }

        if (
          (imp.kind === 'import-statement' || imp.kind === 'dynamic-import' || imp.kind === 'import-rule') &&
          !visitedOutputs.has(imp.path)
        ) {
          visitedOutputs.add(imp.path)
          walk(imp.path)
        }
      }
    }

    walk(outputFile)

    if (isDefaultBundle) {
      for (const asset of assets) {
        if (seenDefaultUrls.has(asset.url)) continue
        seenDefaultUrls.add(asset.url)
        defaultAssets.push(asset)
      }
    } else if (assets.length > 0) {
      byEntry[entryRelname] = assets
    }
  }

  return { outputMap, byEntry, defaultClient, defaultStyle, defaultAssets }
}

/**
 * Extract a relpath→relpath output map from esbuild metafile outputs.
 *
 * @param {esbuild.Metafile} metafile
 * @param {string} src
 * @param {string} dest
 * @returns {OutputMap}
 */
export function extractOutputMap (metafile, src, dest) {
  /** @type {OutputMap} */
  const outputMap = {}
  for (const file in metafile.outputs) {
    if (!Object.hasOwn(metafile.outputs, file)) continue
    const entryPoint = metafile.outputs[file]?.entryPoint
    if (entryPoint) {
      // Esbuild metafiles can use platform separators, while siteData keys are POSIX relnames.
      outputMap[toPosix(relative(src, entryPoint))] = toPosix(relative(dest, file))
    }
  }
  return outputMap
}

/**
 * Derive the HTML `<link rel="preload" as="...">` destination for a MIME type.
 * @param {string | null} mimeType
 * @returns {BundleAssetAs | null}
 */
function preloadAsForMime (mimeType) {
  if (!mimeType) return null
  if (mimeType.startsWith('font/')) return 'font'
  if (mimeType.startsWith('image/')) return 'image'
  if (mimeType.startsWith('audio/')) return 'audio'
  if (mimeType.startsWith('video/')) return 'video'
  return null
}

/**
 * Extract non-entry emitted assets (such as hashed `.woff2` fonts or `file`-loader
 * imports) for each entry point in an esbuild metafile, walking transitive
 * shared chunks and companion CSS bundles.
 *
 * @param {esbuild.Metafile} metafile
 * @param {string} src
 * @param {string} dest
 * @returns {BundleAssetsMap}
 */
export function extractBundleAssets (metafile, src, dest) {
  const { byEntry, defaultAssets } = extractBuildOutputs(metafile, src, dest)
  return { byEntry, defaultAssets }
}

/**
 * Compare two `BundleAsset` lists for value equality.
 * @param {BundleAsset[] | undefined} a
 * @param {BundleAsset[] | undefined} b
 * @returns {boolean}
 */
function sameBundleAssets (a, b) {
  const listA = a ?? []
  const listB = b ?? []
  if (listA.length !== listB.length) return false
  for (let i = 0; i < listA.length; i++) {
    const itemA = listA[i]
    const itemB = listB[i]
    if (!itemA || !itemB) return false
    if (
      itemA.url !== itemB.url ||
      itemA.source !== itemB.source ||
      itemA.ext !== itemB.ext ||
      itemA.type !== itemB.type ||
      itemA.as !== itemB.as ||
      itemA.bundle !== itemB.bundle
    ) {
      return false
    }
  }
  return true
}

/**
 * Update `siteData` bundle-emitted assets from a watch esbuild rebuild and
 * report which scopes changed so watch mode only rebuilds affected pages.
 *
 * @param {esbuild.Metafile} metafile
 * @param {string} src
 * @param {string} dest
 * @param {SiteData} siteData
 * @returns {{ globalChanged: boolean, changedLayouts: string[], changedPagePaths: string[] }}
 */
export function syncSiteDataBundleAssets (metafile, src, dest, siteData) {
  const { byEntry, defaultAssets } = extractBundleAssets(metafile, src, dest)
  let globalChanged = false
  /** @type {string[]} */
  const changedLayouts = []
  /** @type {string[]} */
  const changedPagePaths = []

  /** @param {{ relname: string, emittedAssets?: BundleAsset[] } | null | undefined} fileInfo */
  const syncFile = (fileInfo) => {
    if (!fileInfo) return false
    const next = byEntry[fileInfo.relname] ?? []
    if (sameBundleAssets(fileInfo.emittedAssets, next)) return false
    fileInfo.emittedAssets = next
    return true
  }

  if (syncFile(siteData.globalStyle)) globalChanged = true
  if (syncFile(siteData.globalClient)) globalChanged = true
  if (siteData.defaultLayout && !sameBundleAssets(siteData.defaultAssets, defaultAssets)) {
    siteData.defaultAssets = defaultAssets
    globalChanged = true
  }

  for (const layout of Object.values(siteData.layouts)) {
    const styleChanged = syncFile(layout.layoutStyle)
    const clientChanged = syncFile(layout.layoutClient)
    if (styleChanged || clientChanged) changedLayouts.push(layout.layoutName)
  }

  for (const page of siteData.pages) {
    const styleChanged = syncFile(page.pageStyle)
    const clientChanged = syncFile(page.clientBundle)
    if (styleChanged || clientChanged) changedPagePaths.push(page.pageFile.filepath)
  }

  return { globalChanged, changedLayouts, changedPagePaths }
}

/**
 * Stamp output relpaths and emitted non-entry assets from esbuild back onto siteData in place.
 *
 * @param {ReturnType<typeof extractBuildOutputs>} extracted
 * @param {SiteData} siteData
 */
function updateSiteDataOutputPaths (extracted, siteData) {
  const { outputMap, byEntry, defaultClient, defaultStyle, defaultAssets } = extracted
  for (const page of siteData.pages) {
    updateOutputFileInfo(outputMap, byEntry, page.pageStyle)
    updateOutputFileInfo(outputMap, byEntry, page.clientBundle)

    if (page.workers) {
      for (const workerFile of Object.values(page.workers)) {
        updateOutputFileInfo(outputMap, byEntry, workerFile)
      }
    }
  }

  updateOutputFileInfo(outputMap, byEntry, siteData.globalClient)
  updateOutputFileInfo(outputMap, byEntry, siteData.globalStyle)
  updateOutputFileInfo(outputMap, byEntry, siteData.serviceWorker)

  for (const layout of Object.values(siteData.layouts)) {
    updateOutputFileInfo(outputMap, byEntry, layout.layoutStyle)
    updateOutputFileInfo(outputMap, byEntry, layout.layoutClient)
  }

  if (siteData.defaultLayout && (defaultClient !== null || defaultStyle !== null)) {
    siteData.defaultClient = defaultClient
    siteData.defaultStyle = defaultStyle
    siteData.defaultAssets = defaultAssets
  }
}

/**
 * @param {OutputMap} outputMap
 * @param {Record<string, BundleAsset[]>} assetsByEntry
 * @param {{ relname: string, outputRelname?: string, outputName?: string, emittedAssets?: BundleAsset[] } | null | undefined} fileInfo
 */
function updateOutputFileInfo (outputMap, assetsByEntry, fileInfo) {
  if (!fileInfo) return

  const outputRelname = outputMap[fileInfo.relname]
  if (!outputRelname) return

  fileInfo.outputRelname = outputRelname
  fileInfo.outputName = basename(outputRelname)
  fileInfo.emittedAssets = assetsByEntry[fileInfo.relname] ?? []
}

/**
 * @param {object} params
 * @param {string} params.dest
 * @param {esbuild.BuildResult} params.result
 * @param {boolean} params.shouldWrite
 */
export async function writeMetafile ({ dest, result, shouldWrite }) {
  if (!result.metafile || !shouldWrite) return

  await writeFile(join(dest, 'domstack-esbuild-meta.json'), JSON.stringify(result.metafile, null, ' '))
}

/**
 * @param {object} params
 * @param {string} params.dest
 * @param {esbuild.BuildResult} params.result
 * @param {SiteData} params.siteData
 * @param {string} params.src
 * @returns {OutputMap}
 */
export function applyBuildOutputMap ({ dest, result, siteData, src }) {
  const extracted = result.metafile
    ? extractBuildOutputs(result.metafile, src, dest)
    : { outputMap: {}, byEntry: {}, defaultClient: null, defaultStyle: null, defaultAssets: [] }
  updateSiteDataOutputPaths(extracted, siteData)
  return extracted.outputMap
}
