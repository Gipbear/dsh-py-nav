import * as monaco from 'monaco-editor/esm/vs/editor/editor.api'
import 'monaco-editor/esm/vs/editor/editor.all'
import 'monaco-editor/esm/vs/basic-languages/python/python.contribution'
import monacoCss from 'monaco-editor/min/vs/editor/editor.main.css'
import pluginCss from './styles.css'
import type { LspRange, ResolvedLocation, SymbolItem } from '../shared/protocol.ts'
import { remotePyLspApi } from './api.ts'

export type NavigateHandler = (target: {
  remotePath: string
  line: number
  column: number
  external?: boolean
}) => void

export interface EditorBinding {
  getPath: () => string
  onNavigate: NavigateHandler
  onStatusHint?: (msg: string) => void
  onReferencesResult?: (locations: ResolvedLocation[], symbolLabel: string) => void
}

const PLUGIN_ID = 'dsh-py-nav'
const MODEL_URI_SCHEME = 'remote-py'

let initialized = false
const modelToRemotePath = new Map<string, string>()
const editorBindings = new Map<monaco.editor.ICodeEditor, EditorBinding>()
const cachedRemoteModels = new Map<string, monaco.editor.ITextModel>()
const MAX_CACHED_MODELS = 32

function injectStyleTag(key: string, cssText: string): void {
  if (typeof document === 'undefined') return
  const selector = `style[data-plugin="${PLUGIN_ID}"][data-plugin-css="${key}"]`
  if (document.querySelector(selector)) return
  const style = document.createElement('style')
  style.setAttribute('data-plugin', PLUGIN_ID)
  style.setAttribute('data-plugin-css', key)
  style.textContent = cssText
  document.head.appendChild(style)
}

export function remotePathToModelUri(remotePath: string): monaco.Uri {
  const clean = remotePath.startsWith('/') ? remotePath : `/${remotePath}`
  return monaco.Uri.from({ scheme: MODEL_URI_SCHEME, path: clean })
}

export function modelUriToRemotePath(uri: monaco.Uri): string {
  const key = uri.toString()
  return modelToRemotePath.get(key) ?? uri.path
}

function toMonacoRange(range: LspRange): monaco.IRange {
  return {
    startLineNumber: range.start.line + 1,
    startColumn: range.start.character + 1,
    endLineNumber: range.end.line + 1,
    endColumn: range.end.character + 1,
  }
}

function toMonacoPosition(pos: monaco.Position): { line: number; character: number } {
  return {
    line: Math.max(0, pos.lineNumber - 1),
    character: Math.max(0, pos.column - 1),
  }
}

function lspSymbolKindToMonaco(kind: number): monaco.languages.SymbolKind {
  // LSP SymbolKind is 1-based; Monaco SymbolKind is 0-based with matching ordering for standard kinds.
  return Math.max(0, kind - 1) as monaco.languages.SymbolKind
}

function convertSymbols(items: SymbolItem[]): monaco.languages.DocumentSymbol[] {
  return items.map((s) => ({
    name: s.name,
    detail: s.detail ?? '',
    kind: lspSymbolKindToMonaco(s.kind),
    tags: [],
    range: toMonacoRange(s.range),
    selectionRange: toMonacoRange(s.selectionRange),
    children: s.children ? convertSymbols(s.children) : [],
  }))
}

/**
 * Ensure a remote Python file has a Monaco TextModel so Peek References / Peek Definition
 * can render cross-file snippets smoothly.
 */
export async function ensureRemoteModel(remotePath: string, knownText?: string): Promise<monaco.editor.ITextModel> {
  const uri = remotePathToModelUri(remotePath)
  const key = uri.toString()
  modelToRemotePath.set(key, remotePath)

  const existing = monaco.editor.getModel(uri)
  if (existing && !existing.isDisposed()) {
    if (knownText !== undefined && existing.getValue() !== knownText) {
      existing.setValue(knownText)
    }
    return existing
  }

  let content = knownText
  if (content === undefined) {
    try {
      const loaded = await remotePyLspApi.readFile(remotePath)
      content = loaded.text
    } catch {
      content = `# Unable to load remote file: ${remotePath}\n`
    }
  }

  const created = monaco.editor.createModel(content, 'python', uri)
  cachedRemoteModels.set(key, created)
  if (cachedRemoteModels.size > MAX_CACHED_MODELS) {
    const oldestKey = cachedRemoteModels.keys().next().value
    if (oldestKey && oldestKey !== key) {
      const oldest = cachedRemoteModels.get(oldestKey)
      cachedRemoteModels.delete(oldestKey)
      if (oldest && !oldest.isDisposed() && !isModelAttachedToAnyEditor(oldest)) {
        oldest.dispose()
      }
    }
  }
  return created
}

function isModelAttachedToAnyEditor(model: monaco.editor.ITextModel): boolean {
  for (const ed of editorBindings.keys()) {
    if (ed.getModel() === model) return true
  }
  return false
}

export function detectMonacoTheme(): 'vs-dark' | 'vs' {
  if (typeof document === 'undefined') return 'vs-dark'
  const root = document.documentElement
  const attr = (root.getAttribute('data-theme') || root.getAttribute('data-color-scheme') || '').toLowerCase()
  if (attr.includes('light')) return 'vs'
  if (attr.includes('dark')) return 'vs-dark'
  if (root.classList.contains('light')) return 'vs'
  if (root.classList.contains('dark')) return 'vs-dark'
  const bg = window.getComputedStyle(document.body).backgroundColor
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(bg)
  if (m) {
    const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])
    return lum > 150 ? 'vs' : 'vs-dark'
  }
  return 'vs-dark'
}

