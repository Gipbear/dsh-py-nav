import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { RemotePyLspConfig } from '../shared/protocol.ts'

export const DEFAULT_CONFIG: RemotePyLspConfig = {
  transport: process.platform === 'win32' ? 'wsl' : 'local',
  wslDistro: 'Ubuntu',
  sshTarget: '',
  remoteRoot: '',
  server: 'auto',
}

export function getConfigFilePath(): string {
  const dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(dshHome, 'py-nav.json')
}

export function normalizeConfig(input?: Partial<RemotePyLspConfig>): RemotePyLspConfig {
  const merged: RemotePyLspConfig = {
    ...DEFAULT_CONFIG,
    ...(input ?? {}),
  }
  merged.wslDistro = (merged.wslDistro || 'Ubuntu').trim()
  merged.sshTarget = (merged.sshTarget || '').trim()
  merged.remoteRoot = (merged.remoteRoot || '').trim().replace(/\/+$/, '') || ''
  if (merged.localRoot) {
    merged.localRoot = merged.localRoot.trim().replace(/[/\\]+$/, '')
  }
  if (merged.pythonPath) {
    merged.pythonPath = merged.pythonPath.trim()
  }
  if (merged.customCommand) {
    merged.customCommand = merged.customCommand.trim()
  }
  return merged
}

export function loadPersistedConfig(pluginConfig?: Partial<RemotePyLspConfig>): RemotePyLspConfig {
  let fileConfig: Partial<RemotePyLspConfig> = {}
  const filePath = getConfigFilePath()
  if (existsSync(filePath)) {
    try {
      const raw = readFileSync(filePath, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        fileConfig = parsed as Partial<RemotePyLspConfig>
      }
    } catch {
      // Ignore malformed persisted config and fall back to pluginConfig/defaults.
    }
  }
  return normalizeConfig({
    ...DEFAULT_CONFIG,
    ...(pluginConfig ?? {}),
    ...fileConfig,
  })
}

export function savePersistedConfig(config: RemotePyLspConfig): void {
  const filePath = getConfigFilePath()
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
}
