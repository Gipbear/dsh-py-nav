import {
  applyIndexUrlToInstallCommand,
  PYPI_MIRROR_PRESETS,
  type HoverResult,
  type LspPosition,
  type LspProbeReport,
  type ResolvedLocation,
} from '../shared/protocol.ts'
import { PyNavApiError, remotePyLspApi } from './api.ts'

export interface DshRemoteBridgeDeps {
  openRemoteFile: (sessionId: string | null, remotePath: string, line: number) => void
}

interface NavPoint {
  sessionId: string | null
  remotePath: string
  line: number
}

const PY_FILE_RE = /\.pyi?$/i
const IDENT_CHAR_RE = /[A-Za-z0-9_]/

function isPythonFilePath(filePath: string | null | undefined): filePath is string {
  return typeof filePath === 'string' && PY_FILE_RE.test(filePath.trim())
}

function getSessionIdFor(el: Element): string | null {
  const fromSidebar = el.closest('[data-sidebar-right-session]')?.getAttribute('data-sidebar-right-session')
  if (fromSidebar) return fromSidebar
  const fromIde = document.querySelector('[data-rw-ide-shell]')?.getAttribute('data-rw-ide-shell')
  return fromIde || null
}

function findRwFileContainer(target: EventTarget | null): { el: HTMLElement; path: string } | null {
  if (!(target instanceof Node)) return null
  const elem = target instanceof Element ? target : target.parentElement
  const container = elem?.closest('[data-rw-file]') as HTMLElement | null
  if (!container) return null
  const path = container.getAttribute('data-rw-file')
  if (!isPythonFilePath(path)) return null
  return { el: container, path }
}

function positionFromTextarea(ta: HTMLTextAreaElement): { pos: LspPosition; text: string; word: string } {
  const text = ta.value
  let idx = Math.max(0, Math.min(ta.selectionStart ?? 0, text.length))
  // If caret is just after an identifier (e.g. clicking right edge of symbol), nudge left by 1
  if (idx > 0 && !IDENT_CHAR_RE.test(text[idx] ?? '') && IDENT_CHAR_RE.test(text[idx - 1] ?? '')) {
    idx -= 1
  }
  let line = 0
  let lineStart = 0
  for (let i = 0; i < idx; i++) {
    if (text.charCodeAt(i) === 10) {
      line += 1
      lineStart = i + 1
    }
  }
  const character = idx - lineStart
  const word = extractIdentifierAt(text, idx)
  return { pos: { line, character }, text, word }
}

function extractIdentifierAt(text: string, idx: number): string {
  if (!text || idx < 0 || idx >= text.length) return ''
  let start = idx
  let end = idx
  if (!IDENT_CHAR_RE.test(text[start] ?? '') && start > 0 && IDENT_CHAR_RE.test(text[start - 1] ?? '')) {
    start -= 1
    end = start
  }
  if (!IDENT_CHAR_RE.test(text[start] ?? '')) return ''
  while (start > 0 && IDENT_CHAR_RE.test(text[start - 1] ?? '')) start -= 1
  while (end < text.length && IDENT_CHAR_RE.test(text[end] ?? '')) end += 1
  return text.slice(start, end)
}

function positionFromCodeViewPoint(
  container: HTMLElement,
  clientX: number,
  clientY: number,
): { pos: LspPosition; word: string; lineEl: HTMLElement } | null {
  const hitEl = document.elementFromPoint(clientX, clientY)
  const lineEl = hitEl?.closest('[data-line]') as HTMLElement | null
  if (!lineEl || !container.contains(lineEl)) return null

  const lineNum = Number(lineEl.getAttribute('data-line'))
  if (!Number.isFinite(lineNum) || lineNum < 1) return null

  // In dsh-remote CodeView, child[0] is the sticky line number gutter, child[1] holds the syntax-highlighted tokens.
  const codeCell = (lineEl.children.length >= 2 ? lineEl.children[1] : lineEl) as HTMLElement
  if (!codeCell) return null

  // Ignore clicks on the line-number gutter
  if (lineEl.children.length >= 2 && hitEl && lineEl.children[0].contains(hitEl)) {
    return null
  }

  let charOffset: number | null = null
  const docAny = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
  }

  let targetNode: Node | null = null
  let targetOffset = 0
  if (typeof docAny.caretRangeFromPoint === 'function') {
    const range = docAny.caretRangeFromPoint(clientX, clientY)
    if (range) {
      targetNode = range.startContainer
      targetOffset = range.startOffset
    }
  } else if (typeof docAny.caretPositionFromPoint === 'function') {
    const cp = docAny.caretPositionFromPoint(clientX, clientY)
    if (cp) {
      targetNode = cp.offsetNode
      targetOffset = cp.offset
    }
  }

  const lineText = codeCell.textContent ?? ''

  if (targetNode && codeCell.contains(targetNode)) {
    if (targetNode.nodeType === Node.TEXT_NODE) {
      const walker = document.createTreeWalker(codeCell, NodeFilter.SHOW_TEXT)
      let acc = 0
      let cur = walker.nextNode()
      while (cur) {
        if (cur === targetNode) {
          charOffset = acc + targetOffset
          break
        }
        acc += (cur.textContent ?? '').length
        cur = walker.nextNode()
      }
    } else if (targetNode instanceof Element) {
      const walker = document.createTreeWalker(codeCell, NodeFilter.SHOW_TEXT)
      let acc = 0
      let cur = walker.nextNode()
      while (cur) {
        if (targetNode.contains(cur)) {
          charOffset = acc
          break
        }
        acc += (cur.textContent ?? '').length
        cur = walker.nextNode()
      }
    }
  }

  if (charOffset === null) {
    // Fallback: estimate column by monospace char width inside codeCell
    const rect = codeCell.getBoundingClientRect()
    const style = window.getComputedStyle(codeCell)
    const fontSize = parseFloat(style.fontSize) || 13
    const approxCharW = fontSize * 0.6
    charOffset = Math.max(0, Math.min(lineText.length, Math.floor((clientX - rect.left) / approxCharW)))
  }

  let adjusted = Math.max(0, Math.min(charOffset, Math.max(0, lineText.length - 1)))
  if (adjusted > 0 && !IDENT_CHAR_RE.test(lineText[adjusted] ?? '') && IDENT_CHAR_RE.test(lineText[adjusted - 1] ?? '')) {
    adjusted -= 1
  }

  const word = extractIdentifierAt(lineText, adjusted)
  return {
    pos: { line: lineNum - 1, character: adjusted },
    word,
    lineEl,
  }
}

