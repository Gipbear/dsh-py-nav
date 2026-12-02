import type { IncomingMessage, ServerResponse } from 'node:http'
import type { LspPosition, RemotePyLspConfig } from '../shared/protocol.ts'
import { loadPersistedConfig, normalizeConfig, savePersistedConfig } from './config.ts'
import { RemotePyLspManager } from './lsp-manager.ts'
import {
  listRemoteDirectory,
  mapToRemotePosixPath,
  readRemoteFile,
  resolveDshRemoteByPosixPath,
  resolveDshRemoteMirror,
} from './transport.ts'

export { applyIndexUrlToInstallCommand, PYPI_MIRROR_PRESETS, sanitizePyPiIndexUrl } from '../shared/protocol.ts'
export { RemotePyLspManager } from './lsp-manager.ts'
export { loadPersistedConfig, normalizeConfig, savePersistedConfig } from './config.ts'
export {
  buildRecommendedInstall,
  extractHttpUntrustedHost,
  formatMissingLspError,
  listRemoteDirectory,
  mapToRemotePosixPath,
  parseDirectServerSpec,
  probeRemoteLspEnvironment,
  readRemoteFile,
} from './transport.ts'

export const name = 'dsh-py-nav'

interface HostConnectionFetchRoute {
  path: string
  methods: readonly string[]
  requestBody?: 'buffered' | 'stream'
  fetch(request: Request): Promise<Response>
}

interface HostConnectionLike {
  fetch?: {
    register(route: HostConnectionFetchRoute): () => void
  }
}

interface HostWebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  }): () => void
}

interface HostContextLike {
  logger?: {
    info?: (...args: unknown[]) => void
    warn?: (...args: unknown[]) => void
    error?: (...args: unknown[]) => void
  }
  effect(callback: () => void | (() => void), label?: string): void
  inject(deps: string[], callback: (ctx: HostContextLike & {
    connection?: HostConnectionLike
    webServer?: HostWebServerLike
  }) => void): void
}

const API_PATH = '/api/py-nav'

interface ActionEnvelope {
  action: string
  dir?: string
  path?: string
  text?: string
  position?: LspPosition
  includeDeclaration?: boolean
  config?: Partial<RemotePyLspConfig>
}

interface ActionResult {
  status: number
  body: unknown
}

