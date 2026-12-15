/**
 * @import { TestContext } from 'node:test'
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { get } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createSessionRegistry } from '@domstack/sync'

/** @import { SessionInfo } from '@domstack/sync' */

const bin = resolve(import.meta.dirname, '../../../bin.js')
const commands = ['build', 'watch', 'serve', 'eject', 'sessions']
/** @type {Array<[string, string]>} */
const legacyModes = [
  ['--eject', 'eject'], ['-e', 'eject'],
  ['--watch', 'watch'], ['-w', 'watch'],
  ['--watch-only', 'watch'], ['--serve', 'serve'],
]

/** @param {TestContext} t */
async function workspace (t) {
  const cwd = await mkdtemp(join(tmpdir(), 'domstack-commands-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  return cwd
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
function cli (cwd, args, env = process.env) {
  const result = spawnSync(process.execPath, [bin, ...args], {
    cwd, env, encoding: 'utf8', input: '', timeout: 15_000, killSignal: 'SIGKILL',
  })
  assert.ifError(result.error)
  assert.equal(result.signal, null, result.stdout + result.stderr)
  return result
}

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function help (cwd, args) {
  const result = cli(cwd, args)
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.equal(result.stderr, '')
  assert.match(result.stdout, /\bdomstack\b/)
  assert.doesNotMatch(result.stdout, /@domstack\/static/)
  return result.stdout
}

/** @param {string} text */
function optionListing (text) {
  return text.split('\n').filter(line => /^\s+-{1,2}[a-z]/i.test(line)).join('\n')
}

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function invalid (cwd, args) {
  const result = cli(cwd, args)
  assert.notEqual(result.status, 0, `accepted ${args.join(' ')}`)
  assert.match(result.stderr, /\S/)
  assert.doesNotMatch(result.stdout + result.stderr, /Unhandled|\n\s+at\s|node:internal/)
  return result
}

test('root help lists commands and default build options without requiring or writing a project', async t => {
  const cwd = await workspace(t)
  const rootHelp = help(cwd, ['--help'])
  assert.equal(rootHelp, help(cwd, ['help']))
  assert.match(rootHelp, /commands/i)
  assert.match(rootHelp, /default/i)
  for (const command of commands) assert.match(rootHelp, new RegExp(`\\b${command}\\b`))
  const options = optionListing(rootHelp)
  for (const option of ['src', 'dest', 'copy', 'drafts', 'noEsbuildMeta', 'no-clean', 'domstackManifest', 'verbose']) {
    assert.ok(options.includes(`--${option}`), `missing default build option --${option}`)
  }
  assert.doesNotMatch(options, /--(?:language|yes|eject|no-serve|port)\b/)
  assert.deepEqual(await readdir(cwd), [])
})

test('command help aliases and legacy help use the target command options without side effects', async t => {
  const cwd = await workspace(t)
  const commandHelp = new Map()
  for (const command of commands) {
    const text = help(cwd, [command, '--help'])
    commandHelp.set(command, text)
    assert.equal(text, help(cwd, ['help', command]))
    assert.equal(text, help(cwd, [command, '-h']))
    const options = optionListing(text)
    if (command === 'sessions') {
      assert.match(text, /sessions \[id\]/)
      assert.match(options, /--json\b/)
      assert.doesNotMatch(options, /--(?:src|dest|port)\b/)
      continue
    }
    assert.match(options, /--src\b/)
    if (command === 'eject') {
      assert.match(options, /--language\b/)
      assert.match(options, /--yes\b/)
      assert.doesNotMatch(options, /--(?:dest|copy|verbose|drafts|port|no-serve)\b/)
    } else {
      assert.match(options, /--dest\b/)
      assert.doesNotMatch(options, /--(?:language|yes|eject)\b/)
    }
    if (command === 'watch') assert.match(options, /--no-serve\b/)
    else assert.doesNotMatch(options, /--no-serve\b/)
    if (command === 'serve' || command === 'watch') assert.match(options, /--port\b/)
    else assert.doesNotMatch(options, /--port\b/)
  }
  for (const [flag, command] of legacyModes) {
    assert.equal(help(cwd, [flag, '--help']), commandHelp.get(command), flag)
    assert.equal(help(cwd, ['--help', flag]), commandHelp.get(command), `help before ${flag}`)
  }
  assert.deepEqual(await readdir(cwd), [])
})

test('root and every command expose the package version without a project', async t => {
  const cwd = await workspace(t)
  const { version } = JSON.parse(await readFile(resolve(import.meta.dirname, '../../../package.json'), 'utf8'))
  for (const args of [[], ...commands.map(command => [command]), ...legacyModes.map(([flag]) => [flag])]) {
    const result = cli(cwd, [...args, '--version'])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(result.stdout.trim(), version)
    assert.equal(result.stderr, '')
  }
  assert.deepEqual(await readdir(cwd), [])
})

for (const args of [['dev'], ['buid'], ['help', 'unknown']]) {
  test(`unknown command ${args.join(' ')} has a concise error and help hint`, async t => {
    const cwd = await workspace(t)
    const result = invalid(cwd, args)
    assert.match(result.stderr, /Unknown command/i)
    assert.match(result.stderr, /domstack\s+(?:--help|help)/)
    assert.ok(result.stderr.trim().split('\n').length <= 5, result.stderr)
    assert.deepEqual(await readdir(cwd), [])
  })
}

test('options are strict, command-specific, and commands must come first', async t => {
  const cwd = await workspace(t)
  const cases = [
    ['--unknown'], ['build', '--unknown'],
    ['--language', 'js'], ['--yes'], ['--port', '3000'], ['--no-serve'],
    ['build', '--language', 'js'], ['watch', '--yes'], ['serve', '--language', 'ts'],
    ['build', '--port', '3000'], ['watch', '--port', '0'],
    ['sessions', 'one', 'two'], ['sessions', '--dest', 'public'],
    ['watch', '--replace-watch'], ['serve', '--replace-watch'],
    ['build', '--no-serve'], ['serve', '--no-serve'],
    ['build', '--src'], ['serve', '--port'],
    ['serve', '--port', '0'], ['serve', '--port', '65536'], ['serve', '--port', 'abc'],
    ['--src', 'src', 'build'], ['build', 'watch'],
    ['build', '--watch'], ['watch', '--watch-only'], ['serve', '--serve'], ['eject', '--eject'],
    ['--watch', '--port', '65536'], ['-w', '--yes'],
    ['--watch-only', '--language', 'js'], ['--serve', '--no-serve'],
  ]
  for (const args of cases) {
    await t.test(args.join(' '), () => { invalid(cwd, args) })
  }
  assert.deepEqual(await readdir(cwd), [])
})

test('legacy modes conflict instead of silently choosing a command', async t => {
  const cwd = await workspace(t)
  const modes = ['--eject', '--watch', '--watch-only', '--serve']
  for (const [index, mode] of modes.entries()) {
    for (const other of modes.slice(index + 1)) {
      await t.test(`${mode} ${other}`, () => { invalid(cwd, [mode, other]) })
    }
  }
  invalid(cwd, ['-e', '-w'])
  assert.deepEqual(await readdir(cwd), [])
})

test('invalid eject options are rejected before prompting, writing files, or changing dependencies', async t => {
  const cwd = await workspace(t)
  const pkg = '{"type":"module","dependencies":{"retained":"1.0.0"}}\n'
  await writeFile(join(cwd, 'package.json'), pkg)
  await mkdir(join(cwd, 'src'))
  await writeFile(join(cwd, 'src', 'page.html'), '<h1>Keep this page</h1>')
  for (const mode of ['eject', '--eject', '-e']) {
    for (const options of [['--dest', 'output'], ['--verbose'], ['--language', 'tsx']]) {
      const result = invalid(cwd, [mode, '--yes', ...options])
      assert.doesNotMatch(result.stdout + result.stderr, /Continue\?|Done ejecting/)
      assert.equal(await readFile(join(cwd, 'package.json'), 'utf8'), pkg)
      assert.deepEqual((await readdir(cwd)).sort(), ['package.json', 'src'])
      assert.deepEqual(await readdir(join(cwd, 'src')), ['page.html'])
      assert.equal(await readFile(join(cwd, 'src', 'page.html'), 'utf8'), '<h1>Keep this page</h1>')
    }
  }
})

for (const explicit of [false, true]) {
  test(`${explicit ? 'explicit build' : 'default command'} builds real HTML and exits`, async t => {
    const cwd = await workspace(t)
    const src = explicit ? 'website' : 'src'
    const dest = explicit ? 'output' : 'public'
    await mkdir(join(cwd, src))
    await writeFile(join(cwd, src, 'page.html'), '<h1>Command build fixture</h1>')
    const result = cli(cwd, explicit ? ['build', '-s', src, '-d', dest] : [])
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.match(await readFile(join(cwd, dest, 'index.html'), 'utf8'), /<h1>Command build fixture<\/h1>/)
  })
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {NodeJS.ProcessEnv} [env]
 */
function startCli (cwd, args, env = process.env) {
  const child = spawn(process.execPath, [bin, ...args], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 25_000, killSignal: 'SIGKILL',
  })
  let output = ''
  let exited = false
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk })
  child.on('error', error => { output += String(error) })
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    exited = true
    resolve({ code, signal })
  }))
  return { child, closed, output: () => output, exited: () => exited }
}