function scrollWithinSameRwFile(container: HTMLElement, line1Based: number, col1Based = 1): boolean {
  const ta = container.querySelector('textarea[data-rw-editor-input]') as (HTMLTextAreaElement & { dshScrollToLine?: (n: number) => void }) | null
  if (ta) {
    const lines = ta.value.split('\n')
    const targetIdx = Math.max(0, Math.min(line1Based - 1, lines.length - 1))
    let offset = 0
    for (let i = 0; i < targetIdx; i++) offset += lines[i].length + 1
    offset += Math.max(0, Math.min(col1Based - 1, (lines[targetIdx] ?? '').length))
    ta.focus()
    ta.setSelectionRange(offset, offset)
    if (typeof ta.dshScrollToLine === 'function') {
      ta.dshScrollToLine(line1Based)
    }
    return true
  }

  const row = container.querySelector(`[data-line="${line1Based}"]`) as HTMLElement | null
  if (row) {
    row.scrollIntoView({ block: 'center' })
    row.classList.remove('dsh-py-lsp-rw-flash')
    void row.offsetWidth
    row.classList.add('dsh-py-lsp-rw-flash')
    window.setTimeout(() => row.classList.remove('dsh-py-lsp-rw-flash'), 1200)
    return true
  }
  return false
}

function formatLocationLabel(loc: ResolvedLocation): string {
  const pathLabel = loc.relativePath || loc.remotePath
  const line = loc.range.start.line + 1
  const col = loc.range.start.character + 1
  return `${pathLabel}:${line}:${col}`
}

/**
 * Installs seamless Python LSP navigation (`Ctrl+Click` / `F12` Go to Definition,
 * `Shift+F12` Find References, `Ctrl+Hover` type/docstring tooltip, `Alt+Left/Right` history)
 * directly onto `dsh-remote`'s own `[data-rw-file]` code viewer & IDE editor.
 */