export async function dispatchAction(
  manager: RemotePyLspManager,
  action: string,
  payload: Record<string, unknown> = {},
): Promise<ActionResult> {
  try {
    switch (action) {
      case 'status':
        return { status: 200, body: manager.getStatus() }

      case 'config': {
        const patch = (payload.config ?? payload) as Partial<RemotePyLspConfig>
        const next = normalizeConfig({ ...manager.getConfig(), ...patch })
        savePersistedConfig(next)
        const status = await manager.updateConfig(next)
        return { status: 200, body: status }
      }

      case 'restart': {
        await manager.restart()
        return { status: 200, body: manager.getStatus() }
      }

      case 'probe': {
        const path = typeof payload.path === 'string' && payload.path ? payload.path : undefined
        const probe = await manager.probe(path)
        return { status: 200, body: { probe, status: manager.getStatus() } }
      }

      case 'install': {
        const path = typeof payload.path === 'string' && payload.path ? payload.path : undefined
        const indexUrl = typeof payload.indexUrl === 'string' && payload.indexUrl.trim() ? payload.indexUrl.trim() : undefined
        const result = await manager.installRecommendedLsp(path, indexUrl)
        return { status: result.ok ? 200 : 500, body: result }
      }

      case 'files': {
        const dir = typeof payload.dir === 'string' && payload.dir ? payload.dir : undefined
        const listing = await listRemoteDirectory(manager.getConfig(), dir)
        return { status: 200, body: listing }
      }

      case 'read': {
        const rawPath = typeof payload.path === 'string' ? payload.path : ''
        if (!rawPath) return { status: 400, body: { error: 'Missing "path"' } }
        const currentCfg = manager.getConfig()
        const mirror =
          resolveDshRemoteMirror(rawPath)
          ?? (currentCfg.transport !== 'local' && rawPath.startsWith('/')
            ? resolveDshRemoteByPosixPath(rawPath)
            : undefined)
        const cfg = mirror
          ? {
              ...currentCfg,
              transport: 'ssh' as const,
              sshTarget: mirror.sshTarget,
              sshPort: mirror.sshPort,
              remoteRoot: mirror.remoteRoot,
              localRoot: mirror.mirrorDir,
            }
          : currentCfg
        const remotePath = mirror ? mirror.remotePath : mapToRemotePosixPath(rawPath, cfg)
        const file = await readRemoteFile(cfg, remotePath)
        return { status: 200, body: file }
      }

      case 'sync': {
        const path = typeof payload.path === 'string' ? payload.path : ''
        const text = typeof payload.text === 'string' ? payload.text : undefined
        if (!path) return { status: 400, body: { error: 'Missing "path"' } }
        const doc = await manager.syncDocument(path, text)
        return { status: 200, body: { uri: doc.uri, remotePath: doc.remotePath, version: doc.version } }
      }

      case 'definition': {
        const path = typeof payload.path === 'string' ? payload.path : ''
        const position = payload.position as LspPosition | undefined
        const text = typeof payload.text === 'string' ? payload.text : undefined
        if (!path || !position) return { status: 400, body: { error: 'Missing "path" or "position"' } }
        const locations = await manager.definition(path, position, text)
        return { status: 200, body: { locations } }
      }

      case 'references': {
        const path = typeof payload.path === 'string' ? payload.path : ''
        const position = payload.position as LspPosition | undefined
        const includeDeclaration = typeof payload.includeDeclaration === 'boolean' ? payload.includeDeclaration : true
        const text = typeof payload.text === 'string' ? payload.text : undefined
        if (!path || !position) return { status: 400, body: { error: 'Missing "path" or "position"' } }
        const locations = await manager.references(path, position, includeDeclaration, text)
        return { status: 200, body: { locations } }
      }

      case 'hover': {
        const path = typeof payload.path === 'string' ? payload.path : ''
        const position = payload.position as LspPosition | undefined
        const text = typeof payload.text === 'string' ? payload.text : undefined
        if (!path || !position) return { status: 400, body: { error: 'Missing "path" or "position"' } }
        const hover = await manager.hover(path, position, text)
        return { status: 200, body: { hover } }
      }

      case 'symbols': {
        const path = typeof payload.path === 'string' ? payload.path : ''
        const text = typeof payload.text === 'string' ? payload.text : undefined
        if (!path) return { status: 400, body: { error: 'Missing "path"' } }
        const symbols = await manager.documentSymbols(path, text)
        return { status: 200, body: { symbols } }
      }

      default:
        return { status: 404, body: { error: `Unknown action: ${action}` } }
    }
  } catch (err) {
    return {
      status: 500,
      body: {
        error: err instanceof Error ? err.message : String(err),
        status: manager.getStatus(),
      },
    }
  }
}

/**
 * Fetch-standard handler registered on `ctx.connection.fetch` at exact route `/api/remote-py-lsp`.
 * Works seamlessly across BOTH DSH Desktop (Electron IPC) and DSH Web (HTTP).
 */
