import { useCallback, useEffect, useRef, useState } from 'react'
import {
  applyIndexUrlToInstallCommand,
  PYPI_MIRROR_PRESETS,
  type LspProbeReport,
  type LspStatusSnapshot,
  type RemotePyLspConfig,
  type ResolvedLocation,
  type SymbolItem,
} from '../shared/protocol.ts'
import { PyNavApiError, remotePyLspApi } from './api.ts'
import {
  detectMonacoTheme,
  ensureMonacoSetup,
  ensureRemoteModel,
  monaco,
  registerEditorBinding,
} from './monaco-setup.ts'

export interface NavEntry {
  remotePath: string
  displayPath: string
  text: string
  line: number
  column: number
  external: boolean
}

export interface PythonLspEditorProps {
  /** Initial file path (either POSIX remote path or DSH workspace/UNC path). */
  initialPath: string
  /** Optional initial text already loaded by DSH DocumentPreview. */
  initialText?: string
  /** Optional target line (1-based) to reveal on load or navigation. */
  initialLine?: number
  /** Whether word wrap is enabled. */
  wrap?: boolean
  /** Optional callback to also open a project file as a separate DSH sidebar tab. */
  onOpenInSidebarTab?: (remotePath: string, line: number) => void
  /** Optional callback when the currently displayed remote path changes. */
  onActivePathChange?: (remotePath: string) => void
  /** Optional external status snapshot (shared with workbench). */
  externalStatus?: LspStatusSnapshot | null
  /** Optional callback when user updates config from inline settings drawer. */
  onStatusChange?: (status: LspStatusSnapshot) => void
}

function flattenSymbols(items: SymbolItem[], prefix = ''): Array<{ label: string; line: number; col: number }> {
  const out: Array<{ label: string; line: number; col: number }> = []
  for (const s of items) {
    const label = prefix ? `${prefix}.${s.name}` : s.name
    out.push({
      label,
      line: s.selectionRange.start.line + 1,
      col: s.selectionRange.start.character + 1,
    })
    if (s.children?.length) {
      out.push(...flattenSymbols(s.children, label))
    }
  }
  return out
}

