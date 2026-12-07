import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  applyIndexUrlToInstallCommand,
  type HoverResult,
  type InstallLspResult,
  type LspPosition,
  type LspProbeReport,
  type LspRange,
  type LspStatusSnapshot,
  type RemotePyLspConfig,
  type ResolvedLocation,
  type SymbolItem,
} from '../shared/protocol.ts'
import { LspJsonRpcClient } from './jsonrpc.ts'
import {
  computeRelativePath,
  detectRemoteLspCommand,
  discoverLocalProjectRoot,
  formatTargetLabel,
  installRemoteLspOnHost,
  LspNotFoundError,
  mapToRemotePosixPath,
  posixPathToUri,
  probeRemoteLspEnvironment,
  readRemoteFile,
  readRemoteLinePreviews,
  resolveDshRemoteByPosixPath,
  resolveDshRemoteMirror,
  shellQuote,
  spawnRemoteCommand,
  uriToPosixPath,
} from './transport.ts'

interface RawLocation {
  uri: string
  range: LspRange
}

interface RawLocationLink {
  targetUri: string
  targetRange: LspRange
  targetSelectionRange?: LspRange
}

interface OpenDocState {
  uri: string
  remotePath: string
  version: number
  text: string
}

/**
 * Manages a persistent remote Python LSP session over WSL/SSH/Local stdio.
 */
export class RemotePyLspManager {
  private config: RemotePyLspConfig
  private child: ChildProcessWithoutNullStreams | null = null
  private rpc: LspJsonRpcClient | null = null
  private startPromise: Promise<void> | null = null
  private state: LspStatusSnapshot['state'] = 'idle'
  private resolvedServer?: string
  private serverCommand?: string
  private lastError?: string
  private lastLatencyMs?: number
  private lastProbeReport?: LspProbeReport
  private stderrTail: string[] = []
  private readonly openDocs = new Map<string, OpenDocState>()

  constructor(
    initialConfig: RemotePyLspConfig,
    private readonly log: (level: 'info' | 'warn' | 'error', msg: string) => void = () => {},
  ) {
    this.config = initialConfig
  }

  getConfig(): RemotePyLspConfig {
    return { ...this.config }
  }

  getStatus(): LspStatusSnapshot {
    return {
      state: this.state,
      transport: this.config.transport,
      targetLabel: formatTargetLabel(this.config),
      remoteRoot: this.config.remoteRoot,
      resolvedServer: this.resolvedServer,
      serverCommand: this.serverCommand,
      openDocuments: this.openDocs.size,
      pid: this.child?.pid,
      lastError: this.lastError,
      lastLatencyMs: this.lastLatencyMs,
      probeReport: this.lastProbeReport,
      config: this.getConfig(),
    }
  }

  async updateConfig(nextConfig: RemotePyLspConfig): Promise<LspStatusSnapshot> {
    this.config = nextConfig
    this.lastProbeReport = undefined
    await this.restart()
    return this.getStatus()
  }

  async restart(): Promise<void> {
    this.disposeSession('restarting')
    if (this.config.remoteRoot) {
      await this.ensureStarted()
    }
  }

  dispose(): void {
    this.disposeSession('disposed')
  }

  private disposeSession(reason: string): void {
    this.startPromise = null
    this.openDocs.clear()
    if (this.rpc) {
      try {
        this.rpc.notify('exit')
      } catch {
        // ignore
      }
      this.rpc.close(reason)
      this.rpc = null
    }
    if (this.child) {
      try {
        this.child.kill()
      } catch {
        // ignore
      }
      this.child = null
    }
    if (reason !== 'error') {
      this.state = 'idle'
    }
  }

  async ensureStarted(): Promise<void> {
    if (this.state === 'ready' && this.rpc && this.child && !this.child.killed) {
      return
    }
    if (this.startPromise) {
      return this.startPromise
    }
    this.startPromise = this.startInternal().finally(() => {
      this.startPromise = null
    })
    return this.startPromise
  }

