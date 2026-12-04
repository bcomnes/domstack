/**
 * @import { BuildStepResult, BuildStep } from '../builder.js'
 * @import { CopyEntry } from '../helpers/copy-entry.js'
 */

import { copy } from 'cpx2'
import { join } from 'node:path'
import { parseCopyEntry, resolveCopyTarget } from '../helpers/copy-entry.js'
import { createCopiedDomstackManifestRecords } from '../helpers/cpx2-report.js'

/**
 * @typedef {Record<string, Awaited<ReturnType<typeof copy>>>} CopyBuilderReport
 * @typedef {BuildStepResult<'copy', CopyBuilderReport>} CopyBuildStepResult
 * @typedef {BuildStep<'copy', CopyBuilderReport>} CopyBuildStep
 */

/**
 * @param  {CopyEntry[]} copy
 * @return {string[]}
 */
export function getCopyDirs (copy = []) {
  const copyGlobs = copy?.map((entry) => join(parseCopyEntry(entry).from, '**'))
  return copyGlobs
}

/**
 * run CPX2 on src folder
 *
 * @type {CopyBuildStep}
 */
export async function buildCopy (src, dest, _siteData, opts) {
  /** @type {CopyBuildStepResult} */
  const results = {
    type: 'copy',
    report: {},
    outputs: [],
    errors: [],
    warnings: [],
  }

  const copyTargets = (opts?.copy ?? []).map((entry) => resolveCopyTarget(entry, dest))

  const copyTasks = copyTargets.map(({ glob, targetDest }) => {
    return copy(glob, targetDest)
  })

  const settled = await Promise.allSettled(copyTasks)

  for (const [index, result] of settled.entries()) {
    if (result.status === 'rejected') {
      const buildError = new Error('Error copying copy folders', { cause: result.reason })
      results.errors.push(buildError)
    } else {
      const target = copyTargets[index]
      if (!target) continue
      results.report[target.reportKey] = result.value
      results.outputs.push(...createCopiedDomstackManifestRecords({
        src,
        dest,
        report: result.value,
        kind: 'copy',
      }))
    }
  }
  return results
}
