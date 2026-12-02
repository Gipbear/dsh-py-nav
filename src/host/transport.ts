import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFile, readdir, stat } from 'node:fs/promises'
import { dirname as pathDirname, join as pathJoin, posix as pathPosix, resolve as pathResolve } from 'node:path'
import type {
  LspProbeCandidate,
  LspProbeReport,
  RemoteFileEntry,
  RemotePyLspConfig,
  RemoteReadResult,
} from '../shared/protocol.ts'

/** Quote a string safely for POSIX single-quoted bash arguments. */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function formatTargetLabel(config: RemotePyLspConfig): string {
  if (config.transport === 'wsl') return `WSL:${config.wslDistro || 'Ubuntu'}`
  if (config.transport === 'ssh') return `SSH:${config.sshTarget || '(unconfigured)'}`
  return 'Local'
}

/**
 * Convert a remote POSIX absolute path into a proper RFC8089 file:// URI.
 */
export function posixPathToUri(posixPath: string): string {
  const normalized = posixPath.startsWith('/') ? posixPath : `/${posixPath}`
  const encoded = normalized
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/')
  return `file://${encoded}`
}

/**
 * Convert a file:// URI returned by a Linux/WSL LSP back into a POSIX path.
 */
export function uriToPosixPath(uri: string): string {
  if (!uri.startsWith('file://')) return uri
  const parsed = new URL(uri)
  return decodeURIComponent(parsed.pathname)
}

/**
 * Map a path arriving from DSH (Windows UNC `\\wsl$\Ubuntu\...`, `\\wsl.localhost\Ubuntu\...`,
 * Windows mapped `localRoot`, relative path, or POSIX path) into a remote POSIX absolute path.
 */
export function mapToRemotePosixPath(inputPath: string, config: RemotePyLspConfig): string {
  const raw = inputPath.trim()
  if (!raw) return config.remoteRoot || '/'

  // 1. WSL UNC path: \\wsl$\Ubuntu\home\... or \\wsl.localhost\Ubuntu\home\...
  const uncMatch = /^(?:\\\\|\/\/)(?:wsl\$|wsl\.localhost)[\\/][^\\/]+([\\/].*)$/i.exec(raw)
  if (uncMatch) {
    return uncMatch[1].replace(/\\/g, '/')
  }

  // 2. Explicit localRoot -> remoteRoot mapping (e.g., Windows mirror folder synced to Linux server)
  if (config.localRoot && config.remoteRoot) {
    const normInput = raw.replace(/\\/g, '/')
    const normLocal = config.localRoot.replace(/\\/g, '/').replace(/\/+$/, '')
    const cmpInput = process.platform === 'win32' ? normInput.toLowerCase() : normInput
    const cmpLocal = process.platform === 'win32' ? normLocal.toLowerCase() : normLocal
    if (cmpInput === cmpLocal) return config.remoteRoot
    if (cmpInput.startsWith(`${cmpLocal}/`)) {
      return `${config.remoteRoot}${normInput.slice(normLocal.length)}`
    }
  }

  // 3. Windows drive path inside WSL: e.g. D:\workspace\foo -> /mnt/d/workspace/foo
  const winDrive = /^([A-Za-z]):[\\/](.*)$/.exec(raw)
  if (winDrive && config.transport === 'wsl') {
    const drive = winDrive[1].toLowerCase()
    const rest = winDrive[2].replace(/\\/g, '/')
    return `/mnt/${drive}/${rest}`
  }

  // 4. Already a POSIX absolute path
  if (raw.startsWith('/')) {
    return pathPosix.normalize(raw)
  }

  // 5. Relative path -> join with remoteRoot
  const rel = raw.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  if (config.remoteRoot) {
    return pathPosix.normalize(`${config.remoteRoot}/${rel}`)
  }
  return `/${rel}`
}

/**
 * Compute relative path if remotePath is inside config.remoteRoot.
 */
export function computeRelativePath(remotePath: string, remoteRoot: string): { relativePath?: string; external: boolean } {
  const cleanRoot = remoteRoot.replace(/\/+$/, '')
  if (!cleanRoot) return { external: false }
  if (remotePath === cleanRoot) return { relativePath: '', external: false }
  if (remotePath.startsWith(`${cleanRoot}/`)) {
    return { relativePath: remotePath.slice(cleanRoot.length + 1), external: false }
  }
  return { external: true }
}

const PROJECT_ROOT_MARKERS = ['pyproject.toml', 'pyrightconfig.json', 'ty.toml', 'setup.py', 'setup.cfg', '.venv', '.git']

/**
 * When running locally on Linux/WSL (e.g. inside a remote DSH host),
 * automatically walk up from an opened Python file to locate the nearest Python project root.
 */