  private async startInternal(): Promise<void> {
    this.state = 'starting'
    this.lastError = undefined
    this.stderrTail = []

    try {
      const detected = await detectRemoteLspCommand(this.config)
      this.lastProbeReport = detected.report
      this.resolvedServer = detected.serverName
      this.serverCommand = detected.command

      const root = this.config.remoteRoot || '/'
      const launchScript = `cd ${shellQuote(root)} && exec ${detected.command}`
      this.log('info', `Starting Python LSP (${detected.serverName}) on ${formatTargetLabel(this.config)}: ${detected.command}`)

      const child = spawnRemoteCommand(this.config, launchScript)
      this.child = child

      child.stderr.on('data', (chunk: Buffer) => {
        const text = chunk.toString('utf8').trim()
        if (!text) return
        this.stderrTail.push(text)
        if (this.stderrTail.length > 20) this.stderrTail.shift()
      })

      const rpc = new LspJsonRpcClient(child.stdout, child.stdin)
      this.rpc = rpc

      rpc.on('request', (id: number | string, method: string, params: unknown) => {
        if (method === 'workspace/configuration') {
          const items = (params as { items?: Array<{ section?: string }> } | undefined)?.items ?? []
          const reply = items.map((item) => this.buildWorkspaceConfiguration(item.section))
          rpc.respond(id, reply)
        } else {
          rpc.respond(id, null)
        }
      })

      rpc.on('close', (err: Error) => {
        if (this.rpc === rpc) {
          this.rpc = null
          this.child = null
          this.openDocs.clear()
          if (this.state === 'ready') {
            this.state = 'idle'
          }
          this.log('warn', `LSP session closed: ${err.message}`)
        }
      })

      child.on('exit', (code, signal) => {
        if (this.child === child) {
          this.child = null
          this.rpc?.close(`LSP process exited (code=${code}, signal=${signal})`)
          this.rpc = null
          this.openDocs.clear()
          if (this.state !== 'error') {
            this.state = 'idle'
          }
        }
      })

      const rootUri = posixPathToUri(root)
      const rootName = root.split('/').filter(Boolean).pop() || 'workspace'
      const initParams = {
        processId: null,
        clientInfo: { name: 'dsh-py-nav', version: '0.2.2' },
        rootPath: root,
        rootUri,
        workspaceFolders: [{ uri: rootUri, name: rootName }],
        capabilities: {
          general: {
            positionEncodings: ['utf-16'],
          },
          textDocument: {
            synchronization: { dynamicRegistration: false, didSave: true },
            definition: { dynamicRegistration: false, linkSupport: true },
            references: { dynamicRegistration: false },
            hover: { dynamicRegistration: false, contentFormat: ['markdown', 'plaintext'] },
            documentSymbol: {
              dynamicRegistration: false,
              hierarchicalDocumentSymbolSupport: true,
            },
          },
          workspace: {
            workspaceFolders: true,
            configuration: true,
          },
        },
        initializationOptions: this.buildInitializationOptions(),
      }

      const t0 = Date.now()
      await rpc.request('initialize', initParams, 25000)
      rpc.notify('initialized', {})
      this.lastLatencyMs = Date.now() - t0
      this.state = 'ready'
      this.log('info', `Python LSP ready (${detected.serverName}) in ${this.lastLatencyMs}ms`)
    } catch (err) {
      if (err instanceof LspNotFoundError) {
        this.lastProbeReport = err.report
      }
      const stderrSummary = this.stderrTail.length ? ` | stderr: ${this.stderrTail.slice(-3).join(' ')}` : ''
      this.lastError = `${err instanceof Error ? err.message : String(err)}${stderrSummary}`
      this.state = 'error'
      this.disposeSession('error')
      throw new Error(this.lastError)
    }
  }

  private buildInitializationOptions(): Record<string, unknown> {
    const settings: Record<string, unknown> = {}
    if (this.config.pythonPath) {
      settings.pythonPath = this.config.pythonPath
    }
    if (this.config.extraPaths?.length) {
      settings.extraPaths = this.config.extraPaths
    }
    return settings
  }