export function installDshRemoteEditorBridge(deps: DshRemoteBridgeDeps): () => void {
  if (typeof document === 'undefined') return () => {}

  const navStack: NavPoint[] = []
  let navIndex = -1
  let lastPointerPos: { container: HTMLElement; path: string; pos: LspPosition; word: string; text?: string } | null = null
  let hoverTimer: number | null = null
  let hoverReqId = 0
  let ctrlHeld = false

  // Shared floating UI overlays (toast, hover tooltip, definition picker, setup card)
  let toastEl: HTMLDivElement | null = null
  let toastTimer: number | null = null
  let hoverEl: HTMLDivElement | null = null
  let pickerEl: HTMLDivElement | null = null
  let activeRefsDrawer: HTMLDivElement | null = null
  let setupCardEl: HTMLDivElement | null = null
  let lastProbeReport: LspProbeReport | null = null
  let lastProbePath = ''
  let probeInFlight = false
  const probedWorkspaces = new Set<string>()

  const hideSetupCard = () => {
    if (setupCardEl) {
      setupCardEl.remove()
      setupCardEl = null
    }
  }

  const hideHover = () => {
    if (hoverTimer !== null) {
      window.clearTimeout(hoverTimer)
      hoverTimer = null
    }
    hoverReqId += 1
    if (hoverEl) {
      hoverEl.remove()
      hoverEl = null
    }
  }

  const hidePicker = () => {
    if (pickerEl) {
      pickerEl.remove()
      pickerEl = null
    }
  }

  const hideRefsDrawer = () => {
    if (activeRefsDrawer) {
      activeRefsDrawer.remove()
      activeRefsDrawer = null
    }
  }

  const showToast = (msg: string, isError = false) => {
    if (!toastEl) {
      toastEl = document.createElement('div')
      toastEl.className = 'dsh-py-lsp-rw-toast'
      document.body.appendChild(toastEl)
    }
    toastEl.textContent = msg
    toastEl.dataset.error = isError ? 'true' : 'false'
    toastEl.style.display = 'block'
    if (toastTimer !== null) window.clearTimeout(toastTimer)
    toastTimer = window.setTimeout(() => {
      if (toastEl) toastEl.style.display = 'none'
    }, isError ? 4200 : 2400)
  }

  const showHoverPopup = (hover: HoverResult, clientX: number, clientY: number) => {
    hideHover()
    const rawText = hover.contents.join('\n\n').trim()
    if (!rawText) return
    const div = document.createElement('div')
    div.className = 'dsh-py-lsp-rw-hover'
    div.textContent = rawText
    document.body.appendChild(div)
    const rect = div.getBoundingClientRect()
    const left = Math.max(8, Math.min(clientX + 12, window.innerWidth - rect.width - 12))
    const top = clientY - rect.height - 12 > 8 ? clientY - rect.height - 12 : Math.min(window.innerHeight - rect.height - 12, clientY + 18)
    div.style.left = `${left}px`
    div.style.top = `${top}px`
    hoverEl = div
  }

  const CURSOR_HISTORY_LINE_GAP = 5

  const pushHistory = (point: NavPoint, forceNew = true) => {
    const prev = navIndex >= 0 ? navStack[navIndex] : undefined
    if (prev && prev.remotePath === point.remotePath) {
      if (prev.line === point.line) return
      if (!forceNew && Math.abs(prev.line - point.line) < CURSOR_HISTORY_LINE_GAP) {
        navStack[navIndex] = point
        return
      }
    }
    navStack.splice(navIndex + 1)
    navStack.push(point)
    if (navStack.length > 80) navStack.shift()
    navIndex = navStack.length - 1
  }

  const jumpToLocation = (
    sourceContainer: HTMLElement,
    sourcePath: string,
    sourceLine: number,
    loc: ResolvedLocation,
  ) => {
    const sessionId = getSessionIdFor(sourceContainer)
    pushHistory({ sessionId, remotePath: sourcePath, line: sourceLine })
    const targetLine = loc.range.start.line + 1
    const targetCol = loc.range.start.character + 1
    pushHistory({ sessionId, remotePath: loc.remotePath, line: targetLine })

    if (loc.remotePath === sourcePath) {
      scrollWithinSameRwFile(sourceContainer, targetLine, targetCol)
      return
    }
    deps.openRemoteFile(sessionId, loc.remotePath, targetLine)
  }

  const showDefinitionPicker = (
    sourceContainer: HTMLElement,
    sourcePath: string,
    sourceLine: number,
    locations: ResolvedLocation[],
    clientX: number,
    clientY: number,
  ) => {
    hidePicker()
    const div = document.createElement('div')
    div.className = 'dsh-py-lsp-rw-picker'
    const header = document.createElement('div')
    header.className = 'dsh-py-lsp-rw-picker-header'
    header.textContent = `Definitions (${locations.length})`
    div.appendChild(header)

    for (const loc of locations) {
      const btn = document.createElement('button')
      btn.type = 'button'
      btn.className = 'dsh-py-lsp-rw-picker-item'
      const title = document.createElement('div')
      title.className = 'dsh-py-lsp-rw-picker-path'
      title.textContent = formatLocationLabel(loc) + (loc.external ? ' (external)' : '')
      btn.appendChild(title)
      if (loc.preview) {
        const prev = document.createElement('div')
        prev.className = 'dsh-py-lsp-rw-picker-preview'
        prev.textContent = loc.preview
        btn.appendChild(prev)
      }
      btn.addEventListener('click', (ev) => {
        ev.preventDefault()
        ev.stopPropagation()
        hidePicker()
        jumpToLocation(sourceContainer, sourcePath, sourceLine, loc)
      })
      div.appendChild(btn)
    }

    document.body.appendChild(div)
    const rect = div.getBoundingClientRect()
    const left = Math.max(8, Math.min(clientX, window.innerWidth - rect.width - 12))
    const top = Math.max(8, Math.min(clientY + 14, window.innerHeight - rect.height - 12))
    div.style.left = `${left}px`
    div.style.top = `${top}px`
    pickerEl = div
  }

  const showReferencesDrawer = (
    sourceContainer: HTMLElement,
    sourcePath: string,
    sourceLine: number,
    symbol: string,
    locations: ResolvedLocation[],
  ) => {
    hideRefsDrawer()
    const drawer = document.createElement('div')
    drawer.className = 'dsh-py-lsp-rw-refs'

    const header = document.createElement('div')
    header.className = 'dsh-py-lsp-rw-refs-header'
    const title = document.createElement('span')
    title.textContent = `References${symbol ? ` · ${symbol}` : ''} (${locations.length})`
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'dsh-py-lsp-rw-refs-close'
    closeBtn.textContent = '✕'
    closeBtn.addEventListener('click', () => hideRefsDrawer())
    header.append(title, closeBtn)
    drawer.appendChild(header)

    const list = document.createElement('div')
    list.className = 'dsh-py-lsp-rw-refs-list'
    if (locations.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'dsh-py-lsp-rw-refs-empty'
      empty.textContent = 'No references found.'
      list.appendChild(empty)
    } else {
      for (const loc of locations) {
        const row = document.createElement('button')
        row.type = 'button'
        row.className = 'dsh-py-lsp-rw-refs-item'
        const locEl = document.createElement('span')
        locEl.className = 'dsh-py-lsp-rw-refs-loc'
        locEl.textContent = formatLocationLabel(loc)
        const prevEl = document.createElement('span')
        prevEl.className = 'dsh-py-lsp-rw-refs-preview'
        prevEl.textContent = loc.preview || ''
        row.append(locEl, prevEl)
        row.addEventListener('click', () => {
          jumpToLocation(sourceContainer, sourcePath, sourceLine, loc)
        })
        list.appendChild(row)
      }
    }
    drawer.appendChild(list)

    // Dock right above `.dsh-rw-file-status` inside the `dsh-remote` file container
    const statusBar = sourceContainer.querySelector('.dsh-rw-file-status')
    if (statusBar && statusBar.parentElement === sourceContainer) {
      sourceContainer.insertBefore(drawer, statusBar)
    } else {
      sourceContainer.appendChild(drawer)
    }
    activeRefsDrawer = drawer
  }

  const workspaceKeyFor = (filePath: string): string => {
    const parts = filePath.split('/').filter(Boolean)
    return '/' + parts.slice(0, Math.min(3, Math.max(1, parts.length - 1))).join('/')
  }

  const updateBadges = (label?: string, state?: 'ok' | 'missing' | 'loading' | 'error') => {
    const containers = document.querySelectorAll('[data-rw-file]')
    containers.forEach((node) => {
      const el = node as HTMLElement
      const path = el.getAttribute('data-rw-file')
      if (!isPythonFilePath(path)) return
      const statusBar = el.querySelector('.dsh-rw-file-status')
      if (!statusBar) return
      let badge = statusBar.querySelector('[data-py-lsp-badge]') as HTMLButtonElement | null
      if (!badge) {
        badge = document.createElement('button')
        badge.type = 'button'
        badge.setAttribute('data-py-lsp-badge', '')
        badge.className = 'dsh-py-lsp-rw-badge'
        badge.title = 'dsh-py-nav: Ctrl+Click / F12 跳定义 · Shift+F12 查引用 · Ctrl+悬停看类型 · Alt+←/→ 或鼠标侧键前进后退 (点击查看环境/安装)'
        badge.addEventListener('click', (ev) => {
          ev.preventDefault()
          ev.stopPropagation()
          void runProbeForPath(path, true)
        })
        statusBar.appendChild(badge)
      }
      if (state) {
        badge.dataset.state = state
      }
      if (label) {
        badge.textContent = label
      } else if (!badge.textContent) {
        badge.textContent = 'PyNav · Ctrl+Click'
      }

      // Proactive one-time probe per workspace when user opens a `.py` file
      const wsKey = workspaceKeyFor(path)
      if (!probedWorkspaces.has(wsKey) && !probeInFlight) {
        probedWorkspaces.add(wsKey)
        void runProbeForPath(path, false)
      }
    })
  }

  const showSetupCard = (report: LspProbeReport, filePath: string) => {
    hideSetupCard()
    const card = document.createElement('div')
    card.className = 'dsh-py-lsp-rw-setup'
    card.setAttribute('data-py-lsp-setup-card', '')

    const header = document.createElement('div')
    header.className = 'dsh-py-lsp-rw-setup-header'
    const title = document.createElement('span')
    title.textContent = report.resolved
      ? `dsh-py-nav · 已就绪 (${report.resolved.serverName} @ ${report.targetLabel})`
      : `dsh-py-nav · 缺少 Python LSP (${report.targetLabel})`
    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.className = 'dsh-py-lsp-rw-refs-close'
    closeBtn.textContent = '✕'
    closeBtn.addEventListener('click', () => hideSetupCard())
    header.append(title, closeBtn)
    card.appendChild(header)

    const body = document.createElement('div')
    body.className = 'dsh-py-lsp-rw-setup-body'

    const summary = document.createElement('div')
    summary.className = 'dsh-py-lsp-rw-setup-desc'
    if (report.resolved) {
      summary.textContent = `当前使用命令：${report.resolved.command}`
    } else {
      const parts: string[] = [
        `在 ${report.targetLabel} 上未探测到可用的 Python 语言服务器 (ty / basedpyright / pyright)。`,
      ]
      if (report.recommendedInstallReason) {
        parts.push(`环境诊断：${report.recommendedInstallReason}。`)
      }
      if (report.inferredTrustedHost) {
        parts.push(`检测到内网 http:// pip 源 (${report.inferredTrustedHost}) 未配置 trusted-host，已自动补充 --trusted-host 参数。`)
      }
      summary.textContent = parts.join(' ')
    }
    body.appendChild(summary)

    const logBox = document.createElement('pre')
    logBox.className = 'dsh-py-lsp-rw-setup-log'
    logBox.style.display = 'none'

    if (!report.resolved && report.recommendedInstallCommand) {
      const baseCmd = report.recommendedInstallCommand
      const supportsPyPiMirror = /^(?:uv\s+tool|pip3|pip|python3\s+-m\s+pip|pipx)\s+install\s+/.test(baseCmd)
      let selectedPresetId = 'default'
      let customUrl = ''

      const getActiveIndexUrl = (): string | undefined => {
        if (!supportsPyPiMirror) return undefined
        if (selectedPresetId === 'custom') return customUrl.trim() || undefined
        const preset = PYPI_MIRROR_PRESETS.find((p) => p.id === selectedPresetId)
        return preset?.url || undefined
      }

      const getEffectiveCommand = (): { cmd: string; error?: string } => {
        const idxUrl = getActiveIndexUrl()
        if (!idxUrl) return { cmd: baseCmd }
        try {
          return { cmd: applyIndexUrlToInstallCommand(baseCmd, idxUrl) }
        } catch (err) {
          return { cmd: baseCmd, error: err instanceof Error ? err.message : String(err) }
        }
      }

      const cmdPre = document.createElement('pre')
      cmdPre.className = 'dsh-py-lsp-rw-setup-cmd'
      cmdPre.textContent = baseCmd

      const mirrorErrorEl = document.createElement('div')
      mirrorErrorEl.className = 'dsh-py-lsp-rw-setup-mirror-err'
      mirrorErrorEl.style.display = 'none'

      const syncCommandPreview = () => {
        const res = getEffectiveCommand()
        cmdPre.textContent = res.cmd
        if (res.error) {
          mirrorErrorEl.textContent = res.error
          mirrorErrorEl.style.display = 'block'
        } else {
          mirrorErrorEl.style.display = 'none'
        }
      }

      if (supportsPyPiMirror) {
        const mirrorRow = document.createElement('div')
        mirrorRow.className = 'dsh-py-lsp-rw-setup-mirror'

        const label = document.createElement('label')
        label.textContent = '镜像源'
        const select = document.createElement('select')
        select.className = 'dsh-pylsp-select'
        select.style.maxWidth = 'none'
        select.style.flex = '1'
        for (const preset of PYPI_MIRROR_PRESETS) {
          const opt = document.createElement('option')
          opt.value = preset.id
          opt.textContent = preset.label
          select.appendChild(opt)
        }

        const customInput = document.createElement('input')
        customInput.type = 'text'
        customInput.className = 'dsh-py-lsp-rw-setup-input'
        customInput.placeholder = 'https://pypi.tuna.tsinghua.edu.cn/simple'
        customInput.style.display = 'none'

        select.addEventListener('change', () => {
          selectedPresetId = select.value
          customInput.style.display = selectedPresetId === 'custom' ? 'block' : 'none'
          syncCommandPreview()
        })
        customInput.addEventListener('input', () => {
          customUrl = customInput.value
          syncCommandPreview()
        })

        mirrorRow.append(label, select)
        body.append(mirrorRow, customInput, mirrorErrorEl)
      }

      body.appendChild(cmdPre)

      const actions = document.createElement('div')
      actions.className = 'dsh-py-lsp-rw-setup-actions'

      const installBtn = document.createElement('button')
      installBtn.type = 'button'
      installBtn.className = 'dsh-pylsp-btn dsh-pylsp-btn-primary'
      installBtn.textContent = `一键在 ${report.targetLabel} 安装`
      installBtn.addEventListener('click', async () => {
        const eff = getEffectiveCommand()
        if (eff.error) {
          logBox.style.display = 'block'
          logBox.textContent = eff.error
          return
        }
        installBtn.disabled = true
        installBtn.textContent = '正在安装中，请稍候…'
        logBox.style.display = 'block'
        logBox.textContent = `$ ${eff.cmd}\n正在执行…`
        try {
          const res = await remotePyLspApi.install(filePath, getActiveIndexUrl())
          if (res.ok) {
            const srv = res.status.resolvedServer || 'ty'
            lastProbeReport = res.status.probeReport ?? null
            updateBadges(`PyNav (${srv}) · Ctrl+Click`, 'ok')
            logBox.textContent = `✓ 安装成功！已启动 ${srv}，现在可以直接 Ctrl+Click / F12 跳转。\n${(res.stdout || '').trim().slice(-400)}`
            installBtn.textContent = '已就绪 ✓'
            window.setTimeout(() => hideSetupCard(), 3500)
          } else {
            installBtn.disabled = false
            installBtn.textContent = '重试安装'
            const out = [res.stderr, res.stdout].filter(Boolean).join('\n').trim()
            logBox.textContent = `安装失败 (exit ${res.exitCode}):\n${out.slice(-800) || '(无输出)'}`
          }
        } catch (err) {
          installBtn.disabled = false
          installBtn.textContent = '重试安装'
          logBox.textContent = `安装请求失败: ${err instanceof Error ? err.message : String(err)}`
        }
      })

      const copyBtn = document.createElement('button')
      copyBtn.type = 'button'
      copyBtn.className = 'dsh-pylsp-btn'
      copyBtn.textContent = '复制命令'
      copyBtn.addEventListener('click', () => {
        const eff = getEffectiveCommand()
        void navigator.clipboard?.writeText(eff.cmd).then(() => {
          copyBtn.textContent = '已复制 ✓'
          window.setTimeout(() => { copyBtn.textContent = '复制命令' }, 1800)
        })
      })

      const recheckBtn = document.createElement('button')
      recheckBtn.type = 'button'
      recheckBtn.className = 'dsh-pylsp-btn'
      recheckBtn.textContent = '重新检测'
      recheckBtn.addEventListener('click', () => {
        void runProbeForPath(filePath, true)
      })

      actions.append(installBtn, copyBtn, recheckBtn)
      body.appendChild(actions)
    } else if (!report.resolved) {
      const actions = document.createElement('div')
      actions.className = 'dsh-py-lsp-rw-setup-actions'
      const recheckBtn = document.createElement('button')
      recheckBtn.type = 'button'
      recheckBtn.className = 'dsh-pylsp-btn'
      recheckBtn.textContent = '重新检测'
      recheckBtn.addEventListener('click', () => void runProbeForPath(filePath, true))
      actions.appendChild(recheckBtn)
      body.appendChild(actions)
    }

    body.appendChild(logBox)

    const details = document.createElement('details')
    details.className = 'dsh-py-lsp-rw-setup-details'
    const sum = document.createElement('summary')
    sum.textContent = '查看探测详情 (候选 LSP / 工具 / PATH)'
    const pre = document.createElement('pre')
    const detailLines = [
      `Target: ${report.targetLabel}${report.remoteRoot ? ` (${report.remoteRoot})` : ''}`,
      'Candidates:',
      ...report.candidates.map((c) => `  - ${c.name}: ${c.path ?? 'MISSING'}`),
      'Tools:',
      `  uv=${report.tools.uv ?? 'MISSING'} | pip3=${report.tools.pip3 ?? 'MISSING'} | pip=${report.tools.pip ?? 'MISSING'} | python3=${report.tools.python3 ?? 'MISSING'} | npm=${report.tools.npm ?? 'MISSING'}`,
      ...(report.pipIndexUrl ? [`pip index-url: ${report.pipIndexUrl} (trusted-host: ${report.pipTrustedHost || 'not set'})`] : []),
      `PATH: ${report.pathEnv || '(empty)'}`,
    ]
    pre.textContent = detailLines.join('\n')
    details.append(sum, pre)
    body.appendChild(details)

    card.appendChild(body)
    document.body.appendChild(card)
    setupCardEl = card
  }

  const runProbeForPath = async (filePath: string, openCard: boolean) => {
    if (probeInFlight && !openCard) return
    probeInFlight = true
    lastProbePath = filePath
    try {
      const { probe } = await remotePyLspApi.probe(filePath)
      lastProbeReport = probe
      if (probe.resolved) {
        updateBadges(`PyNav (${probe.resolved.serverName}) · Ctrl+Click`, 'ok')
        if (openCard) showSetupCard(probe, filePath)
      } else {
        updateBadges('⚠ PyNav: 缺 LSP (点击安装)', 'missing')
        if (openCard) showSetupCard(probe, filePath)
      }
    } catch (err) {
      if (openCard) {
        showToast(`dsh-py-nav 环境探测失败: ${err instanceof Error ? err.message : String(err)}`, true)
      }
    } finally {
      probeInFlight = false
    }
  }

  const handleNavError = (err: unknown, path: string) => {
    const report = (err instanceof PyNavApiError ? err.status?.probeReport : undefined) ?? lastProbeReport
    if (report && !report.resolved) {
      updateBadges('⚠ PyNav: 缺 LSP (点击安装)', 'missing')
      showSetupCard(report, path || lastProbePath)
      return
    }
    updateBadges('PyNav 异常', 'error')
    showToast(`dsh-py-nav: ${err instanceof Error ? err.message : String(err)}`, true)
  }

  const triggerDefinition = async (
    container: HTMLElement,
    path: string,
    pos: LspPosition,
    text: string | undefined,
    clientX: number,
    clientY: number,
  ) => {
    hideHover()
    hidePicker()
    updateBadges('PyNav 跳转中…', 'loading')
    try {
      const locations = await remotePyLspApi.definition(path, pos, text)
      const st = await remotePyLspApi.status().catch(() => null)
      updateBadges(st?.resolvedServer ? `PyNav (${st.resolvedServer}) · Ctrl+Click` : 'PyNav · Ctrl+Click', 'ok')

      if (!locations || locations.length === 0) {
        showToast(`未找到定义 (${path.split('/').pop()}:${pos.line + 1})`)
        return
      }
      if (locations.length === 1) {
        jumpToLocation(container, path, pos.line + 1, locations[0])
      } else {
        showDefinitionPicker(container, path, pos.line + 1, locations, clientX, clientY)
      }
    } catch (err) {
      handleNavError(err, path)
    }
  }

  const triggerReferences = async (
    container: HTMLElement,
    path: string,
    pos: LspPosition,
    word: string,
    text: string | undefined,
  ) => {
    hideHover()
    hidePicker()
    updateBadges('PyNav 查引用…', 'loading')
    try {
      const locations = await remotePyLspApi.references(path, pos, true, text)
      const st = await remotePyLspApi.status().catch(() => null)
      updateBadges(st?.resolvedServer ? `PyNav (${st.resolvedServer}) · Ctrl+Click` : 'PyNav · Ctrl+Click', 'ok')
      showReferencesDrawer(container, path, pos.line + 1, word, locations)
    } catch (err) {
      handleNavError(err, path)
    }
  }

  // Capture-phase click handler so Ctrl+Click works reliably on BOTH dsh-remote CodeView and textarea
  const onClick = (e: MouseEvent) => {
    if (pickerEl && e.target instanceof Node && !pickerEl.contains(e.target)) {
      hidePicker()
    }
    const found = findRwFileContainer(e.target)
    if (!found) return

    const ta = (e.target instanceof HTMLTextAreaElement && e.target.hasAttribute('data-rw-editor-input'))
      ? e.target
      : null

    // Track last cursor position inside read-only CodeView for F12 / Shift+F12 & cursor history
    if (!ta) {
      const hit = positionFromCodeViewPoint(found.el, e.clientX, e.clientY)
      if (hit) {
        lastPointerPos = { container: found.el, path: found.path, pos: hit.pos, word: hit.word }
        if (!(e.ctrlKey || e.metaKey) && e.button === 0) {
          pushHistory({ sessionId: getSessionIdFor(found.el), remotePath: found.path, line: hit.pos.line + 1 }, false)
        }
      }
    } else if (!(e.ctrlKey || e.metaKey) && e.button === 0) {
      // Plain click inside editable textarea: record caret line into navigation history
      window.setTimeout(() => {
        const info = positionFromTextarea(ta)
        lastPointerPos = { container: found.el, path: found.path, pos: info.pos, word: info.word, text: info.text }
        pushHistory({ sessionId: getSessionIdFor(found.el), remotePath: found.path, line: info.pos.line + 1 }, false)
      }, 0)
    }

    if (!(e.ctrlKey || e.metaKey) || e.button !== 0) return

    if (ta) {
      // Let browser place textarea caret first, then read exact selectionStart
      const { clientX, clientY } = e
      window.setTimeout(() => {
        const info = positionFromTextarea(ta)
        if (!info.word) return
        lastPointerPos = { container: found.el, path: found.path, pos: info.pos, word: info.word, text: info.text }
        void triggerDefinition(found.el, found.path, info.pos, info.text, clientX, clientY)
      }, 0)
      return
    }

    const hit = positionFromCodeViewPoint(found.el, e.clientX, e.clientY)
    if (!hit || !hit.word) return
    e.preventDefault()
    e.stopPropagation()
    lastPointerPos = { container: found.el, path: found.path, pos: hit.pos, word: hit.word }
    void triggerDefinition(found.el, found.path, hit.pos, undefined, e.clientX, e.clientY)
  }

  const onMouseMove = (e: MouseEvent) => {
    const isCtrl = e.ctrlKey || e.metaKey
    if (isCtrl !== ctrlHeld) {
      ctrlHeld = isCtrl
      document.documentElement.toggleAttribute('data-py-lsp-ctrl', ctrlHeld)
    }
    if (!isCtrl) {
      hideHover()
      return
    }

    const found = findRwFileContainer(e.target)
    if (!found) {
      hideHover()
      return
    }

    // Hover tooltip on Ctrl+Hover in read-only CodeView
    if (e.target instanceof HTMLTextAreaElement) return
    const hit = positionFromCodeViewPoint(found.el, e.clientX, e.clientY)
    if (!hit || !hit.word) {
      hideHover()
      return
    }

    if (hoverTimer !== null) window.clearTimeout(hoverTimer)
    const { clientX, clientY } = e
    const reqId = ++hoverReqId
    hoverTimer = window.setTimeout(async () => {
      try {
        const hover = await remotePyLspApi.hover(found.path, hit.pos)
        if (reqId !== hoverReqId || !ctrlHeld) return
        if (hover) showHoverPopup(hover, clientX, clientY)
      } catch {
        // Silent on hover errors
      }
    }, 200)
  }

  const findVisibleRwPyContainer = (): { el: HTMLElement; path: string } | null => {
    const candidates = document.querySelectorAll('[data-rw-file]')
    for (const node of candidates) {
      const el = node as HTMLElement
      const path = el.getAttribute('data-rw-file')
      if (!isPythonFilePath(path)) continue
      if (el.offsetParent !== null) return { el, path }
    }
    return null
  }

  const navigateHistory = (
    direction: -1 | 1,
    foundHint?: { el: HTMLElement; path: string } | null,
  ): boolean => {
    const targetIndex = navIndex + direction
    if (targetIndex < 0 || targetIndex >= navStack.length) return false
    const found =
      foundHint
      ?? findRwFileContainer(document.activeElement)
      ?? (lastPointerPos && document.contains(lastPointerPos.container)
        ? { el: lastPointerPos.container, path: lastPointerPos.path }
        : null)
      ?? findVisibleRwPyContainer()
    if (!found) return false

    navIndex = targetIndex
    const dest = navStack[navIndex]
    if (dest.remotePath === found.path) {
      scrollWithinSameRwFile(found.el, dest.line)
    } else {
      deps.openRemoteFile(dest.sessionId ?? getSessionIdFor(found.el), dest.remotePath, dest.line)
    }
    return true
  }

  const onMouseDown = (e: MouseEvent) => {
    if (e.button !== 3 && e.button !== 4) return
    const found = findRwFileContainer(e.target)
    if (!found) return
    e.preventDefault()
    e.stopPropagation()
    navigateHistory(e.button === 3 ? -1 : 1, found)
  }

  const onSideButtonSuppress = (e: MouseEvent) => {
    if (e.button !== 3 && e.button !== 4) return
    if (!findRwFileContainer(e.target)) return
    e.preventDefault()
    e.stopPropagation()
  }

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Control' || e.key === 'Meta') {
      ctrlHeld = true
      document.documentElement.setAttribute('data-py-lsp-ctrl', '')
    }
    if (e.key === 'Escape') {
      hideHover()
      hidePicker()
      hideRefsDrawer()
      hideSetupCard()
      return
    }

    // Alt+Left / Alt+Right and BrowserBack / BrowserForward navigation history inside dsh-remote
    const isNavBack = (e.altKey && e.key === 'ArrowLeft') || e.key === 'BrowserBack'
    const isNavForward = (e.altKey && e.key === 'ArrowRight') || e.key === 'BrowserForward'
    if (isNavBack || isNavForward) {
      const found =
        findRwFileContainer(document.activeElement)
        ?? (lastPointerPos && document.contains(lastPointerPos.container)
          ? { el: lastPointerPos.container, path: lastPointerPos.path }
          : null)
        ?? findVisibleRwPyContainer()
      if (found) {
        if (navigateHistory(isNavBack ? -1 : 1, found) || e.key === 'BrowserBack' || e.key === 'BrowserForward') {
          e.preventDefault()
          e.stopPropagation()
          return
        }
      }
    }

    if (e.key !== 'F12') return

    const active = document.activeElement
    const found = findRwFileContainer(active) ?? (lastPointerPos ? { el: lastPointerPos.container, path: lastPointerPos.path } : null)
    if (!found) return

    let pos: LspPosition | null = null
    let word = ''
    let text: string | undefined

    if (active instanceof HTMLTextAreaElement && active.hasAttribute('data-rw-editor-input')) {
      const info = positionFromTextarea(active)
      pos = info.pos
      word = info.word
      text = info.text
    } else if (lastPointerPos && lastPointerPos.path === found.path) {
      pos = lastPointerPos.pos
      word = lastPointerPos.word
      text = lastPointerPos.text
    }
    if (!pos) return

    e.preventDefault()
    e.stopPropagation()
    const rect = found.el.getBoundingClientRect()
    if (e.shiftKey) {
      void triggerReferences(found.el, found.path, pos, word, text)
    } else {
      void triggerDefinition(found.el, found.path, pos, text, rect.left + 120, rect.top + 120)
    }
  }

  const onKeyUp = (e: KeyboardEvent) => {
    if (e.key === 'Control' || e.key === 'Meta') {
      ctrlHeld = false
      document.documentElement.removeAttribute('data-py-lsp-ctrl')
      hideHover()
    }
  }

  const onBlur = () => {
    ctrlHeld = false
    document.documentElement.removeAttribute('data-py-lsp-ctrl')
    hideHover()
  }

  // Watch for newly opened dsh-remote `.py` file views to display the PyLSP status badge
  let badgeScheduled = false
  const observer = new MutationObserver(() => {
    if (badgeScheduled) return
    badgeScheduled = true
    window.requestAnimationFrame(() => {
      badgeScheduled = false
      updateBadges()
    })
  })
  observer.observe(document.body, { childList: true, subtree: true })
  updateBadges()

  document.addEventListener('click', onClick, true)
  document.addEventListener('mousedown', onMouseDown, true)
  document.addEventListener('mouseup', onSideButtonSuppress, true)
  document.addEventListener('auxclick', onSideButtonSuppress, true)
  document.addEventListener('mousemove', onMouseMove, true)
  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('keyup', onKeyUp, true)
  window.addEventListener('blur', onBlur)

  return () => {
    observer.disconnect()
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('mousedown', onMouseDown, true)
    document.removeEventListener('mouseup', onSideButtonSuppress, true)
    document.removeEventListener('auxclick', onSideButtonSuppress, true)
    document.removeEventListener('mousemove', onMouseMove, true)
    document.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('keyup', onKeyUp, true)
    window.removeEventListener('blur', onBlur)
    document.documentElement.removeAttribute('data-py-lsp-ctrl')
    hideHover()
    hidePicker()
    hideRefsDrawer()
    hideSetupCard()
    if (toastEl) {
      toastEl.remove()
      toastEl = null
    }
  }
}
