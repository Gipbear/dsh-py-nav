import type {
  HoverResult,
  InstallLspResult,
  LspPosition,
  LspProbeReport,
  LspStatusSnapshot,
  RemoteFileEntry,
  RemotePyLspConfig,
  RemoteReadResult,
  ResolvedLocation,
  SymbolItem,
} from '../shared/protocol.ts'

export class PyNavApiError extends Error {
  readonly status?: LspStatusSnapshot

  constructor(message: string, status?: LspStatusSnapshot) {
    super(message)
    this.name = 'PyNavApiError'
    this.status = status
  }
}

const API_ROUTE = 'api/py-nav'

interface DshTransportLike {
  fetch?: (input: string | URL, init: RequestInit) => Promise<Response>
}

function getCarrierFetch(): (input: string | URL, init: RequestInit) => Promise<Response> {
  const transport = (globalThis as unknown as { __DSH_TRANSPORT__?: DshTransportLike }).__DSH_TRANSPORT__
  if (typeof transport?.fetch === 'function') {
    return (input, init) => transport.fetch!(input, init)
  }
  return (input, init) => globalThis.fetch(input, init)
}

async function callAction<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const doFetch = getCarrierFetch()
  const res = await doFetch(API_ROUTE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, ...payload }),
  })
  const text = await res.text()
  let parsed: unknown
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
  }
  if (!res.ok) {
    const errObj = parsed as { error?: string; status?: LspStatusSnapshot }
    const msg = errObj?.error || `HTTP ${res.status}`
    throw new PyNavApiError(msg, errObj?.status)
  }
  return parsed as T
}

export const remotePyLspApi = {
  status(): Promise<LspStatusSnapshot> {
    return callAction<LspStatusSnapshot>('status')
  },

  probe(path?: string): Promise<{ probe: LspProbeReport; status: LspStatusSnapshot }> {
    return callAction<{ probe: LspProbeReport; status: LspStatusSnapshot }>('probe', path ? { path } : {})
  },

  async install(path?: string, indexUrl?: string): Promise<InstallLspResult> {
    const doFetch = getCarrierFetch()
    const res = await doFetch(API_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'install',
        ...(path ? { path } : {}),
        ...(indexUrl ? { indexUrl } : {}),
      }),
    })
    const text = await res.text()
    try {
      return (text ? JSON.parse(text) : {}) as InstallLspResult
    } catch {
      throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
    }
  },

  updateConfig(patch: Partial<RemotePyLspConfig>): Promise<LspStatusSnapshot> {
    return callAction<LspStatusSnapshot>('config', { config: patch })
  },

  restart(): Promise<LspStatusSnapshot> {
    return callAction<LspStatusSnapshot>('restart')
  },

  listFiles(dir?: string): Promise<{ dir: string; entries: RemoteFileEntry[] }> {
    return callAction<{ dir: string; entries: RemoteFileEntry[] }>('files', dir ? { dir } : {})
  },

  readFile(path: string): Promise<RemoteReadResult> {
    return callAction<RemoteReadResult>('read', { path })
  },

  syncDocument(path: string, text?: string): Promise<{ uri: string; remotePath: string; version: number }> {
    return callAction<{ uri: string; remotePath: string; version: number }>('sync', {
      path,
      ...(text !== undefined ? { text } : {}),
    })
  },

  async definition(path: string, position: LspPosition, text?: string): Promise<ResolvedLocation[]> {
    const data = await callAction<{ locations: ResolvedLocation[] }>('definition', {
      path,
      position,
      ...(text !== undefined ? { text } : {}),
    })
    return data.locations
  },

  async references(
    path: string,
    position: LspPosition,
    includeDeclaration = true,
    text?: string,
  ): Promise<ResolvedLocation[]> {
    const data = await callAction<{ locations: ResolvedLocation[] }>('references', {
      path,
      position,
      includeDeclaration,
      ...(text !== undefined ? { text } : {}),
    })
    return data.locations
  },

  async hover(path: string, position: LspPosition, text?: string): Promise<HoverResult | null> {
    const data = await callAction<{ hover: HoverResult | null }>('hover', {
      path,
      position,
      ...(text !== undefined ? { text } : {}),
    })
    return data.hover
  },

  async symbols(path: string, text?: string): Promise<SymbolItem[]> {
    const data = await callAction<{ symbols: SymbolItem[] }>('symbols', {
      path,
      ...(text !== undefined ? { text } : {}),
    })
    return data.symbols
  },
}
