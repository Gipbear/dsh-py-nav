import { EventEmitter } from 'node:events'
import type { Readable, Writable } from 'node:stream'

interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: number
  method: string
  params?: unknown
}

interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: unknown
}

interface JsonRpcResponse {
  jsonrpc: '2.0'
  id?: number | string | null
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
  method?: string
  params?: unknown
}

interface PendingCall {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
  method: string
}

/**
 * Minimal, rock-solid LSP JSON-RPC 2.0 client over stdio streams using Content-Length framing.
 */
export class LspJsonRpcClient extends EventEmitter {
  private nextId = 1
  private buffer: Buffer = Buffer.alloc(0)
  private expectedLength: number | null = null
  private pending = new Map<number, PendingCall>()
  private closed = false

  constructor(
    private readonly readable: Readable,
    private readonly writable: Writable,
  ) {
    super()
    this.readable.on('data', (chunk: Buffer) => this.onData(chunk))
    this.readable.on('error', (err) => this.handleClose(err))
    this.readable.on('end', () => this.handleClose(new Error('LSP stdout ended')))
    this.writable.on('error', (err) => this.handleClose(err))
  }

  request<T = unknown>(method: string, params?: unknown, timeoutMs = 20000): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error(`LSP connection closed before request "${method}"`))
    }
    const id = this.nextId++
    const message: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`LSP request "${method}" timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        method,
      })
      try {
        this.writeMessage(message)
      } catch (err) {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  notify(method: string, params?: unknown): void {
    if (this.closed) return
    const message: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    }
    this.writeMessage(message)
  }

  respond(id: number | string, result: unknown): void {
    if (this.closed) return
    this.writeMessage({ jsonrpc: '2.0', id, result })
  }

  close(reason = 'LSP connection closed'): void {
    this.handleClose(new Error(reason))
  }

  private writeMessage(payload: object): void {
    const json = JSON.stringify(payload)
    const body = Buffer.from(json, 'utf8')
    const header = Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, 'ascii')
    this.writable.write(Buffer.concat([header, body]))
  }

  private onData(chunk: Buffer): void {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk])
    while (true) {
      if (this.expectedLength === null) {
        const headerEnd = this.buffer.indexOf('\r\n\r\n')
        if (headerEnd === -1) return
        const headerText = this.buffer.subarray(0, headerEnd).toString('ascii')
        const match = /Content-Length:\s*(\d+)/i.exec(headerText)
        if (!match) {
          // Drop malformed header preamble up to delimiter to stay resilient against noisy shells.
          this.buffer = this.buffer.subarray(headerEnd + 4)
          continue
        }
        this.expectedLength = Number.parseInt(match[1], 10)
        this.buffer = this.buffer.subarray(headerEnd + 4)
      }
      if (this.buffer.byteLength < this.expectedLength) return
      const bodyBuf = this.buffer.subarray(0, this.expectedLength)
      this.buffer = this.buffer.subarray(this.expectedLength)
      this.expectedLength = null

      try {
        const msg = JSON.parse(bodyBuf.toString('utf8')) as JsonRpcResponse
        this.dispatch(msg)
      } catch (err) {
        this.emit('parseError', err)
      }
    }
  }

  private dispatch(msg: JsonRpcResponse): void {
    // Server -> client request (has both id and method)
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      if (this.listenerCount('request') > 0) {
        this.emit('request', msg.id, msg.method, msg.params)
      } else {
        // Default safe ack for workspace/configuration, client/registerCapability, etc.
        if (msg.method === 'workspace/configuration') {
          const items = (msg.params as { items?: unknown[] } | undefined)?.items ?? []
          this.respond(msg.id, items.map(() => ({})))
        } else {
          this.respond(msg.id, null)
        }
      }
      return
    }

    // Response to our request
    if (typeof msg.id === 'number' && !msg.method) {
      const call = this.pending.get(msg.id)
      if (!call) return
      this.pending.delete(msg.id)
      clearTimeout(call.timer)
      if (msg.error) {
        call.reject(new Error(`LSP error (${call.method}): [${msg.error.code}] ${msg.error.message}`))
      } else {
        call.resolve(msg.result)
      }
      return
    }

    // Server -> client notification
    if (msg.method) {
      this.emit('notification', msg.method, msg.params)
    }
  }

  private handleClose(err: Error): void {
    if (this.closed) return
    this.closed = true
    for (const [, call] of this.pending) {
      clearTimeout(call.timer)
      call.reject(err)
    }
    this.pending.clear()
    this.emit('close', err)
  }
}