  private buildWorkspaceConfiguration(section?: string): Record<string, unknown> {
    if (section === 'python' || section === 'basedpyright' || section === 'pyright') {
      const analysis: Record<string, unknown> = {
        autoSearchPaths: true,
        useLibraryCodeForTypes: true,
      }
      if (this.config.extraPaths?.length) {
        analysis.extraPaths = this.config.extraPaths
      }
      return {
        ...(this.config.pythonPath ? { pythonPath: this.config.pythonPath } : {}),
        analysis,
      }
    }
    return {}
  }

  /**
   * Auto-bind to the matching `dsh-remote` SSH workspace or local Python project root for `inputPath`.
   * Disposes any previous session if the target changed, without immediately starting the LSP.
   */
  private bindTargetForPath(inputPath?: string): void {
    if (!inputPath) return

    // 1. Interoperate with `dsh-remote` workspace mirrors (`.dsh-remote-meta.json`):
    //    Matches either a local mirror path OR a remote POSIX path belonging to a registered `dsh-remote` workspace.
    const mirror =
      resolveDshRemoteMirror(inputPath)
      ?? (this.config.transport !== 'local' && inputPath.startsWith('/')
        ? resolveDshRemoteByPosixPath(inputPath)
        : undefined)
    if (mirror) {
      const needsSwitch =
        this.config.transport !== 'ssh'
        || this.config.sshTarget !== mirror.sshTarget
        || this.config.sshPort !== mirror.sshPort
        || this.config.remoteRoot !== mirror.remoteRoot
        || this.config.localRoot !== mirror.mirrorDir
      if (needsSwitch) {
        this.log(
          'info',
          `Detected dsh-remote workspace (${mirror.remoteRoot}) -> ssh://${mirror.sshTarget}:${mirror.sshPort ?? 22}`,
        )
        this.disposeSession('retarget')
        this.lastProbeReport = undefined
        this.lastError = undefined
        this.resolvedServer = undefined
        this.serverCommand = undefined
        this.config = {
          ...this.config,
          transport: 'ssh',
          sshTarget: mirror.sshTarget,
          sshPort: mirror.sshPort,
          remoteRoot: mirror.remoteRoot,
          localRoot: mirror.mirrorDir,
        }
      }
      return
    }

    // 2. Zero-config auto project-root discovery & multi-project switching when running directly on Linux/WSL
    if (this.config.transport === 'local' && inputPath.startsWith('/')) {
      const isExternalLib =
        inputPath.includes('/site-packages/')
        || inputPath.includes('/dist-packages/')
        || inputPath.includes('/typeshed/')
        || inputPath.includes('/.venv/')
        || inputPath.startsWith('/usr/')
      if (!isExternalLib) {
        const curRoot = this.config.remoteRoot
        const insideCurrent = curRoot && (inputPath === curRoot || inputPath.startsWith(`${curRoot}/`))
        if (!insideCurrent) {
          const discovered = discoverLocalProjectRoot(inputPath)
          if (discovered && discovered !== curRoot) {
            this.log('info', `Auto-detected local Python project root: ${discovered}`)
            if (curRoot) {
              this.disposeSession('retarget')
              this.lastProbeReport = undefined
              this.lastError = undefined
              this.resolvedServer = undefined
              this.serverCommand = undefined
            }
            this.config = { ...this.config, remoteRoot: discovered }
          }
        }
      }
    }
  }

  /**
   * Probe the target host (auto-bound to `inputPath` if provided) for Python LSP servers & install tools.
   */
  async probe(inputPath?: string): Promise<LspProbeReport> {
    this.bindTargetForPath(inputPath)
    const report = await probeRemoteLspEnvironment(this.config)
    this.lastProbeReport = report
    if (report.resolved && !this.resolvedServer) {
      this.resolvedServer = report.resolved.serverName
      this.serverCommand = report.resolved.command
    }
    return report
  }