export function discoverLocalProjectRoot(filePath: string): string | undefined {
  let dir = pathDirname(pathResolve(filePath))
  for (let depth = 0; depth < 24; depth++) {
    for (const marker of PROJECT_ROOT_MARKERS) {
      if (existsSync(pathPosix.join(dir, marker))) {
        return dir
      }
    }
    const parent = pathDirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return pathDirname(pathResolve(filePath))
}

export interface DshRemoteMirrorBinding {
  mirrorDir: string
  sshTarget: string
  sshPort?: number
  remoteRoot: string
  remotePath: string
}

/**
 * Interoperate with `@flymysql`'s `dsh-remote` plugin:
 * When a local path lies inside a `dsh-remote` workspace mirror
 * (`$DSH_HOME/remote-workspaces/<host>-<user>-<port>/<name>/...`),
 * read its `.dsh-remote-meta.json` to automatically derive the SSH target and remote root.
 */
export function resolveDshRemoteMirror(inputPath: string): DshRemoteMirrorBinding | undefined {
  const raw = inputPath.trim()
  if (!raw || raw.startsWith('/')) return undefined
  let dir = pathDirname(pathResolve(raw))
  for (let depth = 0; depth < 24; depth++) {
    const metaPath = pathJoin(dir, '.dsh-remote-meta.json')
    if (existsSync(metaPath)) {
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
          host?: string
          port?: number
          username?: string
          remotePath?: string
          alias?: string
        }
        if (meta && (meta.alias || meta.host) && meta.remotePath) {
          const alias = (meta.alias || '').trim()
          const host = (meta.host || '').trim()
          const user = (meta.username || '').trim()
          const port = Number(meta.port) || 22
          const sshTarget = alias || (user ? `${user}@${host}` : host)
          const remoteRoot = String(meta.remotePath).replace(/\/+$/, '')
          const absFile = pathResolve(raw).replace(/\\/g, '/')
          const absMirror = dir.replace(/\\/g, '/').replace(/\/+$/, '')
          const rel = absFile.slice(absMirror.length).replace(/^\/+/, '')
          const remotePath = rel ? `${remoteRoot}/${rel}` : remoteRoot
          return {
            mirrorDir: dir,
            sshTarget,
            ...(alias ? {} : { sshPort: port }),
            remoteRoot,
            remotePath,
          }
        }
      } catch {
        return undefined
      }
    }
    const parent = pathDirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

/**
 * Resolve a remote POSIX path (e.g. `/home/grizz/workspace/opencode-clean-arch/tests/python/test_scripts.py`)
 * against `$DSH_HOME/remote-workspaces/<host>-<user>-<port>/<name>/.dsh-remote-meta.json`.
 * Picks the deepest matching `remotePath` so multi-repo `dsh-remote` setups auto-switch seamlessly.
 */
export function resolveDshRemoteByPosixPath(posixPath: string): DshRemoteMirrorBinding | undefined {
  const cleanPath = pathPosix.normalize(posixPath.trim())
  if (!cleanPath.startsWith('/')) return undefined

  const dshHome = process.env.DSH_HOME || pathJoin(homedir(), '.dsh')
  const mirrorsRoot = pathJoin(dshHome, 'remote-workspaces')
  if (!existsSync(mirrorsRoot)) return undefined

  let best: DshRemoteMirrorBinding | undefined
  let bestLen = -1

  let hostDirs: string[]
  try {
    hostDirs = readdirSync(mirrorsRoot)
  } catch {
    return undefined
  }

  for (const hostDir of hostDirs) {
    const hostPath = pathJoin(mirrorsRoot, hostDir)
    try {
      if (!statSync(hostPath).isDirectory()) continue
    } catch {
      continue
    }
    let projectDirs: string[]
    try {
      projectDirs = readdirSync(hostPath)
    } catch {
      continue
    }
    for (const projDir of projectDirs) {
      const mirrorDir = pathJoin(hostPath, projDir)
      const metaPath = pathJoin(mirrorDir, '.dsh-remote-meta.json')
      if (!existsSync(metaPath)) continue
      try {
        const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
          host?: string
          port?: number
          username?: string
          remotePath?: string
          alias?: string
        }
        if (!meta || !(meta.alias || meta.host) || !meta.remotePath) continue
        const remoteRoot = String(meta.remotePath).replace(/\/+$/, '')
        if (!remoteRoot) continue
        if (cleanPath !== remoteRoot && !cleanPath.startsWith(`${remoteRoot}/`)) continue
        if (remoteRoot.length <= bestLen) continue

        const alias = (meta.alias || '').trim()
        const host = (meta.host || '').trim()
        const user = (meta.username || '').trim()
        const port = Number(meta.port) || 22
        const sshTarget = alias || (user ? `${user}@${host}` : host)
        bestLen = remoteRoot.length
        best = {
          mirrorDir,
          sshTarget,
          ...(alias ? {} : { sshPort: port }),
          remoteRoot,
          remotePath: cleanPath,
        }
      } catch {
        // Ignore malformed meta files
      }
    }
  }
  return best
}