export function PythonLspEditor({
  initialPath,
  initialText,
  initialLine,
  wrap = false,
  onOpenInSidebarTab,
  onActivePathChange,
  externalStatus,
  onStatusChange,
}: PythonLspEditorProps) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)

  const [history, setHistory] = useState<NavEntry[]>([])
  const [historyIdx, setHistoryIdx] = useState(-1)
  const [symbols, setSymbols] = useState<Array<{ label: string; line: number; col: number }>>([])
  const [refsPanel, setRefsPanel] = useState<{ symbol: string; locations: ResolvedLocation[] } | null>(null)
  const [status, setStatus] = useState<LspStatusSnapshot | null>(externalStatus ?? null)
  const [probeReport, setProbeReport] = useState<LspProbeReport | null>(externalStatus?.probeReport ?? null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [installingLsp, setInstallingLsp] = useState(false)
  const [installLog, setInstallLog] = useState<string | null>(null)
  const [mirrorPreset, setMirrorPreset] = useState<string>('default')
  const [customMirrorUrl, setCustomMirrorUrl] = useState<string>('')
  const [loadingFile, setLoadingFile] = useState(false)
  const [showConfig, setShowConfig] = useState(false)
  const [draftConfig, setDraftConfig] = useState<Partial<RemotePyLspConfig>>({})
  const [savingConfig, setSavingConfig] = useState(false)

  const currentEntry = historyIdx >= 0 ? history[historyIdx] : undefined
  const activePathRef = useRef<string>('')
  const suppressCursorHistoryRef = useRef<boolean>(false)
  const historyIdxRef = useRef<number>(-1)
  historyIdxRef.current = historyIdx

  const recordError = useCallback((err: unknown) => {
    setErrorMsg(err instanceof Error ? err.message : String(err))
    if (err instanceof PyNavApiError && err.status) {
      setStatus(err.status)
      if (err.status.probeReport) setProbeReport(err.status.probeReport)
      onStatusChange?.(err.status)
    }
  }, [onStatusChange])

  useEffect(() => {
    if (externalStatus) {
      setStatus(externalStatus)
      if (externalStatus.probeReport) setProbeReport(externalStatus.probeReport)
    }
  }, [externalStatus])

  const refreshStatus = useCallback(async () => {
    try {
      const s = await remotePyLspApi.status()
      setStatus(s)
      if (s.probeReport) setProbeReport(s.probeReport)
      setDraftConfig(s.config)
      onStatusChange?.(s)
    } catch (err) {
      recordError(err)
    }
  }, [onStatusChange, recordError])

  useEffect(() => {
    void refreshStatus()
  }, [refreshStatus])

  const revealInEditor = useCallback((line: number, column: number) => {
    const editor = editorRef.current
    if (!editor) return
    const pos = { lineNumber: Math.max(1, line), column: Math.max(1, column) }
    suppressCursorHistoryRef.current = true
    try {
      editor.setPosition(pos)
      editor.revealPositionInCenter(pos)
      editor.focus()
    } finally {
      suppressCursorHistoryRef.current = false
    }
  }, [])

  const attachEntryToEditor = useCallback(
    async (entry: NavEntry) => {
      activePathRef.current = entry.remotePath
      onActivePathChange?.(entry.remotePath)

      const model = await ensureRemoteModel(entry.remotePath, entry.text)
      const editor = editorRef.current
      if (editor && editor.getModel() !== model) {
        editor.setModel(model)
      }
      revealInEditor(entry.line, entry.column)

      // Sync to remote LSP & fetch outline symbols asynchronously
      try {
        await remotePyLspApi.syncDocument(entry.remotePath, entry.text)
        const [syms, st] = await Promise.all([
          remotePyLspApi.symbols(entry.remotePath, entry.text).catch(() => [] as SymbolItem[]),
          remotePyLspApi.status().catch(() => null),
        ])
        setSymbols(flattenSymbols(syms))
        if (st) {
          setStatus(st)
          if (st.probeReport) setProbeReport(st.probeReport)
          onStatusChange?.(st)
        }
        setErrorMsg(null)
      } catch (err) {
        recordError(err)
      }
    },
    [onActivePathChange, onStatusChange, recordError, revealInEditor],
  )

  const navigateTo = useCallback(
    async (target: { remotePath: string; line: number; column: number; knownText?: string }) => {
      // Save current cursor into current history entry before pushing
      const editor = editorRef.current
      const curPos = editor?.getPosition()

      setLoadingFile(true)
      setErrorMsg(null)
      try {
        let text = target.knownText
        let resolvedPath = target.remotePath
        let displayPath = target.remotePath
        let external = false

        if (text === undefined) {
          const loaded = await remotePyLspApi.readFile(target.remotePath)
          text = loaded.text
          resolvedPath = loaded.remotePath
          displayPath = loaded.relativePath ?? loaded.remotePath
          external = loaded.external
        } else {
          // Resolve canonical remote path via syncDocument if possible
          try {
            const synced = await remotePyLspApi.syncDocument(target.remotePath, text)
            resolvedPath = synced.remotePath
            const root = status?.remoteRoot
            if (root && resolvedPath.startsWith(`${root}/`)) {
              displayPath = resolvedPath.slice(root.length + 1)
            } else {
              displayPath = resolvedPath
            }
          } catch {
            // Keep provided path when LSP hasn't connected yet
          }
        }

        const nextEntry: NavEntry = {
          remotePath: resolvedPath,
          displayPath,
          text,
          line: Math.max(1, target.line),
          column: Math.max(1, target.column),
          external,
        }

        setHistory((prev) => {
          const sliced = prev.slice(0, historyIdx + 1)
          if (sliced.length > 0 && curPos) {
            const last = sliced[sliced.length - 1]
            sliced[sliced.length - 1] = { ...last, line: curPos.lineNumber, column: curPos.column }
          }
          // Avoid pushing duplicate consecutive entries on same file & line
          const tail = sliced[sliced.length - 1]
          if (tail && tail.remotePath === nextEntry.remotePath && tail.line === nextEntry.line) {
            sliced[sliced.length - 1] = nextEntry
            setHistoryIdx(sliced.length - 1)
            return sliced
          }
          const updated = [...sliced, nextEntry]
          setHistoryIdx(updated.length - 1)
          return updated
        })

        await attachEntryToEditor(nextEntry)
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err))
      } finally {
        setLoadingFile(false)
      }
    },
    [attachEntryToEditor, historyIdx, status?.remoteRoot],
  )

  const navigateToRef = useRef(navigateTo)
  navigateToRef.current = navigateTo

  const goBack = useCallback(() => {
    if (historyIdx <= 0) return
    const nextIdx = historyIdx - 1
    setHistoryIdx(nextIdx)
    const entry = history[nextIdx]
    if (entry) void attachEntryToEditor(entry)
  }, [attachEntryToEditor, history, historyIdx])

  const goForward = useCallback(() => {
    if (historyIdx < 0 || historyIdx >= history.length - 1) return
    const nextIdx = historyIdx + 1
    setHistoryIdx(nextIdx)
    const entry = history[nextIdx]
    if (entry) void attachEntryToEditor(entry)
  }, [attachEntryToEditor, history, historyIdx])

  const goBackRef = useRef(goBack)
  goBackRef.current = goBack
  const goForwardRef = useRef(goForward)
  goForwardRef.current = goForward

  // Initialize Monaco editor instance once
  useEffect(() => {
    const host = containerRef.current
    if (!host) return

    ensureMonacoSetup()
    const editor = monaco.editor.create(host, {
      language: 'python',
      theme: detectMonacoTheme(),
      readOnly: true,
      automaticLayout: true,
      minimap: { enabled: false },
      fontSize: 13,
      lineHeight: 20,
      scrollBeyondLastLine: false,
      wordWrap: wrap ? 'on' : 'off',
      renderLineHighlight: 'all',
      gotoLocation: {
        multipleDefinitions: 'peek',
        multipleReferences: 'peek',
      },
      contextmenu: true,
      smoothScrolling: true,
    })
    editorRef.current = editor

    // Alt+Left / Alt+Right navigation history
    editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.LeftArrow, () => goBackRef.current())
    editor.addCommand(monaco.KeyMod.Alt | monaco.KeyCode.RightArrow, () => goForwardRef.current())

    // Record explicit user cursor clicks (>= 5 lines away) into Back/Forward navigation history
    const disposeCursorHistory = editor.onDidChangeCursorPosition((ev) => {
      if (suppressCursorHistoryRef.current) return
      if (ev.reason !== monaco.editor.CursorChangeReason.Explicit) return
      const line = ev.position.lineNumber
      const column = ev.position.column
      setHistory((prev) => {
        const idx = historyIdxRef.current
        if (idx < 0 || idx >= prev.length) return prev
        const cur = prev[idx]
        if (!cur || cur.remotePath !== activePathRef.current) return prev
        if (cur.line === line && cur.column === column) return prev
        if (Math.abs(cur.line - line) < 5) {
          const next = prev.slice()
          next[idx] = { ...cur, line, column }
          return next
        }
        const sliced = prev.slice(0, idx + 1)
        sliced.push({ ...cur, line, column })
        if (sliced.length > 80) sliced.shift()
        const nextIdx = sliced.length - 1
        historyIdxRef.current = nextIdx
        setHistoryIdx(nextIdx)
        return sliced
      })
    })

    const disposeBinding = registerEditorBinding(editor, {
      getPath: () => activePathRef.current,
      onNavigate: (target) => {
        void navigateToRef.current(target)
      },
      onReferencesResult: (locations, symbol) => {
        setRefsPanel({ symbol, locations })
      },
    })

    // Watch theme attribute changes
    const observer = new MutationObserver(() => {
      monaco.editor.setTheme(detectMonacoTheme())
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-color-scheme', 'class'],
    })

    return () => {
      observer.disconnect()
      disposeCursorHistory.dispose()
      disposeBinding()
      editor.dispose()
      editorRef.current = null
    }
  }, [])

  // Mouse side buttons (XButton1=3 Back, XButton2=4 Forward) and BrowserBack/BrowserForward keys
  useEffect(() => {
    const root = rootRef.current
    if (!root) return

    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return
      e.preventDefault()
      e.stopPropagation()
      if (e.button === 3) goBackRef.current()
      else goForwardRef.current()
    }
    const onSuppress = (e: MouseEvent) => {
      if (e.button !== 3 && e.button !== 4) return
      e.preventDefault()
      e.stopPropagation()
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'BrowserBack') {
        e.preventDefault()
        e.stopPropagation()
        goBackRef.current()
      } else if (e.key === 'BrowserForward') {
        e.preventDefault()
        e.stopPropagation()
        goForwardRef.current()
      }
    }

    root.addEventListener('mousedown', onMouseDown, true)
    root.addEventListener('mouseup', onSuppress, true)
    root.addEventListener('auxclick', onSuppress, true)
    root.addEventListener('keydown', onKeyDown, true)
    return () => {
      root.removeEventListener('mousedown', onMouseDown, true)
      root.removeEventListener('mouseup', onSuppress, true)
      root.removeEventListener('auxclick', onSuppress, true)
      root.removeEventListener('keydown', onKeyDown, true)
    }
  }, [])

  // Update wordWrap reactively
  useEffect(() => {
    editorRef.current?.updateOptions({ wordWrap: wrap ? 'on' : 'off' })
  }, [wrap])

  // Load initial / changed file props (skip if already navigated here internally so target line isn't reset)
  useEffect(() => {
    if (!initialPath) return
    if (
      activePathRef.current === initialPath &&
      initialText === undefined &&
      initialLine === undefined
    ) {
      return
    }
    void navigateToRef.current({
      remotePath: initialPath,
      line: initialLine ?? 1,
      column: 1,
      knownText: initialText,
    })
  }, [initialPath, initialText, initialLine])

  const triggerDefinition = useCallback(async () => {
    const editor = editorRef.current
    if (!editor || !currentEntry) return
    const pos = editor.getPosition()
    if (!pos) return
    try {
      const locs = await remotePyLspApi.definition(
        currentEntry.remotePath,
        { line: pos.lineNumber - 1, character: pos.column - 1 },
        editor.getValue(),
      )
      if (locs.length === 0) {
        setErrorMsg('No definition found at cursor')
        return
      }
      const first = locs[0]
      await navigateTo({
        remotePath: first.remotePath,
        line: first.range.start.line + 1,
        column: first.range.start.character + 1,
      })
    } catch (err) {
      recordError(err)
    }
  }, [currentEntry, navigateTo, recordError])

  const triggerReferences = useCallback(async () => {
    const editor = editorRef.current
    if (!editor || !currentEntry) return
    const pos = editor.getPosition()
    if (!pos) return
    try {
      const locs = await remotePyLspApi.references(
        currentEntry.remotePath,
        { line: pos.lineNumber - 1, character: pos.column - 1 },
        true,
        editor.getValue(),
      )
      const word = editor.getModel()?.getWordAtPosition(pos)?.word ?? 'symbol'
      setRefsPanel({ symbol: word, locations: locs })
      // Also open Monaco's native Peek References widget for IDE-like experience
      editor.trigger('dsh-py-nav', 'editor.action.referenceSearch.trigger', null)
    } catch (err) {
      recordError(err)
    }
  }, [currentEntry, recordError])

  const handleProbe = useCallback(async () => {
    setErrorMsg(null)
    setInstallLog(null)
    try {
      const { probe, status: nextStatus } = await remotePyLspApi.probe(currentEntry?.remotePath)
      setProbeReport(probe)
      setStatus(nextStatus)
      onStatusChange?.(nextStatus)
      if (!probe.resolved) {
        setErrorMsg(
          `No Python LSP server found on ${probe.targetLabel}.`
          + (probe.recommendedInstallCommand ? ` Recommended: ${probe.recommendedInstallCommand}` : ''),
        )
      }
    } catch (err) {
      recordError(err)
    }
  }, [currentEntry?.remotePath, onStatusChange, recordError])

  const activeMirrorUrl =
    mirrorPreset === 'custom'
      ? customMirrorUrl.trim() || undefined
      : PYPI_MIRROR_PRESETS.find((p) => p.id === mirrorPreset)?.url || undefined

  const effectiveInstallCommand = (() => {
    const base = probeReport?.recommendedInstallCommand
    if (!base) return ''
    try {
      return applyIndexUrlToInstallCommand(base, activeMirrorUrl)
    } catch {
      return base
    }
  })()

  const handleOneClickInstall = useCallback(async () => {
    setInstallingLsp(true)
    setInstallLog(`$ ${effectiveInstallCommand}\n正在目标机器执行安装，请稍候…`)
    try {
      const res = await remotePyLspApi.install(currentEntry?.remotePath, activeMirrorUrl)
      setStatus(res.status)
      if (res.status.probeReport) setProbeReport(res.status.probeReport)
      onStatusChange?.(res.status)
      if (res.ok) {
        setErrorMsg(null)
        setInstallLog(null)
        if (currentEntry) {
          await attachEntryToEditor(currentEntry)
        }
      } else {
        const out = [res.stderr, res.stdout].filter(Boolean).join('\n').trim()
        setInstallLog(`安装失败 (exit ${res.exitCode}): ${out.slice(-600) || '(无输出)'}`)
      }
    } catch (err) {
      setInstallLog(`安装请求失败: ${err instanceof Error ? err.message : String(err)}`)
    } finally {
      setInstallingLsp(false)
    }
  }, [activeMirrorUrl, attachEntryToEditor, currentEntry, effectiveInstallCommand, onStatusChange])

  const handleSaveConfig = useCallback(async () => {
    setSavingConfig(true)
    setErrorMsg(null)
    try {
      const updated = await remotePyLspApi.updateConfig(draftConfig)
      setStatus(updated)
      if (updated.probeReport) setProbeReport(updated.probeReport)
      setDraftConfig(updated.config)
      onStatusChange?.(updated)
      setShowConfig(false)
      if (currentEntry) {
        await attachEntryToEditor(currentEntry)
      }
    } catch (err) {
      recordError(err)
    } finally {
      setSavingConfig(false)
    }
  }, [attachEntryToEditor, currentEntry, draftConfig, onStatusChange, recordError])

  const dotClass =
    status?.state === 'ready'
      ? 'dsh-pylsp-dot-ready'
      : status?.state === 'starting'
        ? 'dsh-pylsp-dot-starting'
        : status?.state === 'error'
          ? 'dsh-pylsp-dot-error'
          : 'dsh-pylsp-dot-idle'

  return (
    <div className="dsh-pylsp-root" ref={rootRef} data-dsh-py-nav-editor>
      <div className="dsh-pylsp-toolbar">
        <button
          type="button"
          className="dsh-pylsp-btn"
          title="Navigate Back (Alt+Left / Mouse Back)"
          disabled={historyIdx <= 0}
          onClick={goBack}
        >
          ←
        </button>
        <button
          type="button"
          className="dsh-pylsp-btn"
          title="Navigate Forward (Alt+Right / Mouse Forward)"
          disabled={historyIdx < 0 || historyIdx >= history.length - 1}
          onClick={goForward}
        >
          →
        </button>

        <span
          className="dsh-pylsp-breadcrumb"
          title={currentEntry?.remotePath ?? initialPath}
          data-pylsp-current-path={currentEntry?.remotePath ?? initialPath}
        >
          {loadingFile ? 'Loading…' : currentEntry?.displayPath ?? initialPath}
        </span>

        {currentEntry?.external && (
          <span className="dsh-pylsp-badge dsh-pylsp-badge-ext" title="External library / site-packages (read-only)">
            EXT · RO
          </span>
        )}

        {symbols.length > 0 && (
          <select
            className="dsh-pylsp-select"
            aria-label="Document Outline"
            defaultValue=""
            onChange={(e) => {
              const idx = Number(e.target.value)
              const sym = symbols[idx]
              if (sym) revealInEditor(sym.line, sym.col)
            }}
          >
            <option value="">Outline ({symbols.length})</option>
            {symbols.map((s, i) => (
              <option key={`${s.label}-${s.line}-${i}`} value={i}>
                {s.label} :{s.line}
              </option>
            ))}
          </select>
        )}

        <button
          type="button"
          className="dsh-pylsp-btn"
          title="Go to Definition (F12 or Ctrl+Click)"
          onClick={() => void triggerDefinition()}
          data-pylsp-action="definition"
        >
          Def (F12)
        </button>
        <button
          type="button"
          className="dsh-pylsp-btn"
          title="Find All References (Shift+F12)"
          onClick={() => void triggerReferences()}
          data-pylsp-action="references"
        >
          Refs
        </button>

        {onOpenInSidebarTab && currentEntry && !currentEntry.external && (
          <button
            type="button"
            className="dsh-pylsp-btn"
            title="Open current file in a dedicated DSH tab"
            onClick={() => onOpenInSidebarTab(currentEntry.remotePath, currentEntry.line)}
          >
            Open Tab
          </button>
        )}

        <button
          type="button"
          className="dsh-pylsp-badge"
          title="Configure Python Nav LSP connection"
          onClick={() => {
            setDraftConfig(status?.config ?? {})
            setShowConfig((v) => !v)
          }}
          data-pylsp-status={status?.state ?? 'idle'}
          style={{ cursor: 'pointer', background: 'transparent', color: 'inherit' }}
        >
          <span className={`dsh-pylsp-dot ${dotClass}`} />
          <span>
            {status
              ? `${status.targetLabel} · ${status.resolvedServer ?? status.config.server}${
                  status.lastLatencyMs !== undefined ? ` · ${status.lastLatencyMs}ms` : ''
                }`
              : 'LSP'}
          </span>
        </button>
      </div>

      {showConfig && (
        <div className="dsh-pylsp-config-panel" data-pylsp-config-panel>
          <div className="dsh-pylsp-field">
            <label>Transport</label>
            <select
              value={draftConfig.transport ?? 'wsl'}
              onChange={(e) =>
                setDraftConfig((c) => ({ ...c, transport: e.target.value as RemotePyLspConfig['transport'] }))
              }
            >
              <option value="wsl">WSL (Windows Subsystem for Linux)</option>
              <option value="ssh">SSH (Remote Linux Server)</option>
              <option value="local">Local POSIX</option>
            </select>
          </div>

          {draftConfig.transport === 'wsl' && (
            <div className="dsh-pylsp-field">
              <label>WSL Distro</label>
              <input
                value={draftConfig.wslDistro ?? 'Ubuntu'}
                onChange={(e) => setDraftConfig((c) => ({ ...c, wslDistro: e.target.value }))}
                placeholder="Ubuntu"
              />
            </div>
          )}

          {draftConfig.transport === 'ssh' && (
            <div className="dsh-pylsp-field">
              <label>SSH Target</label>
              <input
                value={draftConfig.sshTarget ?? ''}
                onChange={(e) => setDraftConfig((c) => ({ ...c, sshTarget: e.target.value }))}
                placeholder="ubuntu@10.0.0.5"
              />
            </div>
          )}

          <div className="dsh-pylsp-field">
            <label>Remote Project Root</label>
            <input
              value={draftConfig.remoteRoot ?? ''}
              onChange={(e) => setDraftConfig((c) => ({ ...c, remoteRoot: e.target.value }))}
              placeholder="/home/grizz/py-lsp-demo"
            />
          </div>

          <div className="dsh-pylsp-field">
            <label>LSP Engine (or absolute path)</label>
            <input
              list="dsh-pylsp-server-presets"
              value={draftConfig.server ?? 'auto'}
              onChange={(e) =>
                setDraftConfig((c) => ({ ...c, server: e.target.value as RemotePyLspConfig['server'] }))
              }
              placeholder="auto / ty / basedpyright / /abs/path/ty"
            />
            <datalist id="dsh-pylsp-server-presets">
              <option value="auto" />
              <option value="ty" />
              <option value="basedpyright" />
              <option value="pyright" />
            </datalist>
          </div>

          <div className="dsh-pylsp-field" style={{ justifyContent: 'flex-end', flexDirection: 'row', alignItems: 'flex-end', gap: 6 }}>
            <button
              type="button"
              className="dsh-pylsp-btn dsh-pylsp-btn-primary"
              disabled={savingConfig}
              onClick={() => void handleSaveConfig()}
            >
              {savingConfig ? 'Connecting…' : 'Save & Connect'}
            </button>
            <button type="button" className="dsh-pylsp-btn" onClick={() => void handleProbe()}>
              Probe Env
            </button>
            <button type="button" className="dsh-pylsp-btn" onClick={() => setShowConfig(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="dsh-pylsp-banner" data-pylsp-error>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ whiteSpace: 'pre-wrap', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: 11 }}>
              {errorMsg}
            </div>
            {probeReport && !probeReport.resolved && probeReport.recommendedInstallCommand && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <select
                    className="dsh-pylsp-select"
                    aria-label="PyPI Mirror"
                    value={mirrorPreset}
                    onChange={(e) => setMirrorPreset(e.target.value)}
                  >
                    {PYPI_MIRROR_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.label}
                      </option>
                    ))}
                  </select>
                  {mirrorPreset === 'custom' && (
                    <input
                      type="text"
                      className="dsh-py-lsp-rw-setup-input"
                      style={{ width: 240 }}
                      value={customMirrorUrl}
                      onChange={(e) => setCustomMirrorUrl(e.target.value)}
                      placeholder="https://pypi.tuna.tsinghua.edu.cn/simple"
                    />
                  )}
                  <button
                    type="button"
                    className="dsh-pylsp-btn dsh-pylsp-btn-primary"
                    disabled={installingLsp}
                    onClick={() => void handleOneClickInstall()}
                  >
                    {installingLsp ? '正在安装…' : `一键安装 (${probeReport.targetLabel})`}
                  </button>
                  <button
                    type="button"
                    className="dsh-pylsp-btn"
                    onClick={() => void navigator.clipboard?.writeText(effectiveInstallCommand)}
                  >
                    复制命令
                  </button>
                  <button
                    type="button"
                    className="dsh-pylsp-btn"
                    onClick={() => void handleProbe()}
                  >
                    重新检测
                  </button>
                </div>
                {activeMirrorUrl && (
                  <code style={{ fontSize: 10.5, opacity: 0.9 }}>{effectiveInstallCommand}</code>
                )}
              </div>
            )}
            {installLog && (
              <pre style={{ margin: '6px 0 0', fontSize: 10.5, whiteSpace: 'pre-wrap', opacity: 0.9 }}>
                {installLog}
              </pre>
            )}
          </div>
          <button type="button" className="dsh-pylsp-btn" onClick={() => setErrorMsg(null)}>
            Dismiss
          </button>
        </div>
      )}

      <div className="dsh-pylsp-editor-wrap" ref={containerRef} />

      {refsPanel && (
        <div className="dsh-pylsp-refs-panel" data-pylsp-refs-panel>
          <div className="dsh-pylsp-refs-header">
            <span>
              References for <code>{refsPanel.symbol}</code> ({refsPanel.locations.length})
            </span>
            <button type="button" className="dsh-pylsp-btn" onClick={() => setRefsPanel(null)}>
              Close
            </button>
          </div>
          <div className="dsh-pylsp-refs-list">
            {refsPanel.locations.length === 0 ? (
              <div style={{ padding: '8px 10px', opacity: 0.7, fontSize: 12 }}>No references found.</div>
            ) : (
              refsPanel.locations.map((loc, idx) => (
                <button
                  type="button"
                  key={`${loc.remotePath}:${loc.range.start.line}:${loc.range.start.character}:${idx}`}
                  className="dsh-pylsp-ref-row"
                  onClick={() =>
                    void navigateTo({
                      remotePath: loc.remotePath,
                      line: loc.range.start.line + 1,
                      column: loc.range.start.character + 1,
                    })
                  }
                >
                  <span className="dsh-pylsp-ref-loc">
                    {(loc.relativePath ?? loc.remotePath)}:{loc.range.start.line + 1}
                  </span>
                  {loc.preview && <span className="dsh-pylsp-ref-code">{loc.preview}</span>}
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  )
}
