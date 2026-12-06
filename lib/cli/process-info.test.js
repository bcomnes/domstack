import assert from 'node:assert/strict'
import { test } from 'node:test'
import { describeProcessTree } from './process-info.js'

for (const [command, app] of [
  ['/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal', 'Terminal.app'],
  ['/Applications/Rex.app/Contents/MacOS/Rex', 'Rex'],
  ['/Applications/Zed Preview.app/Contents/MacOS/zed', 'Zed'],
]) {
  test(`recognizes ${app} behind npm and a shell`, () => {
    const snapshot = `
      42   36 ttys003 /opt/homebrew/bin/node
      36   32 ttys003 npm
      32   24 ttys003 -zsh
      24    1 ??      ${command}
    `
    assert.deepEqual(describeProcessTree(snapshot, 42), {
      tty: 'ttys003', parent: 'npm (PID 36)', host: `${app} (PID 24)`,
    })
  })
}

test('reports the parent without assuming a terminal host', () => {
  assert.deepEqual(describeProcessTree('42 36 pts/2 node\n36 1 pts/2 bash', 42), {
    tty: 'pts/2', parent: 'bash (PID 36)', host: null,
  })
  assert.deepEqual(describeProcessTree('42 36 ? node\n36 1 ? zed', 42), {
    tty: null, parent: 'zed (PID 36)', host: null,
  })
  assert.deepEqual(describeProcessTree('42 36 pts/2 node', 42), {
    tty: 'pts/2', parent: null, host: null,
  })
  assert.equal(describeProcessTree('', 42), null)
})