/**
 * Spawn a POSIX shell command on the configured transport (WSL, SSH, or Local).
 */
export function spawnRemoteCommand(
  config: RemotePyLspConfig,
  bashScript: string,
): ChildProcessWithoutNullStreams {
  // Ensure common user binary locations (uv tools, pip --user, pipx, pyenv, conda, cargo, node) are in PATH
  const envPreamble = [
    'export PATH="$HOME/.local/bin:$HOME/node/bin:$HOME/.cargo/bin:$HOME/.pyenv/shims:$HOME/miniconda3/bin:$HOME/anaconda3/bin:/usr/local/bin:$PATH"',
    'for _d in "$HOME"/.local/share/uv/tools/*/bin "$HOME"/.pipx/venvs/*/bin; do [ -d "$_d" ] && PATH="$PATH:$_d"; done',
    'export PATH',
    '',
  ].join('\n')
  const fullScript = `${envPreamble}${bashScript}`
  // Base64-wrap via process substitution (`source <(echo ... | base64 -d)`) — zero quotes/metacharacters
  // survive Windows wsl.exe & OpenSSH argv parsing untouched while leaving stdin completely free for LSP stdio!
  const b64 = Buffer.from(fullScript, 'utf8').toString('base64')
  const runner = `source <(echo ${b64} | base64 -d)`

  if (config.transport === 'wsl') {
    const args: string[] = []
    if (config.wslDistro) {
      args.push('-d', config.wslDistro)
    }
    args.push('--', 'bash', '-lc', runner)
    return spawn('wsl.exe', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
  }

  if (config.transport === 'ssh') {
    if (!config.sshTarget) {
      throw new Error('SSH transport requires "sshTarget" (e.g. user@hostname or an ~/.ssh/config alias)')
    }
    const args: string[] = [
      '-T',
      '-o', 'BatchMode=yes',
      '-o', 'ClearAllForwardings=yes',
      '-o', 'ServerAliveInterval=30',
      '-o', 'ServerAliveCountMax=3',
    ]
    if (config.sshPort) {
      args.push('-p', String(config.sshPort))
    }
    if (config.sshIdentityFile) {
      args.push('-i', config.sshIdentityFile)
    }
    if (config.sshExtraArgs?.length) {
      args.push(...config.sshExtraArgs)
    }
    args.push(config.sshTarget, `bash -lc ${shellQuote(runner)}`)
    return spawn('ssh', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
  }

  // Local POSIX / Git Bash / Linux host
  const shell = process.platform === 'win32' ? 'bash' : '/bin/bash'
  return spawn(shell, ['-lc', runner], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
}

/**
 * Execute a short-lived remote command and capture stdout/stderr.
 */
export function execRemote(
  config: RemotePyLspConfig,
  bashScript: string,
  timeoutMs = 15000,
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams
    try {
      child = spawnRemoteCommand(config, bashScript)
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)))
      return
    }
    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      reject(new Error(`Remote command timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => outChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        code: code ?? -1,
      })
    })
  })
}

export interface DetectedLspCommand {
  serverName: string
  command: string
  report: LspProbeReport
}

export class LspNotFoundError extends Error {
  readonly report: LspProbeReport

  constructor(message: string, report: LspProbeReport) {
    super(message)
    this.name = 'LspNotFoundError'
    this.report = report
  }
}

const BUILTIN_SERVER_KINDS = new Set(['auto', 'ty', 'basedpyright', 'pyright', 'custom'])

/**
 * Quote a POSIX executable path while preserving leading `~/` expansion for `$HOME/`.
 */
function shellQuotePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (trimmed === '~') return '"$HOME"'
  if (trimmed.startsWith('~/')) {
    return `"$HOME/"${shellQuote(trimmed.slice(2))}`
  }
  return shellQuote(trimmed)
}

/**
 * Resolve a direct executable path (or command with args) passed via `config.server`.
 */
export function parseDirectServerSpec(serverSpec: string): {
  executable: string
  serverName: string
  command: string
  hasExplicitArgs: boolean
} {
  const trimmed = serverSpec.trim()
  const spaceIdx = trimmed.search(/\s/)
  if (spaceIdx > 0) {
    const executable = trimmed.slice(0, spaceIdx)
    const base = pathPosix.basename(executable) || 'custom'
    return { executable, serverName: base, command: trimmed, hasExplicitArgs: true }
  }
  const base = pathPosix.basename(trimmed) || 'custom'
  const lower = base.toLowerCase()
  const args = lower.includes('ty') && !lower.includes('pyright') ? 'server' : '--stdio'
  return {
    executable: trimmed,
    serverName: base,
    command: `${shellQuotePath(trimmed)} ${args}`,
    hasExplicitArgs: false,
  }
}

/**
 * When pip's index-url uses plain `http://` and its host is not yet listed in trusted-host,
 * return the hostname so we can add `--trusted-host <host>` automatically.
 */
export function extractHttpUntrustedHost(indexUrl?: string, trustedHost?: string): string | undefined {
  const rawUrl = (indexUrl || '').trim()
  if (!/^http:\/\//i.test(rawUrl)) return undefined
  let hostname: string
  try {
    hostname = new URL(rawUrl).hostname.toLowerCase()
  } catch {
    return undefined
  }
  if (!hostname) return undefined
  const trustedTokens = (trustedHost || '')
    .split(/[\s,]+/)
    .map((s) => s.trim().toLowerCase().replace(/:\d+$/, ''))
    .filter(Boolean)
  if (trustedTokens.includes(hostname)) return undefined
  return hostname
}

/**
 * Recommend an install command tailored to the actual tools & pip mirror on the target host.
 */
export function buildRecommendedInstall(
  serverPreference: string,
  tools: LspProbeReport['tools'],
  inferredTrustedHost?: string,
): { command?: string; reason?: string } {
  const wantBasedPyright = serverPreference === 'basedpyright'
  const wantPyright = serverPreference === 'pyright'
  const pkg = wantBasedPyright ? 'basedpyright' : 'ty'
  const trustedFlag = inferredTrustedHost ? ` --trusted-host ${inferredTrustedHost}` : ''
  const trustedNote = inferredTrustedHost
    ? ` (auto-added --trusted-host ${inferredTrustedHost} for http:// pip index)`
    : ''

  if (wantPyright) {
    if (tools.npm && tools.node) {
      return { command: 'npm install -g pyright', reason: 'Detected npm/node on target host' }
    }
    if (tools.uv) {
      return { command: 'uv tool install basedpyright', reason: 'npm/node missing; uv is available for basedpyright' }
    }
    if (tools.pip3 || tools.pip || tools.python3) {
      const pipCmd = tools.pip3 ? 'pip3' : tools.pip ? 'pip' : 'python3 -m pip'
      return {
        command: `${pipCmd} install --user${trustedFlag} ty`,
        reason: `npm/node missing; ty works via pip without Node.js${trustedNote}`,
      }
    }
    return { reason: 'Neither npm/node nor uv/pip was found on target host' }
  }

  if (tools.uv) {
    return {
      command: `uv tool install ${pkg}`,
      reason: `Detected uv (${tools.uv})`,
    }
  }

  if (tools.pip3 || tools.pip) {
    const pipCmd = tools.pip3 ? 'pip3' : 'pip'
    return {
      command: `${pipCmd} install --user${trustedFlag} ${pkg}`,
      reason: `uv not installed; using ${pipCmd} --user${trustedNote}`,
    }
  }

  if (tools.python3) {
    return {
      command: `python3 -m pip install --user${trustedFlag} ${pkg}`,
      reason: `uv/pip not on PATH; using python3 -m pip --user${trustedNote}`,
    }
  }

  if (tools.pipx) {
    return {
      command: `pipx install ${pkg}`,
      reason: `Detected pipx (${tools.pipx})`,
    }
  }

  if (!wantBasedPyright && tools.npm && tools.node) {
    return {
      command: 'npm install -g pyright',
      reason: 'uv/pip not installed; detected npm/node for pyright',
    }
  }

  return {
    reason: 'No supported installer (uv, pip3, pip, pipx, npm) was found on target host',
  }
}

export function formatMissingLspError(report: LspProbeReport, requestedServer: string): string {
  const lines: string[] = []
  const targetDesc = report.remoteRoot ? `${report.targetLabel} (${report.remoteRoot})` : report.targetLabel
  const targetServerLabel = requestedServer === 'auto' ? 'Python LSP server' : `"${requestedServer}"`
  lines.push(`No ${targetServerLabel} found on ${targetDesc}.`)

  if (report.recommendedInstallCommand) {
    const note = report.recommendedInstallReason ? ` — ${report.recommendedInstallReason}` : ''
    lines.push(`Install: ${report.recommendedInstallCommand}${note}`)
  } else if (report.recommendedInstallReason) {
    lines.push(`Hint: ${report.recommendedInstallReason}`)
  }

  const candSummary = report.candidates
    .map((c) => `${c.name}=${c.path ?? 'MISSING'}`)
    .join(', ')
  lines.push(`Probed: ${candSummary}`)

  const toolSummary = [
    `uv=${report.tools.uv ?? 'MISSING'}`,
    `pip3=${report.tools.pip3 ?? 'MISSING'}`,
    `pip=${report.tools.pip ?? 'MISSING'}`,
    `python3=${report.tools.python3 ?? 'MISSING'}`,
    `npm=${report.tools.npm ?? 'MISSING'}`,
  ].join(', ')
  lines.push(`Tools: ${toolSummary}`)

  if (report.pipIndexUrl) {
    lines.push(
      `pip index-url: ${report.pipIndexUrl}${report.pipTrustedHost ? ` (trusted-host: ${report.pipTrustedHost})` : ' (trusted-host: not set)'}`,
    )
  }
  if (report.pathEnv) {
    lines.push(`PATH: ${report.pathEnv}`)
  }

  return lines.join('\n')
}

/**
 * Probe the target host's Python LSP candidates, PATH, available installers (uv/pip/python3/npm),
 * and pip mirror config (`http://` index-url vs trusted-host).
 */
export async function probeRemoteLspEnvironment(config: RemotePyLspConfig): Promise<LspProbeReport> {
  const targetLabel = formatTargetLabel(config)
  const root = config.remoteRoot || '.'
  const rawServer = (config.server || 'auto').trim() || 'auto'
  const isDirectPath = !BUILTIN_SERVER_KINDS.has(rawServer)
  const directSpec = isDirectPath ? parseDirectServerSpec(rawServer) : null

  const probeLines = [
    `cd ${shellQuote(root)} 2>/dev/null || true`,
    `echo "ENV_PATH=$PATH"`,
    // Candidates
    `if [ -x .venv/bin/ty ]; then echo "CAND:ty_venv=.venv/bin/ty|.venv/bin/ty server"; else echo "CAND:ty_venv="; fi`,
    `TY_BIN=$(command -v ty 2>/dev/null || true); if [ -n "$TY_BIN" ]; then echo "CAND:ty=$TY_BIN|$TY_BIN server"; else echo "CAND:ty="; fi`,
    `if [ -x .venv/bin/python ] && .venv/bin/python -m ty --version >/dev/null 2>&1; then echo "CAND:ty_py_venv=.venv/bin/python -m ty|.venv/bin/python -m ty server"; else echo "CAND:ty_py_venv="; fi`,
    `PY3_BIN=$(command -v python3 2>/dev/null || true); if [ -n "$PY3_BIN" ] && "$PY3_BIN" -m ty --version >/dev/null 2>&1; then echo "CAND:ty_py=$PY3_BIN -m ty|$PY3_BIN -m ty server"; else echo "CAND:ty_py="; fi`,
    `if [ -x .venv/bin/basedpyright-langserver ]; then echo "CAND:basedpyright_venv=.venv/bin/basedpyright-langserver|.venv/bin/basedpyright-langserver --stdio"; else echo "CAND:basedpyright_venv="; fi`,
    `BP_BIN=$(command -v basedpyright-langserver 2>/dev/null || true); if [ -n "$BP_BIN" ]; then if "$BP_BIN" --version >/dev/null 2>&1; then echo "CAND:basedpyright=$BP_BIN|$BP_BIN --stdio"; else NODE_BIN=$(command -v node 2>/dev/null || true); BP_JS=$(find "$HOME/.local/share/uv/tools/basedpyright" -name langserver.index.js 2>/dev/null | head -n 1); if [ -n "$NODE_BIN" ] && [ -n "$BP_JS" ]; then echo "CAND:basedpyright=$BP_JS|$NODE_BIN $BP_JS --stdio"; else echo "CAND:basedpyright="; fi; fi; else echo "CAND:basedpyright="; fi`,
    `if [ -x .venv/bin/pyright-langserver ]; then echo "CAND:pyright_venv=.venv/bin/pyright-langserver|.venv/bin/pyright-langserver --stdio"; else echo "CAND:pyright_venv="; fi`,
    `PR_BIN=$(command -v pyright-langserver 2>/dev/null || true); if [ -n "$PR_BIN" ]; then echo "CAND:pyright=$PR_BIN|$PR_BIN --stdio"; else echo "CAND:pyright="; fi`,
    // Direct path check if config.server is a path
    ...(directSpec
      ? [
          `DIRECT_BIN=${shellQuotePath(directSpec.executable)}; if [ -x "$DIRECT_BIN" ]; then echo "CAND:direct=$DIRECT_BIN"; elif RESOLVED_DIRECT=$(command -v "$DIRECT_BIN" 2>/dev/null || true) && [ -n "$RESOLVED_DIRECT" ]; then echo "CAND:direct=$RESOLVED_DIRECT"; else echo "CAND:direct="; fi`,
        ]
      : []),
    // Available installer tools
    `echo "TOOL:uv=$(command -v uv 2>/dev/null || true)"`,
    `echo "TOOL:pip3=$(command -v pip3 2>/dev/null || true)"`,
    `echo "TOOL:pip=$(command -v pip 2>/dev/null || true)"`,
    `echo "TOOL:python3=$PY3_BIN"`,
    `echo "TOOL:pipx=$(command -v pipx 2>/dev/null || true)"`,
    `echo "TOOL:npm=$(command -v npm 2>/dev/null || true)"`,
    `echo "TOOL:node=$(command -v node 2>/dev/null || true)"`,
    // Pip index-url & trusted-host inspection (env -> pip config -> pip.conf fallback)
    `PIP_BIN=$(command -v pip3 2>/dev/null || command -v pip 2>/dev/null || true)`,
    `IDX_URL="$PIP_INDEX_URL"; TR_HOST="$PIP_TRUSTED_HOST"`,
    `if [ -z "$IDX_URL" ] && [ -n "$PIP_BIN" ]; then IDX_URL=$("$PIP_BIN" config get global.index-url 2>/dev/null | head -n 1 || true); fi`,
    `if [ -z "$TR_HOST" ] && [ -n "$PIP_BIN" ]; then TR_HOST=$("$PIP_BIN" config get global.trusted-host 2>/dev/null | tr '\\n' ' ' || true); fi`,
    `if [ -z "$IDX_URL" ]; then for _f in "$PIP_CONFIG_FILE" "$HOME/.config/pip/pip.conf" "$HOME/.pip/pip.conf" /etc/pip.conf; do if [ -n "$_f" ] && [ -r "$_f" ]; then _v=$(grep -iE '^[[:space:]]*index-url[[:space:]]*=' "$_f" 2>/dev/null | head -n 1 | sed -E 's/^[^=]+=[[:space:]]*//'); if [ -n "$_v" ]; then IDX_URL="$_v"; break; fi; fi; done; fi`,
    `if [ -z "$TR_HOST" ]; then for _f in "$PIP_CONFIG_FILE" "$HOME/.config/pip/pip.conf" "$HOME/.pip/pip.conf" /etc/pip.conf; do if [ -n "$_f" ] && [ -r "$_f" ]; then _v=$(grep -iE '^[[:space:]]*trusted-host[[:space:]]*=' "$_f" 2>/dev/null | sed -E 's/^[^=]+=[[:space:]]*//' | tr '\\n' ' '); if [ -n "$_v" ]; then TR_HOST="$_v"; break; fi; fi; done; fi`,
    `echo "PIP_INDEX_URL=$IDX_URL"`,
    `echo "PIP_TRUSTED_HOST=$TR_HOST"`,
  ]

  const res = await execRemote(config, probeLines.join('\n'), 15000)
  let pathEnv = ''
  let pipIndexUrl = ''
  let pipTrustedHost = ''
  const candMap = new Map<string, { path: string | null; command?: string }>()
  const tools: LspProbeReport['tools'] = {
    uv: null,
    pip: null,
    pip3: null,
    python3: null,
    pipx: null,
    npm: null,
    node: null,
  }

  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    if (line.startsWith('ENV_PATH=')) {
      pathEnv = line.slice('ENV_PATH='.length).trim()
    } else if (line.startsWith('PIP_INDEX_URL=')) {
      pipIndexUrl = line.slice('PIP_INDEX_URL='.length).trim()
    } else if (line.startsWith('PIP_TRUSTED_HOST=')) {
      pipTrustedHost = line.slice('PIP_TRUSTED_HOST='.length).trim()
    } else if (line.startsWith('TOOL:')) {
      const rest = line.slice('TOOL:'.length)
      const eq = rest.indexOf('=')
      if (eq > 0) {
        const key = rest.slice(0, eq) as keyof LspProbeReport['tools']
        const val = rest.slice(eq + 1).trim()
        if (key in tools) {
          tools[key] = val || null
        }
      }
    } else if (line.startsWith('CAND:')) {
      const rest = line.slice('CAND:'.length)
      const eq = rest.indexOf('=')
      if (eq > 0) {
        const key = rest.slice(0, eq)
        const val = rest.slice(eq + 1).trim()
        if (!val) {
          candMap.set(key, { path: null })
        } else {
          const pipe = val.indexOf('|')
          if (pipe > 0) {
            candMap.set(key, { path: val.slice(0, pipe).trim(), command: val.slice(pipe + 1).trim() })
          } else {
            candMap.set(key, { path: val })
          }
        }
      }
    }
  }

  const candidateDisplayOrder: Array<{ key: string; label: string }> = [
    ...(directSpec ? [{ key: 'direct', label: directSpec.executable }] : []),
    { key: 'ty_venv', label: '.venv/bin/ty' },
    { key: 'ty', label: 'ty' },
    { key: 'ty_py_venv', label: '.venv/bin/python -m ty' },
    { key: 'ty_py', label: 'python3 -m ty' },
    { key: 'basedpyright_venv', label: '.venv/bin/basedpyright-langserver' },
    { key: 'basedpyright', label: 'basedpyright-langserver' },
    { key: 'pyright_venv', label: '.venv/bin/pyright-langserver' },
    { key: 'pyright', label: 'pyright-langserver' },
  ]

  const candidates: LspProbeCandidate[] = candidateDisplayOrder.map(({ key, label }) => {
    const entry = candMap.get(key)
    return {
      name: label,
      path: entry?.path ?? null,
      ...(entry?.command ? { command: entry.command } : {}),
    }
  })

  const pickByOrder = (keys: string[]): { serverName: string; command: string } | undefined => {
    for (const k of keys) {
      const entry = candMap.get(k)
      if (k === 'direct' && directSpec && entry?.path) {
        return { serverName: directSpec.serverName, command: directSpec.command }
      }
      if (entry?.command) {
        const serverName = k.startsWith('ty')
          ? 'ty'
          : k.startsWith('basedpyright')
            ? 'basedpyright'
            : k.startsWith('pyright')
              ? 'pyright'
              : k
        return { serverName, command: entry.command }
      }
    }
    return undefined
  }

  let resolved: { serverName: string; command: string } | undefined
  if (rawServer === 'custom') {
    if (config.customCommand?.trim()) {
      resolved = { serverName: 'custom', command: config.customCommand.trim() }
    }
  } else if (directSpec) {
    resolved = pickByOrder(['direct'])
  } else if (rawServer === 'ty') {
    resolved = pickByOrder(['ty_venv', 'ty', 'ty_py_venv', 'ty_py'])
  } else if (rawServer === 'basedpyright') {
    resolved = pickByOrder(['basedpyright_venv', 'basedpyright'])
  } else if (rawServer === 'pyright') {
    resolved = pickByOrder(['pyright_venv', 'pyright'])
  } else {
    // auto preference: ty (Rust, ultra-fast, no Node needed) -> python -m ty -> basedpyright -> pyright
    resolved = pickByOrder([
      'ty_venv',
      'ty',
      'ty_py_venv',
      'ty_py',
      'basedpyright_venv',
      'basedpyright',
      'pyright_venv',
      'pyright',
    ])
  }

  const inferredTrustedHost = extractHttpUntrustedHost(pipIndexUrl, pipTrustedHost)
  const rec = buildRecommendedInstall(rawServer, tools, inferredTrustedHost)

  return {
    targetLabel,
    remoteRoot: config.remoteRoot || '',
    pathEnv,
    candidates,
    tools,
    ...(pipIndexUrl ? { pipIndexUrl } : {}),
    ...(pipTrustedHost ? { pipTrustedHost } : {}),
    ...(inferredTrustedHost ? { inferredTrustedHost } : {}),
    ...(rec.command ? { recommendedInstallCommand: rec.command } : {}),
    ...(rec.reason ? { recommendedInstallReason: rec.reason } : {}),
    ...(resolved ? { resolved } : {}),
  }
}

/**
 * Probe the remote host for an available Python LSP server matching config.server.
 */
export async function detectRemoteLspCommand(config: RemotePyLspConfig): Promise<DetectedLspCommand> {
  if (config.server === 'custom') {
    if (!config.customCommand?.trim()) {
      throw new Error('server is set to "custom" but customCommand is empty')
    }
    const report = await probeRemoteLspEnvironment(config).catch((): LspProbeReport => ({
      targetLabel: formatTargetLabel(config),
      remoteRoot: config.remoteRoot || '',
      pathEnv: '',
      candidates: [],
      tools: { uv: null, pip: null, pip3: null, python3: null, pipx: null, npm: null, node: null },
      resolved: { serverName: 'custom', command: config.customCommand!.trim() },
    }))
    return { serverName: 'custom', command: config.customCommand.trim(), report }
  }

  const report = await probeRemoteLspEnvironment(config)
  if (!report.resolved) {
    throw new LspNotFoundError(formatMissingLspError(report, config.server || 'auto'), report)
  }
  return {
    serverName: report.resolved.serverName,
    command: report.resolved.command,
    report,
  }
}

/**
 * Execute an opt-in install command (from `probeRemoteLspEnvironment`) on the target host.
 */
export async function installRemoteLspOnHost(
  config: RemotePyLspConfig,
  installCommand: string,
): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
  const root = config.remoteRoot || '.'
  const script = `cd ${shellQuote(root)} 2>/dev/null || true\n${installCommand}`
  const res = await execRemote(config, script, 180000)
  return {
    ok: res.code === 0,
    exitCode: res.code,
    stdout: res.stdout,
    stderr: res.stderr,
  }
}

/**
 * Read a file from the remote host (including external .venv/site-packages or stdlib files).
 */
export async function readRemoteFile(config: RemotePyLspConfig, remotePath: string): Promise<RemoteReadResult> {
  if (config.transport === 'local') {
    const abs = pathResolve(remotePath)
    const [text, info] = await Promise.all([readFile(abs, 'utf8'), stat(abs)])
    const { relativePath, external } = computeRelativePath(remotePath, config.remoteRoot)
    return { remotePath, relativePath, external, text, size: info.size, mtimeMs: info.mtimeMs }
  }

  // Use python3 on the remote host to emit a clean JSON payload with exact utf-8 text + stat
  const pyHelper = `python3 -c '
import json, os, sys
p = sys.argv[1]
st = os.stat(p)
if st.st_size > 2 * 1024 * 1024:
    raise RuntimeError(f"File too large ({st.st_size} bytes): {p}")
with open(p, "r", encoding="utf-8", errors="replace") as f:
    text = f.read()
print(json.dumps({"size": st.st_size, "mtimeMs": st.st_mtime * 1000.0, "text": text}))
' ${shellQuote(remotePath)}`

  const res = await execRemote(config, pyHelper, 15000)
  if (res.code !== 0) {
    throw new Error(`Failed to read remote file "${remotePath}": ${res.stderr.trim() || `exit ${res.code}`}`)
  }
  const parsed = JSON.parse(res.stdout) as { size: number; mtimeMs: number; text: string }
  const { relativePath, external } = computeRelativePath(remotePath, config.remoteRoot)
  return {
    remotePath,
    relativePath,
    external,
    text: parsed.text,
    size: parsed.size,
    mtimeMs: parsed.mtimeMs,
  }
}

/**
 * List Python files and directories inside a remote directory (default: config.remoteRoot).
 */
export async function listRemoteDirectory(
  config: RemotePyLspConfig,
  dirPath?: string,
): Promise<{ dir: string; entries: RemoteFileEntry[] }> {
  const targetDir = (dirPath ? mapToRemotePosixPath(dirPath, config) : config.remoteRoot) || '/'

  if (config.transport === 'local') {
    const items = await readdir(targetDir, { withFileTypes: true })
    const entries: RemoteFileEntry[] = []
    for (const item of items) {
      if (item.name === '.git' || item.name === '__pycache__' || item.name === 'node_modules') continue
      const full = pathPosix.join(targetDir, item.name)
      const { relativePath } = computeRelativePath(full, config.remoteRoot)
      entries.push({
        name: item.name,
        remotePath: full,
        relativePath: relativePath ?? full,
        kind: item.isDirectory() ? 'directory' : 'file',
      })
    }
    entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1))
    return { dir: targetDir, entries }
  }

  const pyHelper = `python3 -c '
import json, os, sys
target = os.path.expanduser(sys.argv[1])
root = os.path.expanduser(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[2] else ""
skip = {".git", "__pycache__", ".mypy_cache", ".pytest_cache", ".ruff_cache", "node_modules"}
out = []
for entry in os.scandir(target):
    if entry.name in skip:
        continue
    is_dir = entry.is_dir(follow_symlinks=True)
    full = entry.path
    rel = full[len(root) + 1:] if root and full.startswith(root.rstrip("/") + "/") else full
    out.append({"name": entry.name, "remotePath": full, "relativePath": rel, "kind": "directory" if is_dir else "file"})
out.sort(key=lambda e: (0 if e["kind"] == "directory" else 1, e["name"].lower()))
print(json.dumps({"dir": target, "entries": out}))
' ${shellQuote(targetDir)} ${shellQuote(config.remoteRoot)}`

  const res = await execRemote(config, pyHelper, 15000)
  if (res.code !== 0) {
    throw new Error(`Failed to list remote directory "${targetDir}": ${res.stderr.trim() || `exit ${res.code}`}`)
  }
  return JSON.parse(res.stdout) as { dir: string; entries: RemoteFileEntry[] }
}

