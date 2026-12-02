import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createApiHandler, RemotePyLspManager } from '../lib/index.js'

const config = {
  transport: 'wsl',
  wslDistro: 'Ubuntu',
  sshTarget: '',
  remoteRoot: '/home/grizz/py-lsp-demo',
  server: 'auto',
}

const manager = new RemotePyLspManager(config, (level, msg) => {
  console.log(`[${level}] ${msg}`)
})

const handler = createApiHandler(manager)
const server = createServer((req, res) => {
  void handler(req, res)
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const addr = server.address()
const baseUrl = `http://127.0.0.1:${addr.port}/api/py-nav`

async function api(path, options = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers ?? {}),
    },
  })
  const data = await res.json()
  assert.equal(res.status, 200, `Expected 200 for ${path}, got ${res.status}: ${JSON.stringify(data)}`)
  return data
}

try {
  console.log('1) Listing remote WSL directory...')
  const listing = await api('/files')
  assert.ok(listing.entries.some((e) => e.name === 'pyproject.toml'), 'pyproject.toml should exist')
  assert.ok(listing.entries.some((e) => e.name === 'src'), 'src dir should exist')
  console.log('   OK:', listing.entries.map((e) => e.name).join(', '))

  console.log('2) Reading remote file via UNC WSL path mapping...')
  const uncMain = '\\\\wsl$\\Ubuntu\\home\\grizz\\py-lsp-demo\\src\\demo\\main.py'
  const readRes = await api(`/read?path=${encodeURIComponent(uncMain)}`)
  assert.equal(readRes.remotePath, '/home/grizz/py-lsp-demo/src/demo/main.py')
  assert.equal(readRes.relativePath, 'src/demo/main.py')
  assert.equal(readRes.external, false)
  assert.ok(readRes.text.includes('bootstrap_registry'))
  console.log('   OK: mapped UNC ->', readRes.remotePath, `(${readRes.size} bytes)`)

  const mainLines = readRes.text.split(/\r?\n/)
  const findPos = (lines, needle) => {
    for (let i = 0; i < lines.length; i++) {
      const col = lines[i].indexOf(needle)
      if (col !== -1) return { line: i, character: col + 1 }
    }
    throw new Error(`Could not locate "${needle}"`)
  }

  console.log('3) Cross-file Go to Definition: main.py -> TaskRegistry.find_by_priority in services.py...')
  const posFindByPriority = findPos(mainLines, 'find_by_priority(')
  const defRes = await api('/definition', {
    method: 'POST',
    body: JSON.stringify({ path: uncMain, position: posFindByPriority }),
  })
  assert.ok(defRes.locations.length >= 1, 'Expected at least 1 definition location')
  assert.ok(
    defRes.locations[0].remotePath.endsWith('/src/demo/services.py'),
    `Expected services.py, got ${defRes.locations[0].remotePath}`,
  )
  console.log(
    '   OK: jumped to',
    `${defRes.locations[0].relativePath}:${defRes.locations[0].range.start.line + 1}:${defRes.locations[0].range.start.character + 1}`,
  )

  console.log('4) Cross-file Go to Definition: main.py -> TaskItem.summarize in models.py...')
  const posSummarize = findPos(mainLines, 'summarize()')
  const defSum = await api('/definition', {
    method: 'POST',
    body: JSON.stringify({ path: 'src/demo/main.py', position: posSummarize }),
  })
  assert.ok(defSum.locations.length >= 1, 'Expected definition for summarize()')
  assert.ok(defSum.locations[0].remotePath.endsWith('/src/demo/models.py'))
  console.log(
    '   OK: jumped to',
    `${defSum.locations[0].relativePath}:${defSum.locations[0].range.start.line + 1}`,
  )

  console.log('5) External .venv/site-packages Go to Definition: models.py -> Self in typing_extensions...')
  const modelsFile = await api(`/read?path=${encodeURIComponent('src/demo/models.py')}`)
  const modelsLines = modelsFile.text.split(/\r?\n/)
  const posSelf = findPos(modelsLines, '-> Self')
  const defSelf = await api('/definition', {
    method: 'POST',
    body: JSON.stringify({
      path: 'src/demo/models.py',
      position: { line: posSelf.line, character: posSelf.character + 3 },
    }),
  })
  assert.ok(defSelf.locations.length >= 1, 'Expected definition for typing_extensions.Self')
  console.log(
    '   OK: jumped to external:',
    defSelf.locations[0].remotePath,
    `line ${defSelf.locations[0].range.start.line + 1}`,
    `(external=${defSelf.locations[0].external})`,
  )
  // Verify we can read the external file too
  const extRead = await api(`/read?path=${encodeURIComponent(defSelf.locations[0].remotePath)}`)
  assert.ok(extRead.text.length > 50, 'External library file should be readable')

  console.log('6) Cross-file Find References (Shift+F12) for TaskItem...')
  const posTaskItem = findPos(modelsLines, 'class TaskItem:')
  const refsRes = await api('/references', {
    method: 'POST',
    body: JSON.stringify({
      path: 'src/demo/models.py',
      position: { line: posTaskItem.line, character: posTaskItem.character + 6 },
      includeDeclaration: true,
    }),
  })
  assert.ok(refsRes.locations.length >= 4, `Expected >=4 references across files, got ${refsRes.locations.length}`)
  const refFiles = new Set(refsRes.locations.map((l) => l.relativePath))
  assert.ok(refFiles.has('src/demo/models.py'), 'Should include models.py')
  assert.ok(refFiles.has('src/demo/services.py'), 'Should include services.py')
  assert.ok(refFiles.has('src/demo/main.py'), 'Should include main.py')
  console.log(`   OK: found ${refsRes.locations.length} references across ${[...refFiles].join(', ')}`)
  for (const r of refsRes.locations.slice(0, 5)) {
    console.log(`       - ${r.relativePath}:${r.range.start.line + 1} | ${r.preview ?? ''}`)
  }

  console.log('7) Hover docstring & type info on find_by_priority...')
  const hoverRes = await api('/hover', {
    method: 'POST',
    body: JSON.stringify({ path: 'src/demo/main.py', position: posFindByPriority }),
  })
  assert.ok(hoverRes.hover && hoverRes.hover.contents.length > 0, 'Expected hover content')
  console.log('   OK:', hoverRes.hover.contents.join(' ').replace(/\s+/g, ' ').slice(0, 140))

  console.log('8) Document Symbols on models.py...')
  const symRes = await api('/symbols', {
    method: 'POST',
    body: JSON.stringify({ path: 'src/demo/models.py' }),
  })
  assert.ok(symRes.symbols.some((s) => s.name === 'TaskItem'), 'Should contain TaskItem symbol')
  console.log('   OK:', symRes.symbols.map((s) => s.name).join(', '))

  console.log('9) Status snapshot check...')
  const status = await api('/status')
  assert.equal(status.state, 'ready')
  console.log(
    `   OK: state=${status.state}, target=${status.targetLabel}, engine=${status.resolvedServer}, latency=${status.lastLatencyMs}ms`,
  )

  console.log('\nALL WSL PYTHON LSP INTEGRATION TESTS PASSED!')
} finally {
  manager.dispose()
  server.close()
}
