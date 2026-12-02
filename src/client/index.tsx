import { useCallback } from 'react'
import { installDshRemoteEditorBridge } from './dsh-remote-bridge.ts'
import { ensurePluginStyles } from './monaco-setup.ts'
import { PythonLspEditor } from './PythonLspEditor.tsx'
import { RemotePyTitle, RemotePyWorkbench } from './RemotePyWorkbench.tsx'

const DOC_PREVIEW_ID = 'dsh-py-nav/python'
const WORKBENCH_ID = 'dsh-py-nav'
const WORKBENCH_KIND = 'py-nav'

interface DocumentPreviewPropsLike {
  resourceAddress: string
  content:
    | { readonly kind: 'text'; readonly text: string; readonly eof: boolean }
    | { readonly kind: 'bytes'; readonly data: Uint8Array }
    | { readonly kind: 'renderer'; readonly revision: number }
  wrap?: boolean
  useTabInfo?: () => {
    tab: {
      navigation?: {
        params?: { line?: number }
      }
    }
  }
}

interface SidebarRightLike {
  openResource?(address: string, options?: { params?: { line?: number } }): void
}

interface ClientContextLike {
  effect(callback: () => void | (() => void), label?: string): void
  documentPreviews: {
    register(def: {
      id: string
      extensions: readonly string[]
      priority?: 'builtin' | 'extension'
      title: () => string
      loading: 'text-pages' | 'bytes-complete' | 'renderer'
      wrap?: boolean
      sourceLines?: boolean
    }): () => void
  }
  sidebarRight: SidebarRightLike
  sidebarRightTabs: {
    register(def: {
      id: string
      kind: string
      multiple?: boolean
      priority?: 'builtin' | 'extension'
      title: (address?: string) => string
      guide?: ReadonlyArray<{
        id: string
        order: number
        title: () => string
        description: () => string
      }>
    }): () => void
  }
  slots: {
    inject(slotName: string, factory: () => () => void): () => void
    register(meta: { name: string; key: string }, component: unknown): () => void
  }
}

function parseDshFileAddress(address: string): { sessionId?: string; path: string } {
  const prefix = 'dsh-resource://file/'
  if (!address.startsWith(prefix)) return { path: address }
  const clean = address.slice(prefix.length).split(/[?#]/)[0] ?? ''
  const parts = clean.split('/')
  const scope = parts[0]
  if (scope === 'session' && parts.length >= 3) {
    const sessionId = decodeURIComponent(parts[1])
    const filePath = parts.slice(2).map(decodeURIComponent).join('/')
    return { sessionId, path: filePath }
  }
  if (scope === 'absolute' && parts.length >= 2) {
    const rest = parts.slice(1)
    if (rest[0] === '' && rest.length > 1) {
      return { path: `//${rest.slice(1).map(decodeURIComponent).join('/')}` }
    }
    const joined = rest.map(decodeURIComponent).join('/')
    return { path: /^[A-Za-z]:/.test(joined) ? joined : `/${joined}` }
  }
  return { path: address }
}

function buildSessionFileAddress(sessionId: string, filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '')
  const encodedPath = normalized
    .split('/')
    .map((s) => encodeURIComponent(s).replace(/%3A/gi, ':'))
    .join('/')
  return `dsh-resource://file/session/${encodeURIComponent(sessionId)}/${encodedPath}`
}

export const inject = ['slots', 'documentPreviews', 'sidebarRight', 'sidebarRightTabs']

export function apply(ctx: ClientContextLike): void {
  ensurePluginStyles()

  // 0. Bridge directly into `dsh-remote`'s own file viewer / IDE editor (`[data-rw-file]`)
  //    so Ctrl+Click / F12 / Shift+F12 / Ctrl+Hover work natively on remote `.py` files
  //    without leaving `dsh-remote`!
  ctx.effect(
    () =>
      installDshRemoteEditorBridge({
        openRemoteFile: (sessionId, remotePath, line) => {
          if (sessionId && ctx.sidebarRight?.openResource) {
            const addr = `dsh-resource://dsh-remote/${encodeURIComponent(sessionId)}/${encodeURIComponent(remotePath)}`
            ctx.sidebarRight.openResource(addr, line > 0 ? { params: { line } } : undefined)
          }
        },
      }),
    'dsh-py-nav: dsh-remote editor bridge',
  )

  // 1. Register `.py` / `.pyi` Monaco + Python LSP document preview renderer (extension priority beats built-in static CodeBlock)
  ctx.effect(
    () =>
      ctx.documentPreviews.register({
        id: DOC_PREVIEW_ID,
        extensions: ['py', 'pyi'],
        priority: 'extension',
        title: () => 'Python Nav (Monaco)',
        loading: 'text-pages',
        wrap: true,
        sourceLines: true,
      }),
    'dsh-py-nav: document preview definition',
  )

  const PythonDocumentBody = (props: DocumentPreviewPropsLike) => {
    const tabInfo = props.useTabInfo?.()
    const line = tabInfo?.tab?.navigation?.params?.line
    const parsed = parseDshFileAddress(props.resourceAddress)

    const handleOpenTab = useCallback(
      (remotePath: string, targetLine: number) => {
        if (!parsed.sessionId || !ctx.sidebarRight.openResource) return
        try {
          const address = buildSessionFileAddress(parsed.sessionId, remotePath)
          ctx.sidebarRight.openResource(address, { params: { line: targetLine } })
        } catch {
          // External file outside session workspace stays inline in Monaco
        }
      },
      [parsed.sessionId],
    )

    if (props.content.kind !== 'text') return null

    return (
      <PythonLspEditor
        initialPath={parsed.path}
        initialText={props.content.text}
        initialLine={line}
        wrap={props.wrap ?? false}
        onOpenInSidebarTab={parsed.sessionId ? handleOpenTab : undefined}
      />
    )
  }

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.tab.document', () =>
        ctx.slots.register({ name: 'sidebar.right.tab.document', key: DOC_PREVIEW_ID }, PythonDocumentBody),
      ),
    'dsh-py-nav: document body slot',
  )

  // 2. Register dedicated right-sidebar tab for browsing & navigating local / WSL / SSH Python repositories
  ctx.effect(
    () =>
      ctx.sidebarRightTabs.register({
        id: WORKBENCH_ID,
        kind: WORKBENCH_KIND,
        multiple: false,
        priority: 'extension',
        title: () => 'Python Nav',
        guide: [
          {
            id: 'open',
            order: 25,
            title: () => 'Python Nav',
            description: () => 'Python code navigation (Ctrl+Click Go to Definition & Shift+F12 References) for local, WSL, and SSH workspaces',
          },
        ],
      }),
    'dsh-py-nav: workbench tab type',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab', () =>
        ctx.slots.register({ name: 'sidebar.right.pane.tab', key: WORKBENCH_ID }, RemotePyWorkbench),
      ),
    'dsh-py-nav: workbench tab body',
  )

  ctx.effect(
    () =>
      ctx.slots.inject('sidebar.right.pane.tab.title', () =>
        ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: WORKBENCH_ID }, RemotePyTitle),
      ),
    'dsh-py-nav: workbench tab title',
  )
}
