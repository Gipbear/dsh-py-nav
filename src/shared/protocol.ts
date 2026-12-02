/**
 * Shared protocol types between the DSH Host plugin (Node.js) and the Client plugin (Browser/Monaco).
 */

export type TransportKind = 'wsl' | 'ssh' | 'local'

/** Built-in LSP engine name, 'auto', 'custom', or a direct executable path (e.g. '/opt/bin/ty'). */
export type LspServerKind = 'auto' | 'ty' | 'basedpyright' | 'pyright' | 'custom' | (string & {})

export interface RemotePyLspConfig {
  /** Connection transport to the Linux/WSL host running Python & the LSP. */
  transport: TransportKind
  /** WSL distribution name when transport === 'wsl' (e.g. 'Ubuntu'). */
  wslDistro: string
  /** SSH target when transport === 'ssh' (e.g. 'ubuntu@10.0.0.5' or an ~/.ssh/config alias). */
  sshTarget: string
  /** Optional SSH port. */
  sshPort?: number
  /** Optional SSH identity file path. */
  sshIdentityFile?: string
  /** Extra SSH CLI flags (e.g. ['-J', 'bastion']). */
  sshExtraArgs?: string[]
  /** Remote POSIX project root (e.g. '/home/grizz/py-lsp-demo'). */
  remoteRoot: string
  /** Optional local path prefix mapped to remoteRoot when editing mirrored/synced files. */
  localRoot?: string
  /** Preferred Python LSP backend. */
  server: LspServerKind
  /** Custom shell command for launching the LSP over stdio when server === 'custom'. */
  customCommand?: string
  /** Optional Python interpreter path on the remote host (e.g. '.venv/bin/python'). */
  pythonPath?: string
  /** Extra sys.path search roots relative to remoteRoot or absolute POSIX paths. */
  extraPaths?: string[]
}

export interface LspPosition {
  /** 0-based line number (LSP standard). */
  line: number
  /** 0-based UTF-16 character offset (LSP standard). */
  character: number
}

export interface LspRange {
  start: LspPosition
  end: LspPosition
}

export interface ResolvedLocation {
  /** Remote POSIX absolute path (e.g. '/home/grizz/py-lsp-demo/src/demo/models.py'). */
  remotePath: string
  /** File URI reported by the LSP (e.g. 'file:///home/grizz/py-lsp-demo/src/demo/models.py'). */
  uri: string
  /** Relative path from remoteRoot if inside the project, else undefined. */
  relativePath?: string
  /** True when the file lies outside remoteRoot (e.g. .venv/site-packages or stdlib). */
  external: boolean
  range: LspRange
  /** Optional one-line code preview around the target line for references lists. */
  preview?: string
}

export interface HoverResult {
  contents: string[]
  range?: LspRange
}

export interface SymbolItem {
  name: string
  detail?: string
  kind: number
  range: LspRange
  selectionRange: LspRange
  children?: SymbolItem[]
}

export interface RemoteFileEntry {
  name: string
  remotePath: string
  relativePath: string
  kind: 'file' | 'directory'
}

export interface RemoteReadResult {
  remotePath: string
  relativePath?: string
  external: boolean
  text: string
  size: number
  mtimeMs: number
}

export interface LspProbeCandidate {
  name: string
  path: string | null
  command?: string
}

export interface LspProbeReport {
  targetLabel: string
  remoteRoot: string
  pathEnv: string
  candidates: LspProbeCandidate[]
  tools: {
    uv: string | null
    pip: string | null
    pip3: string | null
    python3: string | null
    pipx: string | null
    npm: string | null
    node: string | null
  }
  pipIndexUrl?: string
  pipTrustedHost?: string
  inferredTrustedHost?: string
  recommendedInstallCommand?: string
  recommendedInstallReason?: string
  resolved?: {
    serverName: string
    command: string
  }
}