  /**
   * Opt-in one-click installation of the recommended Python LSP server on the target host.
   * Optional `indexUrl` overrides the PyPI mirror (e.g. TUNA or a custom corporate mirror).
   */
  async installRecommendedLsp(inputPath?: string, indexUrl?: string): Promise<InstallLspResult> {
    this.bindTargetForPath(inputPath)
    const report = await probeRemoteLspEnvironment(this.config)
    this.lastProbeReport = report
    if (report.resolved) {
      await this.ensureStarted().catch(() => {})
      return {
        ok: true,
        command: '(already installed)',
        exitCode: 0,
        stdout: `Already installed: ${report.resolved.command}`,
        stderr: '',
        status: this.getStatus(),
      }
    }
    const baseCmd = report.recommendedInstallCommand
    if (!baseCmd) {
      return {
        ok: false,
        command: '',
        exitCode: 1,
        stdout: '',
        stderr: report.recommendedInstallReason || 'No supported installer found on target host.',
        status: this.getStatus(),
      }
    }

    const cmd = applyIndexUrlToInstallCommand(baseCmd, indexUrl)
    this.log('info', `Installing Python LSP on ${formatTargetLabel(this.config)}: ${cmd}`)
    const installRes = await installRemoteLspOnHost(this.config, cmd)
    // Re-probe and start LSP if installation succeeded
    const postReport = await probeRemoteLspEnvironment(this.config).catch(() => report)
    this.lastProbeReport = postReport
    if (installRes.ok && postReport.resolved) {
      this.lastError = undefined
      try {
        await this.restart()
      } catch {
        // Status will capture any startup error
      }
    }
    return {
      ok: installRes.ok && Boolean(postReport.resolved),
      command: cmd,
      exitCode: installRes.exitCode,
      stdout: installRes.stdout,
      stderr: installRes.stderr,
      status: this.getStatus(),
    }
  }

  /**
   * Ensure a Python file is opened and up-to-date in the remote LSP.
   * If text is omitted, reads the file directly from the remote host.
   */
  async syncDocument(inputPath: string, text?: string): Promise<OpenDocState> {
    this.bindTargetForPath(inputPath)

    await this.ensureStarted()
    const rpc = this.rpc
    if (!rpc) throw new Error('LSP session is not connected')

    const remotePath = mapToRemotePosixPath(inputPath, this.config)
    const uri = posixPathToUri(remotePath)

    let content = text
    if (content === undefined) {
      const existing = this.openDocs.get(uri)
      if (existing) return existing
      const loaded = await readRemoteFile(this.config, remotePath)
      content = loaded.text
    }

    const existing = this.openDocs.get(uri)
    if (!existing) {
      const doc: OpenDocState = { uri, remotePath, version: 1, text: content }
      this.openDocs.set(uri, doc)
      rpc.notify('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: 'python',
          version: doc.version,
          text: content,
        },
      })
      return doc
    }

    if (existing.text !== content) {
      existing.version += 1
      existing.text = content
      rpc.notify('textDocument/didChange', {
        textDocument: { uri, version: existing.version },
        contentChanges: [{ text: content }],
      })
    }
    return existing
  }

  async definition(inputPath: string, position: LspPosition, text?: string): Promise<ResolvedLocation[]> {
    const doc = await this.syncDocument(inputPath, text)
    const rpc = this.rpc
    if (!rpc) throw new Error('LSP session is not connected')

    const t0 = Date.now()
    const raw = await rpc.request<RawLocation | RawLocation[] | RawLocationLink[] | null>(
      'textDocument/definition',
      {
        textDocument: { uri: doc.uri },
        position,
      },
    )
    this.lastLatencyMs = Date.now() - t0
    return this.normalizeLocations(raw, false)
  }

  async references(
    inputPath: string,
    position: LspPosition,
    includeDeclaration = true,
    text?: string,
  ): Promise<ResolvedLocation[]> {
    const doc = await this.syncDocument(inputPath, text)
    const rpc = this.rpc
    if (!rpc) throw new Error('LSP session is not connected')

    const t0 = Date.now()
    const raw = await rpc.request<RawLocation[] | null>('textDocument/references', {
      textDocument: { uri: doc.uri },
      position,
      context: { includeDeclaration },
    })
    this.lastLatencyMs = Date.now() - t0
    return this.normalizeLocations(raw, true)
  }

  async hover(inputPath: string, position: LspPosition, text?: string): Promise<HoverResult | null> {
    const doc = await this.syncDocument(inputPath, text)
    const rpc = this.rpc
    if (!rpc) throw new Error('LSP session is not connected')

    const t0 = Date.now()
    const raw = await rpc.request<{ contents?: unknown; range?: LspRange } | null>('textDocument/hover', {
      textDocument: { uri: doc.uri },
      position,
    })
    this.lastLatencyMs = Date.now() - t0
    if (!raw || !raw.contents) return null

    const contents = extractHoverContents(raw.contents)
    if (contents.length === 0) return null
    return { contents, range: raw.range }
  }

  async documentSymbols(inputPath: string, text?: string): Promise<SymbolItem[]> {
    const doc = await this.syncDocument(inputPath, text)
    const rpc = this.rpc
    if (!rpc) throw new Error('LSP session is not connected')

    const t0 = Date.now()
    const raw = await rpc.request<unknown[] | null>('textDocument/documentSymbol', {
      textDocument: { uri: doc.uri },
    })
    this.lastLatencyMs = Date.now() - t0
    if (!Array.isArray(raw)) return []
    return normalizeSymbols(raw)
  }

  private async normalizeLocations(
    raw: RawLocation | RawLocation[] | RawLocationLink[] | null | undefined,
    withPreview: boolean,
  ): Promise<ResolvedLocation[]> {
    if (!raw) return []
    const items = Array.isArray(raw) ? raw : [raw]
    const resolved: ResolvedLocation[] = []

    for (const item of items) {
      if (!item || typeof item !== 'object') continue
      let uri: string
      let range: LspRange
      if ('targetUri' in item) {
        uri = item.targetUri
        range = item.targetSelectionRange ?? item.targetRange
      } else {
        uri = item.uri
        range = item.range
      }
      if (!uri || !range) continue
      const remotePath = uriToPosixPath(uri)
      const { relativePath, external } = computeRelativePath(remotePath, this.config.remoteRoot)
      resolved.push({
        remotePath,
        uri,
        relativePath,
        external,
        range,
      })
    }

    if (withPreview && resolved.length > 0) {
      const previewMap = await readRemoteLinePreviews(
        this.config,
        resolved.map((loc) => ({ remotePath: loc.remotePath, line: loc.range.start.line })),
      )
      for (const loc of resolved) {
        const preview = previewMap.get(`${loc.remotePath}:${loc.range.start.line}`)
        if (preview !== undefined) loc.preview = preview
      }
    }

    return resolved
  }
}