export function createFetchHandler(manager: RemotePyLspManager) {
  return async (request: Request): Promise<Response> => {
    let result: ActionResult
    if (request.method.toUpperCase() === 'GET') {
      const url = new URL(request.url, 'http://127.0.0.1')
      const action = url.searchParams.get('action') || 'status'
      const payload: Record<string, unknown> = {}
      for (const [k, v] of url.searchParams.entries()) {
        if (k !== 'action') payload[k] = v
      }
      result = await dispatchAction(manager, action, payload)
    } else {
      let envelope: ActionEnvelope
      try {
        envelope = (await request.json()) as ActionEnvelope
      } catch {
        return Response.json({ error: 'Invalid JSON request body' }, { status: 400 })
      }
      const { action, ...rest } = envelope ?? ({} as ActionEnvelope)
      if (!action) {
        return Response.json({ error: 'Missing "action"' }, { status: 400 })
      }
      result = await dispatchAction(manager, action, rest as Record<string, unknown>)
    }

    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  }
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    total += buf.byteLength
    if (total > 8 * 1024 * 1024) {
      throw new Error('Request body exceeds 8MB limit')
    }
    chunks.push(buf)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {} as T
  return JSON.parse(raw) as T
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(JSON.stringify(payload), 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(body.byteLength),
  })
  res.end(body)
}

/**
 * Node HTTP handler (used by standalone tests and legacy webServer fallback).
 * Supports both unified POST `/api/remote-py-lsp` ({ action, ... }) and subpath REST routes.
 */
export function createApiHandler(manager: RemotePyLspManager) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase()
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const subPath = url.pathname.slice(API_PATH.length) || '/'

    try {
      if (subPath === '/' || subPath === '') {
        if (method === 'GET') {
          const action = url.searchParams.get('action') || 'status'
          const payload: Record<string, unknown> = {}
          for (const [k, v] of url.searchParams.entries()) {
            if (k !== 'action') payload[k] = v
          }
          const result = await dispatchAction(manager, action, payload)
          sendJson(res, result.status, result.body)
          return
        }
        if (method === 'POST') {
          const envelope = await readJsonBody<ActionEnvelope>(req)
          const { action, ...rest } = envelope
          const result = await dispatchAction(manager, action, rest as Record<string, unknown>)
          sendJson(res, result.status, result.body)
          return
        }
      }

      const action = subPath.replace(/^\//, '')
      if (method === 'GET') {
        const payload: Record<string, unknown> = {}
        for (const [k, v] of url.searchParams.entries()) {
          payload[k] = v
        }
        const result = await dispatchAction(manager, action, payload)
        sendJson(res, result.status, result.body)
        return
      }

      if (method === 'POST') {
        const body = await readJsonBody<Record<string, unknown>>(req)
        const result = await dispatchAction(manager, action, body)
        sendJson(res, result.status, result.body)
        return
      }

      sendJson(res, 405, { error: `Method not allowed: ${method}` })
    } catch (err) {
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : String(err),
        status: manager.getStatus(),
      })
    }
  }
}

export function apply(ctx: HostContextLike, config?: Partial<RemotePyLspConfig>): void {
  const resolved = loadPersistedConfig(config)
  const manager = new RemotePyLspManager(resolved, (level, msg) => {
    ctx.logger?.[level]?.(`[dsh-py-nav] ${msg}`)
  })

  ctx.effect(() => () => {
    manager.dispose()
  }, 'dsh-py-nav: lifecycle')

  const fetchHandler = createFetchHandler(manager)
  let registeredViaConnection = false

  // Preferred carrier-neutral registration: works on BOTH DSH Desktop (Electron IPC) and DSH Web (HTTP).
  ctx.inject(['connection'], (connCtx) => {
    const fetchRegistry = connCtx.connection?.fetch
    if (!fetchRegistry) return
    registeredViaConnection = true
    connCtx.effect(
      () => fetchRegistry.register({
        path: API_PATH,
        methods: ['GET', 'POST'],
        requestBody: 'buffered',
        fetch: fetchHandler,
      }),
      'dsh-py-nav: connection fetch api',
    )
  })

  // Fallback for custom hosts that expose webServer without connection.fetch
  const httpHandler = createApiHandler(manager)
  ctx.inject(['webServer'], (webCtx) => {
    if (registeredViaConnection || !webCtx.webServer) return
    webCtx.effect(
      () => webCtx.webServer!.register({ kind: 'prefix', path: API_PATH, handler: httpHandler }),
      'dsh-py-nav: webserver fallback api',
    )
  })
}
