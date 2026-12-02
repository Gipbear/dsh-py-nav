import assert from 'node:assert/strict'
import {
  RemotePyLspManager,
  applyIndexUrlToInstallCommand,
  buildRecommendedInstall,
  extractHttpUntrustedHost,
  formatMissingLspError,
  parseDirectServerSpec,
} from '../lib/index.js'

console.log('=== 1. Unit tests: extractHttpUntrustedHost ===')
assert.equal(
  extractHttpUntrustedHost(
    'http://pypi.corp.example.com/artifactory/pypi/simple/',
    '',
  ),
  'pypi.corp.example.com',
)
assert.equal(
  extractHttpUntrustedHost(
    'http://pypi.corp.example.com/artifactory/pypi/simple/',
    'pypi.corp.example.com',
  ),
  undefined,
)
assert.equal(
  extractHttpUntrustedHost('https://pypi.org/simple/', ''),
  undefined,
)
console.log('  OK')

console.log('=== 2. Unit tests: buildRecommendedInstall ===')
{
  const rec = buildRecommendedInstall(
    'auto',
    { uv: null, pip: '/usr/bin/pip', pip3: '/usr/bin/pip3', python3: '/usr/bin/python3', pipx: null, npm: null, node: null },
    'pypi.corp.example.com',
  )
  assert.equal(rec.command, 'pip3 install --user --trusted-host pypi.corp.example.com ty')
  assert.match(rec.reason || '', /--trusted-host/)
}
{
  const rec = buildRecommendedInstall(
    'auto',
    { uv: '/home/u/.local/bin/uv', pip: '/usr/bin/pip', pip3: null, python3: '/usr/bin/python3', pipx: null, npm: null, node: null },
    undefined,
  )
  assert.equal(rec.command, 'uv tool install ty')
}
{
  const rec = buildRecommendedInstall(
    'auto',
    { uv: null, pip: null, pip3: null, python3: '/usr/bin/python3', pipx: null, npm: null, node: null },
    'mirror.internal',
  )
  assert.equal(rec.command, 'python3 -m pip install --user --trusted-host mirror.internal ty')
}
{
  const rec = buildRecommendedInstall(
    'auto',
    { uv: null, pip: null, pip3: null, python3: null, pipx: null, npm: '/usr/bin/npm', node: '/usr/bin/node' },
    undefined,
  )
  assert.equal(rec.command, 'npm install -g pyright')
}
console.log('  OK')

console.log('=== 3. Unit tests: parseDirectServerSpec ===')
{
  const s1 = parseDirectServerSpec('/opt/tools/bin/ty')
  assert.equal(s1.serverName, 'ty')
  assert.equal(s1.command, "'/opt/tools/bin/ty' server")

  const s2 = parseDirectServerSpec('~/.local/bin/ty')
  assert.equal(s2.serverName, 'ty')
  assert.equal(s2.command, '"$HOME/"\'.local/bin/ty\' server')

  const s3 = parseDirectServerSpec('/usr/local/bin/basedpyright-langserver')
  assert.equal(s3.serverName, 'basedpyright-langserver')
  assert.equal(s3.command, "'/usr/local/bin/basedpyright-langserver' --stdio")

  const s4 = parseDirectServerSpec('/opt/bin/ty server --verbose')
  assert.equal(s4.command, '/opt/bin/ty server --verbose')
}
console.log('  OK')

console.log('=== 4. Unit tests: formatMissingLspError ===')
{
  const msg = formatMissingLspError(
    {
      targetLabel: 'SSH:192.0.2.10',
      remoteRoot: '/home/dev/app',
      pathEnv: '/home/dev/.local/bin:/usr/bin',
      candidates: [
        { name: 'ty', path: null },
        { name: 'basedpyright-langserver', path: null },
        { name: 'pyright-langserver', path: null },
      ],
      tools: { uv: null, pip: '/usr/bin/pip', pip3: '/usr/bin/pip3', python3: '/usr/bin/python3', pipx: null, npm: null, node: null },
      pipIndexUrl: 'http://pypi.corp.example.com/artifactory/pypi/simple/',
      inferredTrustedHost: 'pypi.corp.example.com',
      recommendedInstallCommand: 'pip3 install --user --trusted-host pypi.corp.example.com ty',
      recommendedInstallReason: 'uv not installed; using pip3 --user',
    },
    'auto',
  )
  assert.match(msg, /SSH:192\.0\.2\.10/)
  assert.match(msg, /--trusted-host pypi\.corp\.example\.com/)
  assert.match(msg, /Probed: ty=MISSING/)
  assert.match(msg, /Tools: uv=MISSING, pip3=\/usr\/bin\/pip3/)
  assert.match(msg, /PATH: \/home\/dev\/\.local\/bin:\/usr\/bin/)
}
console.log('  OK')