export interface InstallLspResult {
  ok: boolean
  command: string
  exitCode: number
  stdout: string
  stderr: string
  status: LspStatusSnapshot
}

export const PYPI_MIRROR_PRESETS = [
  { id: 'default', label: '系统默认（遵循机器 pip/uv 配置）', url: '' },
  { id: 'tuna', label: '清华源 (TUNA)', url: 'https://pypi.tuna.tsinghua.edu.cn/simple' },
  { id: 'aliyun', label: '阿里云镜像', url: 'https://mirrors.aliyun.com/pypi/simple/' },
  { id: 'pypi', label: '官方 PyPI', url: 'https://pypi.org/simple' },
  { id: 'custom', label: '自定义源 URL…', url: '' },
] as const

const UNSAFE_URL_CHARS = /[\s'"`$&;|<>\\()]/

/**
 * Validate an optional PyPI mirror URL (`http://` or `https://`, no shell metacharacters).
 */
export function sanitizePyPiIndexUrl(rawUrl?: string): string | undefined {
  const trimmed = (rawUrl || '').trim()
  if (!trimmed) return undefined
  if (UNSAFE_URL_CHARS.test(trimmed)) {
    throw new Error('Invalid PyPI index URL: contains unsupported whitespace or shell characters')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid PyPI index URL: "${trimmed}"`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Invalid PyPI index URL protocol "${parsed.protocol}" (expected http:// or https://)`)
  }
  if (!parsed.hostname) {
    throw new Error(`Invalid PyPI index URL: missing hostname in "${trimmed}"`)
  }
  return trimmed
}

/**
 * Apply an optional PyPI mirror `indexUrl` to a recommended Python LSP install command (`uv`, `pip`, `pipx`).
 * Leaves non-Python commands (e.g. `npm`) untouched. Automatically adds `--trusted-host` / `--allow-insecure-host`
 * when the chosen mirror uses plain `http://`.
 */
export function applyIndexUrlToInstallCommand(baseCommand: string, rawIndexUrl?: string): string {
  const url = sanitizePyPiIndexUrl(rawIndexUrl)
  if (!url) return baseCommand

  const parsed = new URL(url)
  const isHttp = parsed.protocol === 'http:'
  const host = parsed.hostname

  if (/^uv\s+tool\s+install\s+/.test(baseCommand)) {
    const rest = baseCommand.replace(/^uv\s+tool\s+install\s+/, '')
    const insecureFlag = isHttp ? ` --allow-insecure-host ${host}` : ''
    return `uv tool install --default-index ${url}${insecureFlag} ${rest}`
  }

  const pipMatch = /^((?:pip3|pip|python3\s+-m\s+pip)\s+install\s+)(.+)$/.exec(baseCommand)
  if (pipMatch) {
    const prefix = pipMatch[1]
    // Strip any previously auto-inferred --trusted-host for the system mirror before applying user's override
    const cleanedRest = pipMatch[2].replace(/\s*--trusted-host\s+\S+/g, '').trim()
    const trustedFlag = isHttp ? ` --trusted-host ${host}` : ''
    return `${prefix}-i ${url}${trustedFlag} ${cleanedRest}`
  }

  if (/^pipx\s+install\s+/.test(baseCommand)) {
    const rest = baseCommand.replace(/^pipx\s+install\s+/, '')
    const pipArgs = `-i ${url}${isHttp ? ` --trusted-host ${host}` : ''}`
    return `pipx install --pip-args="${pipArgs}" ${rest}`
  }

  return baseCommand
}

export interface LspStatusSnapshot {
  state: 'idle' | 'starting' | 'ready' | 'error'
  transport: TransportKind
  targetLabel: string
  remoteRoot: string
  resolvedServer?: string
  serverCommand?: string
  openDocuments: number
  pid?: number
  lastError?: string
  lastLatencyMs?: number
  probeReport?: LspProbeReport
  config: RemotePyLspConfig
}