function extractHoverContents(contents: unknown): string[] {
  if (typeof contents === 'string') return contents.trim() ? [contents] : []
  if (Array.isArray(contents)) {
    return contents.flatMap((c) => extractHoverContents(c))
  }
  if (contents && typeof contents === 'object') {
    const obj = contents as { kind?: string; value?: string; language?: string }
    if (typeof obj.value === 'string') {
      if (obj.language) {
        return [`\`\`\`${obj.language}\n${obj.value}\n\`\`\``]
      }
      return obj.value.trim() ? [obj.value] : []
    }
  }
  return []
}

function normalizeSymbols(items: unknown[]): SymbolItem[] {
  const out: SymbolItem[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name : ''
    const kind = typeof rec.kind === 'number' ? rec.kind : 0
    if (!name) continue

    // Hierarchical DocumentSymbol
    if (rec.range && typeof rec.range === 'object') {
      out.push({
        name,
        detail: typeof rec.detail === 'string' ? rec.detail : undefined,
        kind,
        range: rec.range as LspRange,
        selectionRange: (rec.selectionRange as LspRange | undefined) ?? (rec.range as LspRange),
        children: Array.isArray(rec.children) ? normalizeSymbols(rec.children) : undefined,
      })
      continue
    }

    // Flat SymbolInformation fallback
    if (rec.location && typeof rec.location === 'object') {
      const loc = rec.location as { range?: LspRange }
      if (loc.range) {
        out.push({
          name,
          kind,
          range: loc.range,
          selectionRange: loc.range,
        })
      }
    }
  }
  return out
}
