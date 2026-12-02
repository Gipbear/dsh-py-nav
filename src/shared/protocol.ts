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
