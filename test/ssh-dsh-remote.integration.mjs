import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RemotePyLspManager, createFetchHandler } from '../lib/index.js'

function findPos(text, needle) {
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const col = lines[i].indexOf(needle)
    if (col !== -1) return { line: i, character: col + 1 }
  }
  throw new Error(`Could not locate "${needle}"`)
}

async function post(handler, body) {
  const res = await handler(new Request('http://127.0.0.1/api/py-nav', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }))
  const data = await res.json()
  assert.equal(res.status, 200, `Expected 200 for ${body.action}, got ${res.status}: ${JSON.stringify(data)}`)
  return data
}

async function main() {
  console.log('=== Part 1: Direct SSH transport (Windows -> ssh wsl-ubuntu -> ty) ===')
  const sshMgr = new RemotePyLspManager(
    {
      transport: 'ssh',
      wslDistro: 'Ubuntu',
      sshTarget: 'wsl-ubuntu',
      remoteRoot: '/home/grizz/py-lsp-demo',
      server: 'auto',
    },
    (level, msg) => console.log(`[ssh:${level}] ${msg}`),
  )
  const sshHandler = createFetchHandler(sshMgr)

  try {
    const files = await post(sshHandler, { action: 'files' })
    assert.ok(files.entries.some((e) => e.name === 'pyproject.toml'), 'Expected pyproject.toml over SSH')
    console.log('1) SSH listFiles OK:', files.entries.map((e) => e.name).join(', '))

    const mainFile = await post(sshHandler, { action: 'read', path: 'src/demo/main.py' })
    assert.ok(mainFile.text.includes('find_by_priority'), 'Expected main.py content over SSH')

    const def = await post(sshHandler, {
      action: 'definition',
      path: 'src/demo/main.py',
      position: findPos(mainFile.text, 'find_by_priority('),
    })
    assert.equal(def.locations[0].relativePath, 'src/demo/services.py')
    assert.equal(def.locations[0].range.start.line, 14)
    console.log('2) SSH cross-file Go to Definition OK:', `${def.locations[0].relativePath}:${def.locations[0].range.start.line + 1}`)

    const modelsFile = await post(sshHandler, { action: 'read', path: 'src/demo/models.py' })
    const refs = await post(sshHandler, {
      action: 'references',
      path: 'src/demo/models.py',
      position: findPos(modelsFile.text, 'TaskItem:'),
    })
    assert.ok(refs.locations.length >= 6, `Expected >=6 references over SSH, got ${refs.locations.length}`)
    console.log('3) SSH cross-file Find References OK:', refs.locations.length, 'references')

    const hover = await post(sshHandler, {
      action: 'hover',
      path: 'src/demo/main.py',
      position: findPos(mainFile.text, 'find_by_priority('),
    })
    assert.ok(hover.hover && hover.hover.contents.join('\n').includes('list[TaskItem]'))
    console.log('4) SSH Hover OK:', hover.hover.contents[0].replace(/\s+/g, ' ').slice(0, 100))
  } finally {
    sshMgr.dispose()
  }

  console.log('\n=== Part 2: Zero-config dsh-remote mirror (.dsh-remote-meta.json) auto-binding ===')
  const fakeMirror = join(tmpdir(), `dsh-remote-mirror-test-${Date.now()}`, '127.0.0.1-grizz-2222', 'py-lsp-demo')
  mkdirSync(join(fakeMirror, 'src', 'demo'), { recursive: true })
  writeFileSync(
    join(fakeMirror, '.dsh-remote-meta.json'),
    JSON.stringify({
      host: '127.0.0.1',
      port: 2222,
      username: 'grizz',
      alias: 'wsl-ubuntu',
      remotePath: '/home/grizz/py-lsp-demo',
    }, null, 2),
    'utf8',
  )

  // Start manager with EMPTY config — should auto-bind from .dsh-remote-meta.json!
  const autoMgr = new RemotePyLspManager(
    {
      transport: 'wsl',
      wslDistro: 'Ubuntu',
      sshTarget: '',
      remoteRoot: '',
      server: 'auto',
    },
    (level, msg) => console.log(`[mirror:${level}] ${msg}`),
  )
  const autoHandler = createFetchHandler(autoMgr)

  try {
    const mirrorMain = join(fakeMirror, 'src', 'demo', 'main.py')
    const readRes = await post(autoHandler, { action: 'read', path: mirrorMain })
    assert.equal(readRes.remotePath, '/home/grizz/py-lsp-demo/src/demo/main.py')

    const defRes = await post(autoHandler, {
      action: 'definition',
      path: mirrorMain,
      position: findPos(readRes.text, 'find_by_priority('),
    })
    assert.equal(defRes.locations[0].relativePath, 'src/demo/services.py')
    const status = await post(autoHandler, { action: 'status' })
    assert.equal(status.transport, 'ssh')
    assert.equal(status.targetLabel, 'SSH:wsl-ubuntu')
    assert.equal(status.remoteRoot, '/home/grizz/py-lsp-demo')
    console.log('5) dsh-remote mirror auto-binding OK:', status.targetLabel, '->', `${defRes.locations[0].relativePath}:${defRes.locations[0].range.start.line + 1}`)
  } finally {
    autoMgr.dispose()
    rmSync(join(fakeMirror, '..', '..'), { recursive: true, force: true })
  }

  console.log('\nALL SSH + DSH-REMOTE MIRROR INTEGRATION TESTS PASSED!')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