/**
 * Fetch a single trimmed line preview from a remote file for reference cards (best-effort).
 */
export async function readRemoteLinePreviews(
  config: RemotePyLspConfig,
  requests: Array<{ remotePath: string; line: number }>,
): Promise<Map<string, string>> {
  const result = new Map<string, string>()
  if (requests.length === 0) return result

  // Group lines by file path to minimize round trips (1 command for all files!)
  const grouped: Record<string, number[]> = {}
  for (const req of requests) {
    if (!grouped[req.remotePath]) grouped[req.remotePath] = []
    if (!grouped[req.remotePath].includes(req.line)) {
      grouped[req.remotePath].push(req.line)
    }
  }

  const payload = JSON.stringify(grouped)
  const pyHelper = `python3 -c '
import json, sys
spec = json.loads(sys.argv[1])
out = {}
for path, lines in spec.items():
    wanted = set(lines)
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            for idx, text in enumerate(f):
                if idx in wanted:
                    out[f"{path}:{idx}"] = text.strip()[:160]
    except Exception:
        pass
print(json.dumps(out))
' ${shellQuote(payload)}`

  try {
    const res = await execRemote(config, pyHelper, 10000)
    if (res.code === 0 && res.stdout.trim()) {
      const parsed = JSON.parse(res.stdout) as Record<string, string>
      for (const [k, v] of Object.entries(parsed)) {
        result.set(k, v)
      }
    }
  } catch {
    // Best-effort only
  }
  return result
}