/** @param {ReturnType<typeof startCli>} running */
async function stopCli (running) {
  if (running.exited()) return running.closed
  running.child.kill('SIGTERM')
  const fallback = setTimeout(() => running.child.kill('SIGKILL'), 5000)
  try {
    return await running.closed
  } finally {
    clearTimeout(fallback)
  }
}

/**
 * @param {ReturnType<typeof startCli>} running
 * @param {() => Promise<boolean>} check
 * @param {string} description
 */
async function until (running, check, description) {
  const deadline = Date.now() + 10_000
  while (Date.now() < deadline) {
    assert.equal(running.exited(), false, running.output())
    if (await check()) return
    await delay(50)
  }
  assert.fail(`Timed out waiting for ${description}\n${running.output()}`)
}

/** @param {string} path */
async function outputHtml (path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return ''
    throw error
  }
}

/** @param {number} [port] */
async function availablePort (port = 0) {
  const server = createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(undefined))
  })
  try {
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    return address.port
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve(undefined)))
  }
}

/** @param {number} port */
function requestHtml (port) {
  return new Promise((resolve, reject) => {
    const request = get(`http://127.0.0.1:${port}/`, { agent: false }, response => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', chunk => { body += chunk })
      response.on('error', reject)
      response.on('end', () => resolve({ status: response.statusCode, body }))
    })
    request.on('error', reject)
    request.setTimeout(1000, () => request.destroy(new Error('HTTP request timed out')))
  })
}

