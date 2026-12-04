import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { normalizeCopyEntry, parseCopyEntry, resolveCopyTarget } from './copy-entry.js'

test('parseCopyEntry handles plain strings, src:dest mappings, Windows drive paths, and objects', () => {
  assert.deepEqual(parseCopyEntry('images'), { from: 'images', to: '' })
  assert.deepEqual(parseCopyEntry('images:images'), { from: 'images', to: 'images' })
  assert.deepEqual(parseCopyEntry('./old-media:/assets/media/'), { from: './old-media', to: 'assets/media' })
  assert.deepEqual(parseCopyEntry('C:\\site\\images'), { from: 'C:\\site\\images', to: '' })
  assert.deepEqual(parseCopyEntry('C:\\site\\images:assets/images'), { from: 'C:\\site\\images', to: 'assets/images' })
  assert.deepEqual(parseCopyEntry({ from: 'images', to: '/static/img/' }), { from: 'images', to: 'static/img' })
  assert.deepEqual(parseCopyEntry({ from: 'legacy' }), { from: 'legacy', to: '' })

  assert.throws(() => parseCopyEntry(''), /source directory is required/)
  assert.throws(() => parseCopyEntry(':images'), /source directory is required/)
  assert.throws(() => parseCopyEntry('images:../escape'), /Invalid copy destination subpath/)
  assert.throws(() => parseCopyEntry('images:a/../b'), /Invalid copy destination subpath/)
  assert.throws(() => parseCopyEntry('images:assets\\media'), /POSIX-style relative paths/)
  assert.throws(() => parseCopyEntry('images:C:/escape'), /POSIX-style relative paths/)
  assert.throws(() => parseCopyEntry({ from: 'images', to: 'a\\b' }), /POSIX-style relative paths/)
})

test('normalizeCopyEntry preserves strings for root targets and returns objects for mapped or colon-containing targets', () => {
  const dest = resolve('public')
  assert.equal(normalizeCopyEntry('legacy', dest), resolve('legacy'))
  assert.deepEqual(normalizeCopyEntry('images:assets/images', dest), {
    from: resolve('images'),
    to: 'assets/images',
  })
  const colonSource = normalizeCopyEntry({ from: 'legacy:backup' }, dest)
  assert.deepEqual(colonSource, {
    from: resolve('legacy:backup'),
    to: '',
  })
  assert.deepEqual(parseCopyEntry(colonSource), {
    from: resolve('legacy:backup'),
    to: '',
  })
})

test('resolveCopyTarget computes cpx2 glob and destination directory', () => {
  const dest = resolve('public')
  assert.deepEqual(resolveCopyTarget('legacy', dest), {
    from: 'legacy',
    to: '',
    glob: join('legacy', '**'),
    targetDest: dest,
    reportKey: join('legacy', '**'),
  })
  assert.deepEqual(resolveCopyTarget('images:assets/images', dest), {
    from: 'images',
    to: 'assets/images',
    glob: join('images', '**'),
    targetDest: join(dest, 'assets/images'),
    reportKey: `${join('images', '**')}:assets/images`,
  })
})
