import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'

const exec = promisify(execFile)

/** @param {string} command */
function terminalApp (command) {
  const bundle = /(?:^|\/)(Terminal|Rex|Zed)\.app\/Contents\//i.exec(command)
  switch ((bundle?.[1] ?? basename(command)).toLowerCase()) {
    case 'terminal': return 'Terminal.app'
    case 'rex': return 'Rex'
    case 'zed':
    case 'zed-editor': return 'Zed'
    default: return null
  }
}

/** @param {string} snapshot @param {number} pid */
export function describeProcessTree (snapshot, pid) {
  /** @type {Map<number, { pid: number, ppid: number, tty: string, command: string }>} */
  const processes = new Map()
  for (const line of snapshot.split('\n')) {
    const [, id, parent, tty, command] = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line) ?? []
    if (!id || !parent || !tty || !command) continue
    processes.set(Number(id), { pid: Number(id), ppid: Number(parent), tty, command })
  }
  const watcher = processes.get(pid)
  if (!watcher) return null

  const tty = watcher.tty === '-' || watcher.tty.includes('?') ? null : watcher.tty
  const parent = processes.get(watcher.ppid)
  // A terminal app can be several levels above the watcher (e.g. shell → npm → node).
  const seen = new Set([pid])
  let host = null
  for (let ancestor = tty ? parent : undefined; ancestor && !seen.has(ancestor.pid); ancestor = processes.get(ancestor.ppid)) {
    seen.add(ancestor.pid)
    const name = terminalApp(ancestor.command)
    if (name) {
      host = `${name} (PID ${ancestor.pid})`
      break
    }
  }
  return { tty, parent: parent ? `${basename(parent.command)} (PID ${parent.pid})` : null, host }
}

/** @param {number} pid */
export async function inspectProcess (pid) {
  if (!process.getuid) return null
  try {
    const { stdout } = await exec('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'ppid=', '-o', 'tty=', '-o', 'comm='], { timeout: 500 })
    return describeProcessTree(stdout, pid)
  } catch {
    return null
  }
}