test('sessions discovers served and unserved watchers across projects', { timeout: 30_000 }, async t => {
  const cwd = await workspace(t)
  const directory = join(cwd, 'registry')
  const env = { ...process.env, DOMSTACK_SESSION_DIR: directory }
  const list = () => {
    const result = cli(cwd, ['sessions', '--json'], env)
    assert.equal(result.status, 0, result.stderr)
    assert.equal(result.stderr, '')
    return /** @type {SessionInfo[]} */ (JSON.parse(result.stdout))
  }
  assert.deepEqual(list(), [])
  const sync = await createSessionRegistry({ directory }).register({ kind: 'domstack-sync', state: 'watching', cwd })
  t.after(() => sync.dispose())
  const port = await availablePort()
  const projects = ['first', 'second', 'unserved']
  for (const name of projects) {
    await mkdir(join(cwd, name, 'src'), { recursive: true })
    await writeFile(join(cwd, name, 'src', 'page.html'), `<h1>${name}</h1>`)
  }
  const watchers = projects.map(name => startCli(join(cwd, name), name === 'unserved'
    ? ['watch', '--no-serve']
    : ['watch', '--port', String(port)], env))
  try {
    for (const watcher of watchers) {
      await until(watcher, async () => /Watch session [a-f\d-]+ ready/.test(watcher.output()), 'session readiness')
    }
    const records = list()
    assert.equal(records.length, 3)
    const root = await realpath(cwd)
    assert.equal(new Set(records.flatMap(record => [record.port, record.uiPort]).filter(Boolean)).size, 4)
    for (const name of projects) {
      const record = records.find(record => record.source === join(root, name, 'src'))
      assert.ok(record)
      assert.equal(record.state, 'watching')
      assert.ok(record.destination?.endsWith(join(name, 'public')))
      const detail = cli(cwd, ['sessions', record.id, '--json'], env)
      assert.equal(detail.status, 0, detail.stderr)
      assert.deepEqual(JSON.parse(detail.stdout), record)
      assert.doesNotMatch(detail.stdout, /token|socketUrl/)
      const duplicate = cli(join(cwd, name), ['watch'], env)
      assert.equal(duplicate.status, 1, duplicate.stdout + duplicate.stderr)
      assert.equal(duplicate.stdout, '')
      assert.match(duplicate.stderr, /^domstack: Destination is in use by another domstack build or watcher: public\n/)
      assert.ok(duplicate.stderr.split('\n').includes('  Source:      src'))
      assert.ok(duplicate.stderr.split('\n').includes('  Destination: public'))
      if (process.getuid) assert.match(duplicate.stderr, new RegExp(`^  Parent: +.+ \\(PID ${process.pid}\\)$`, 'm'))
      assert.ok(duplicate.stderr.includes(`Watch session ${record.id} (watching, PID ${record.pid})`))
      assert.ok(duplicate.stderr.includes(new Date(record.startedAt).toISOString()))
      const tty = process.getuid && spawnSync('ps', ['-p', String(record.pid), '-o', 'tty='], { encoding: 'utf8' }).stdout?.trim()
      if (tty && tty !== '-' && !tty.includes('?')) assert.ok(duplicate.stderr.includes(`Terminal:    ${tty}\n`))
      else assert.doesNotMatch(duplicate.stderr, /Terminal:/)
      assert.ok(duplicate.stderr.includes(`Site:        ${record.url ?? 'not serving'}`))
      assert.ok(duplicate.stderr.includes(`UI:          ${record.uiUrl ?? 'not serving'}`))
      if (name === 'unserved') assert.equal(record.url, null)
      else {
        assert.equal(record.url, `http://localhost:${record.port}`)
        assert.ok(record.port)
        assert.match((await requestHtml(record.port)).body, new RegExp(`<h1>${name}</h1>`))
      }
    }
    const first = watchers[0]
    assert.ok(first)
    const undiscoverable = cli(join(cwd, 'first'), ['watch'], { ...env, DOMSTACK_SESSION_DIR: join(cwd, 'first', 'src', 'page.html') })
    assert.equal(undiscoverable.status, 1, undiscoverable.stdout + undiscoverable.stderr)
    assert.match(undiscoverable.stderr, /^domstack: Destination is in use[^\n]+\n/)
    assert.doesNotMatch(undiscoverable.stderr, /Watch session /)
    assert.match(undiscoverable.stderr, /Owner: watch, PID \d+, destination/)
    assert.match(undiscoverable.stderr, /domstack-sync claims inspect ([a-f0-9-]+)\n +domstack-sync claims clear \1\n/)
    if (process.getuid) {
      await writeFile(join(cwd, 'first', 'src', 'asset.txt'), 'asset-only edit')
      const delegated = cli(join(cwd, 'first'), ['build'], env)
      assert.equal(delegated.status, 0, delegated.stdout + delegated.stderr)
      assert.match(delegated.stdout, /Watch build queue checked successfully/)
      await until(first, async () => (await outputHtml(join(cwd, 'first', 'public', 'asset.txt'))) === 'asset-only edit', 'independent asset copy')
    }
    await writeFile(join(cwd, 'first', 'src', 'page.html'), '<h1>first changed</h1>')
    await until(first, async () => (await outputHtml(join(cwd, 'first', 'public', 'index.html'))).includes('first changed'), 'first rebuild')
    assert.match(await outputHtml(join(cwd, 'second', 'public', 'index.html')), /<h1>second<\/h1>/)
    assert.deepEqual(await stopCli(first), { code: 0, signal: null }, first.output())
    assert.equal(list().length, 2)
    const second = watchers[1]
    assert.ok(second)
    await writeFile(join(cwd, 'second', 'src', 'page.html'), '<h1>second changed</h1>')
    await until(second, async () => (await outputHtml(join(cwd, 'second', 'public', 'index.html'))).includes('second changed'), 'second rebuild after first watcher stops')
    const missing = cli(cwd, ['sessions', sync.id, '--json'], env)
    assert.equal(missing.status, 1)
    assert.equal(missing.stdout, '')
    assert.match(missing.stderr, /No active watch session/)
  } finally {
    await Promise.all(watchers.map(stopCli))
  }
  assert.deepEqual(list(), [])
})

