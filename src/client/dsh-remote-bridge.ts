import type { HoverResult, LspPosition, ResolvedLocation } from '../shared/protocol.ts'
import { remotePyLspApi } from './api.ts'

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

  // Shared floating UI overlays (toast, hover tooltip, definition picker)
  let toastEl: HTMLDivElement | null = null
  let toastTimer: number | null = null
  let hoverEl: HTMLDivElement | null = null
  let pickerEl: HTMLDivElement | null = null
  let activeRefsDrawer: HTMLDivElement | null = null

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

  const pushHistory = (point: NavPoint) => {
    const prev = navIndex >= 0 ? navStack[navIndex] : undefined
    if (prev && prev.remotePath === point.remotePath && prev.line === point.line) return
    navStack.splice(navIndex + 1)
    navStack.push(point)
    if (navStack.length > 50) navStack.shift()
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

  const updateBadges = (label?: string) => {
    const containers = document.querySelectorAll('[data-rw-file]')
    containers.forEach((node) => {
      const el = node as HTMLElement
      const path = el.getAttribute('data-rw-file')
      if (!isPythonFilePath(path)) return
      const statusBar = el.querySelector('.dsh-rw-file-status')
      if (!statusBar) return
      let badge = statusBar.querySelector('[data-py-lsp-badge]') as HTMLSpanElement | null
      if (!badge) {
        badge = document.createElement('span')
        badge.setAttribute('data-py-lsp-badge', '')
        badge.className = 'dsh-py-lsp-rw-badge'
        badge.title = 'dsh-py-nav: Ctrl+Click / F12 跳定义 · Shift+F12 查引用 · Ctrl+悬停看类型 · Alt+←/→ 返回'
        statusBar.appendChild(badge)
      }
      if (label) {
        badge.textContent = label
      } else if (!badge.textContent) {
        badge.textContent = 'PyNav · Ctrl+Click'
      }
    })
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
    updateBadges('PyNav 跳转中…')
    try {
      const locations = await remotePyLspApi.definition(path, pos, text)
      const st = await remotePyLspApi.status().catch(() => null)
      updateBadges(st?.resolvedServer ? `PyNav (${st.resolvedServer}) · Ctrl+Click` : 'PyNav · Ctrl+Click')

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
      updateBadges('PyNav 异常')
      showToast(`dsh-py-nav: ${err instanceof Error ? err.message : String(err)}`, true)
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
    updateBadges('PyNav 查引用…')
    try {
      const locations = await remotePyLspApi.references(path, pos, true, text)
      const st = await remotePyLspApi.status().catch(() => null)
      updateBadges(st?.resolvedServer ? `PyNav (${st.resolvedServer}) · Ctrl+Click` : 'PyNav · Ctrl+Click')
      showReferencesDrawer(container, path, pos.line + 1, word, locations)
    } catch (err) {
      updateBadges('PyNav 异常')
      showToast(`dsh-py-nav: ${err instanceof Error ? err.message : String(err)}`, true)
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

    // Track last cursor position inside read-only CodeView for F12 / Shift+F12
    if (!ta) {
      const hit = positionFromCodeViewPoint(found.el, e.clientX, e.clientY)
      if (hit) {
        lastPointerPos = { container: found.el, path: found.path, pos: hit.pos, word: hit.word }
      }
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

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Control' || e.key === 'Meta') {
      ctrlHeld = true
      document.documentElement.setAttribute('data-py-lsp-ctrl', '')
    }
    if (e.key === 'Escape') {
      hideHover()
      hidePicker()
      hideRefsDrawer()
      return
    }

    // Alt+Left / Alt+Right navigation history inside dsh-remote
    if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      const targetIndex = e.key === 'ArrowLeft' ? navIndex - 1 : navIndex + 1
      if (targetIndex >= 0 && targetIndex < navStack.length) {
        const found = findRwFileContainer(document.activeElement) ?? (lastPointerPos ? { el: lastPointerPos.container, path: lastPointerPos.path } : null)
        if (found) {
          e.preventDefault()
          e.stopPropagation()
          navIndex = targetIndex
          const dest = navStack[navIndex]
          if (dest.remotePath === found.path) {
            scrollWithinSameRwFile(found.el, dest.line)
          } else {
            deps.openRemoteFile(dest.sessionId ?? getSessionIdFor(found.el), dest.remotePath, dest.line)
          }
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
  document.addEventListener('mousemove', onMouseMove, true)
  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('keyup', onKeyUp, true)
  window.addEventListener('blur', onBlur)

  return () => {
    observer.disconnect()
    document.removeEventListener('click', onClick, true)
    document.removeEventListener('mousemove', onMouseMove, true)
    document.removeEventListener('keydown', onKeyDown, true)
    document.removeEventListener('keyup', onKeyUp, true)
    window.removeEventListener('blur', onBlur)
    document.documentElement.removeAttribute('data-py-lsp-ctrl')
    hideHover()
    hidePicker()
    hideRefsDrawer()
    if (toastEl) {
      toastEl.remove()
      toastEl = null
    }
  }
}