console.log('=== 4b. Unit tests: applyIndexUrlToInstallCommand (PyPI mirrors + security) ===')
{
  // System default leaves command untouched
  assert.equal(
    applyIndexUrlToInstallCommand('pip3 install --user --trusted-host corp.example.com ty', ''),
    'pip3 install --user --trusted-host corp.example.com ty',
  )
  // Switching to TUNA (HTTPS) overrides pip mirror and strips old http trusted-host
  assert.equal(
    applyIndexUrlToInstallCommand(
      'pip3 install --user --trusted-host corp.example.com ty',
      'https://pypi.tuna.tsinghua.edu.cn/simple',
    ),
    'pip3 install -i https://pypi.tuna.tsinghua.edu.cn/simple --user ty',
  )
  // Switching uv to TUNA uses --default-index
  assert.equal(
    applyIndexUrlToInstallCommand('uv tool install ty', 'https://pypi.tuna.tsinghua.edu.cn/simple'),
    'uv tool install --default-index https://pypi.tuna.tsinghua.edu.cn/simple ty',
  )
  // Custom http:// mirror auto-adds --allow-insecure-host for uv and --trusted-host for pip
  assert.equal(
    applyIndexUrlToInstallCommand('uv tool install ty', 'http://mirror.example.com/simple'),
    'uv tool install --default-index http://mirror.example.com/simple --allow-insecure-host mirror.example.com ty',
  )
  assert.equal(
    applyIndexUrlToInstallCommand('python3 -m pip install --user ty', 'http://mirror.example.com/simple'),
    'python3 -m pip install -i http://mirror.example.com/simple --trusted-host mirror.example.com --user ty',
  )
  // Rejects shell injection / invalid protocol
  assert.throws(() => applyIndexUrlToInstallCommand('uv tool install ty', 'https://pypi.org/simple; rm -rf /'))
  assert.throws(() => applyIndexUrlToInstallCommand('uv tool install ty', 'file:///etc/passwd'))
}
console.log('  OK')

console.log('=== 5. Live WSL/SSH probe + direct-path server tests ===')
{
  const mgr = new RemotePyLspManager({
    transport: 'ssh',
    wslDistro: 'Ubuntu',
    sshTarget: 'wsl-ubuntu',
    remoteRoot: '/home/grizz/py-lsp-demo',
    server: 'auto',
  })
  const report = await mgr.probe()
  assert.ok(report.pathEnv.includes('.local/bin'), 'PATH should include ~/.local/bin')
  assert.ok(report.candidates.length >= 6, 'Should include probed candidates')
  assert.ok(report.resolved?.serverName === 'ty', `Expected resolved ty, got ${JSON.stringify(report.resolved)}`)
  console.log('  Live SSH probe OK:', report.resolved, 'tools:', report.tools)

  // Direct absolute path in server field
  const directMgr = new RemotePyLspManager({
    transport: 'ssh',
    wslDistro: 'Ubuntu',
    sshTarget: 'wsl-ubuntu',
    remoteRoot: '/home/grizz/py-lsp-demo',
    server: '~/.local/bin/ty',
  })
  const directReport = await directMgr.probe()
  assert.equal(directReport.resolved?.serverName, 'ty')
  assert.equal(directReport.resolved?.command, '"$HOME/"\'.local/bin/ty\' server')
  await directMgr.ensureStarted()
  assert.equal(directMgr.getStatus().state, 'ready')
  directMgr.dispose()
  console.log('  Direct server path (~/.local/bin/ty) launch OK')

  // Missing direct path populates structured probeReport in status
  const missingMgr = new RemotePyLspManager({
    transport: 'ssh',
    wslDistro: 'Ubuntu',
    sshTarget: 'wsl-ubuntu',
    remoteRoot: '/home/grizz/py-lsp-demo',
    server: '/nonexistent/bin/ty',
  })
  let caught = ''
  try {
    await missingMgr.ensureStarted()
  } catch (err) {
    caught = err instanceof Error ? err.message : String(err)
  }
  assert.match(caught, /Probed: \/nonexistent\/bin\/ty=MISSING/)
  assert.match(caught, /PATH:/)
  assert.ok(missingMgr.getStatus().probeReport?.pathEnv, 'status.probeReport should be populated on error')
  missingMgr.dispose()
  console.log('  Missing LSP rich diagnostics OK')
}

console.log('\nALL PROBE & INSTALL TESTS PASSED!')