for (const clean of [true, false]) {
  test(`--replace-watch stops only the matching CLI watcher with clean=${clean}`, { timeout: 30_000, skip: !process.getuid }, async t => {
    const root = await workspace(t)
    const env = { ...process.env, DOMSTACK_SESSION_DIR: join(root, 'registry') }
    const [firstDir, secondDir] = ['first', 'second'].map(name => join(root, name))
    assert.ok(firstDir && secondDir)
    for (const project of [firstDir, secondDir]) {
      await mkdir(join(project, 'src'), { recursive: true })
      await writeFile(join(project, 'src', 'page.html'), '<h1>first build</h1>')
    }
    const first = startCli(firstDir, ['watch', '--no-serve'], env)
    const second = startCli(secondDir, ['watch', '--no-serve'], env)
    try {
      for (const running of [first, second]) {
        await until(running, async () => /Watch session [a-f\d-]+ ready/.test(running.output()), 'watch readiness')
      }
      const stale = join(firstDir, 'public', 'watch-only.txt')
      await writeFile(stale, 'watch artifact')
      const delegated = cli(firstDir, ['build'], env)
      assert.equal(delegated.status, 0, delegated.stdout + delegated.stderr)
      assert.match(delegated.stdout, /Watch build queue checked successfully/)
      assert.equal(await readFile(stale, 'utf8'), 'watch artifact')
      const incompatible = cli(firstDir, ['build', '--no-clean'], env)
      assert.equal(incompatible.status, 1, incompatible.stdout + incompatible.stderr)
      assert.match(incompatible.stderr, /Cannot delegate.*--no-clean/)
      const replacement = cli(firstDir, ['build', '--replace-watch', ...(clean ? [] : ['--no-clean'])], env)
      assert.equal(replacement.status, 0, replacement.stdout + replacement.stderr)
      assert.match(replacement.stdout, /Stopping active watch session/)
      assert.match(replacement.stdout, /Build Success!/)
      assert.deepEqual(await first.closed, { code: 0, signal: null }, first.output())
      assert.equal(second.exited(), false)
      assert.equal(await outputHtml(stale), clean ? '' : 'watch artifact')
      assert.match(await outputHtml(join(firstDir, 'public', 'index.html')), /first build/)
      await writeFile(join(secondDir, 'src', 'page.html'), '<h1>second still watching</h1>')
      await until(second, async () => (await outputHtml(join(secondDir, 'public', 'index.html'))).includes('second still watching'), 'second watcher rebuild')
    } finally {
      await Promise.all([stopCli(first), stopCli(second)])
    }
  })
}