export function registerEditorBinding(editor: monaco.editor.ICodeEditor, binding: EditorBinding): () => void {
  editorBindings.set(editor, binding)
  return () => {
    editorBindings.delete(editor)
  }
}

export function ensurePluginStyles(): void {
  injectStyleTag('plugin', pluginCss)
}

export function ensureMonacoSetup(): typeof monaco {
  if (initialized) return monaco
  initialized = true

  injectStyleTag('monaco', monacoCss)
  injectStyleTag('plugin', pluginCss)

  // Provide a minimal no-op Blob worker so Monaco never issues failing worker asset fetches.
  const g = globalThis as unknown as {
    MonacoEnvironment?: { getWorker: () => Worker }
  }
  if (!g.MonacoEnvironment) {
    let workerBlobUrl: string | undefined
    g.MonacoEnvironment = {
      getWorker() {
        if (!workerBlobUrl) {
          const blob = new Blob(['self.onmessage = function() {};'], { type: 'application/javascript' })
          workerBlobUrl = URL.createObjectURL(blob)
        }
        return new Worker(workerBlobUrl)
      },
    }
  }

  // 1. Definition Provider (Ctrl+Click / F12)
  monaco.languages.registerDefinitionProvider('python', {
    async provideDefinition(model, position) {
      const remotePath = modelUriToRemotePath(model.uri)
      try {
        const locations = await remotePyLspApi.definition(
          remotePath,
          toMonacoPosition(position),
          model.getValue(),
        )
        if (!locations.length) return []

        // Pre-populate models for cross-file targets so Monaco peek & Ctrl+Click preview work instantly.
        await Promise.all(
          locations.slice(0, 6).map((loc) => ensureRemoteModel(loc.remotePath)),
        )

        return locations.map((loc) => ({
          uri: remotePathToModelUri(loc.remotePath),
          range: toMonacoRange(loc.range),
        }))
      } catch (err) {
        console.warn('[dsh-py-nav] definition failed:', err)
        return []
      }
    },
  })

  // 2. Reference Provider (Shift+F12 Peek References)
  monaco.languages.registerReferenceProvider('python', {
    async provideReferences(model, position, context) {
      const remotePath = modelUriToRemotePath(model.uri)
      try {
        const locations = await remotePyLspApi.references(
          remotePath,
          toMonacoPosition(position),
          context.includeDeclaration,
          model.getValue(),
        )
        const uniqueFiles = [...new Set(locations.map((l) => l.remotePath))].slice(0, 12)
        await Promise.all(uniqueFiles.map((fp) => ensureRemoteModel(fp)))

        // Also broadcast to any bound editor whose active model matches, so the bottom refs panel can show them
        const word = model.getWordAtPosition(position)?.word ?? 'symbol'
        for (const [ed, binding] of editorBindings) {
          if (ed.getModel() === model) {
            binding.onReferencesResult?.(locations, word)
          }
        }

        return locations.map((loc) => ({
          uri: remotePathToModelUri(loc.remotePath),
          range: toMonacoRange(loc.range),
        }))
      } catch (err) {
        console.warn('[dsh-py-nav] references failed:', err)
        return []
      }
    },
  })

  // 3. Hover Provider
  monaco.languages.registerHoverProvider('python', {
    async provideHover(model, position) {
      const remotePath = modelUriToRemotePath(model.uri)
      try {
        const result = await remotePyLspApi.hover(
          remotePath,
          toMonacoPosition(position),
          model.getValue(),
        )
        if (!result || result.contents.length === 0) return null
        return {
          contents: result.contents.map((value) => ({ value, isTrusted: false })),
          ...(result.range ? { range: toMonacoRange(result.range) } : {}),
        }
      } catch {
        return null
      }
    },
  })

  // 4. Document Symbol Provider (Outline / Breadcrumbs)
  monaco.languages.registerDocumentSymbolProvider('python', {
    async provideDocumentSymbols(model) {
      const remotePath = modelUriToRemotePath(model.uri)
      try {
        const symbols = await remotePyLspApi.symbols(remotePath, model.getValue())
        return convertSymbols(symbols)
      } catch {
        return []
      }
    },
  })

  // 5. Cross-file Editor Opener (intercepts Ctrl+Click & Peek jump to another file!)
  monaco.editor.registerEditorOpener({
    openCodeEditor(source, resource, selectionOrPosition) {
      const binding = editorBindings.get(source)
      if (!binding) return false

      const remotePath = modelUriToRemotePath(resource)
      let line = 1
      let column = 1
      if (selectionOrPosition) {
        if ('startLineNumber' in selectionOrPosition) {
          line = selectionOrPosition.startLineNumber
          column = selectionOrPosition.startColumn
        } else if ('lineNumber' in selectionOrPosition) {
          line = selectionOrPosition.lineNumber
          column = selectionOrPosition.column
        }
      }

      binding.onNavigate({ remotePath, line, column })
      return true
    },
  })

  return monaco
}

export { monaco }