test('--replace-watch is an ordinary one-shot build when unclaimed', async t => {
  const cwd = await workspace(t)
  await mkdir(join(cwd, 'src'))
  await mkdir(join(cwd, 'public'))
  await writeFile(join(cwd, 'src', 'page.html'), '<h1>One-shot</h1>')
  await writeFile(join(cwd, 'public', 'keep.txt'), 'keep')
  const result = cli(cwd, ['build', '--replace-watch'])
  assert.equal(result.status, 0, result.stdout + result.stderr)
  assert.doesNotMatch(result.stdout, /Stopping active watch session/)
  await assert.rejects(readFile(join(cwd, 'public', 'keep.txt')), { code: 'ENOENT' })
})

test('--no-clean preserves destination contents for explicit and legacy builds', async t => {
  const cwd = await workspace(t)
  await mkdir(join(cwd, 'src'))
  await mkdir(join(cwd, 'public'))
  await writeFile(join(cwd, 'src', 'page.html'), '<h1>Preserved</h1>')
  await writeFile(join(cwd, 'public', '.keep'), 'keep')
  for (const args of [['build', '--no-clean'], ['--no-clean'], ['build', '--replace-watch', '--no-clean']]) {
    const result = cli(cwd, args)
    assert.equal(result.status, 0, result.stdout + result.stderr)
    assert.equal(await readFile(join(cwd, 'public', '.keep'), 'utf8'), 'keep')
    assert.match(await outputHtml(join(cwd, 'public', 'index.html')), /Preserved/)
  }
})

test('watch --no-serve rebuilds and cleans up on SIGTERM', { timeout: 30_000 }, async t => {
  const cwd = await workspace(t)
  await mkdir(join(cwd, 'src'))
  const source = join(cwd, 'src', 'page.html')
  const output = join(cwd, 'public', 'index.html')
  await writeFile(source, '<h1>Before watch edit</h1>')
  const running = startCli(cwd, ['watch', '--no-serve'])
  try {
    await until(running, async () => (await outputHtml(output)).includes('Before watch edit'), 'initial watch build')
    await writeFile(source, '<h1>After watch edit</h1>')
    await until(running, async () => (await outputHtml(output)).includes('After watch edit'), 'watch rebuild')
    assert.doesNotMatch(running.output(), /https?:\/\/(?:localhost|127\.0\.0\.1):|\[domstack-sync\]/)
    assert.deepEqual(await stopCli(running), { code: 0, signal: null }, running.output())
    assert.match(running.output(), /Watching stopped/)
    assert.match(running.output(), /page.html:/, 'watch prints the initial build tree without --verbose')
  } finally {
    await stopCli(running)
  }
})

test('watch --no-serve releases its destination claim on SIGHUP and repeat SIGINT', { timeout: 30_000, skip: process.platform === 'win32' }, async t => {
  for (const signals of /** @type {const} */ ([['SIGHUP'], ['SIGINT', 'SIGINT']])) {
    const cwd = await workspace(t)
    await mkdir(join(cwd, 'src'))
    const source = join(cwd, 'src', 'page.html')
    const output = join(cwd, 'public', 'index.html')
    await writeFile(source, '<h1>Signal cleanup fixture</h1>')
    const running = startCli(cwd, ['watch', '--no-serve'])
    try {
      await until(running, async () => (await outputHtml(output)).includes('Signal cleanup fixture'), 'initial watch build')
      for (const signal of signals) running.child.kill(signal)
      assert.deepEqual(await running.closed, { code: 0, signal: null }, running.output())
      assert.match(running.output(), /Watching stopped/)
      const nextBuild = cli(cwd, ['build'])
      assert.equal(nextBuild.status, 0, nextBuild.stdout + nextBuild.stderr)
    } finally {
      await stopCli(running)
    }
  }
})

test('serve builds once, serves production HTML on the requested port, and cleans up on SIGTERM', { timeout: 30_000 }, async t => {
  const cwd = await workspace(t)
  await mkdir(join(cwd, 'src'))
  const source = join(cwd, 'src', 'page.html')
  const output = join(cwd, 'public', 'index.html')
  await writeFile(source, '<h1>Production serve fixture</h1>')
  const port = await availablePort()
  const running = startCli(cwd, ['serve', '--port', String(port)])
  try {
    // The sync server briefly binds a TCP port probe during startup; HTTP
    // requests to that probe can reset before the real server is listening.
    await until(running, async () => running.output().includes('Serving public without watching.'), 'serve readiness message')
    const html = await readFile(output, 'utf8')
    assert.match(html, /<h1>Production serve fixture<\/h1>/)
    assert.deepEqual(await requestHtml(port), { status: 200, body: html }, 'production responses must not inject live reload')
    await writeFile(source, '<h1>Source changed after serving</h1>')
    // Give an accidental watcher time to rebuild; serve must preserve its one-shot output.
    await delay(750)
    assert.equal(await readFile(output, 'utf8'), html)
    assert.deepEqual(await requestHtml(port), { status: 200, body: html })
    assert.deepEqual(await stopCli(running), { code: 0, signal: null }, running.output())
    assert.match(running.output(), /page.html:/, 'serve prints the build tree without --verbose')
    assert.equal(await availablePort(port), port, 'SIGTERM releases the listening port')
  } finally {
    await stopCli(running)
  }
})
