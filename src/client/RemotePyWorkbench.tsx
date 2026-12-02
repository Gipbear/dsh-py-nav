import { useCallback, useEffect, useState } from 'react'
import type { LspStatusSnapshot, RemoteFileEntry } from '../shared/protocol.ts'
import { remotePyLspApi } from './api.ts'
import { PythonLspEditor } from './PythonLspEditor.tsx'

export function RemotePyTitle() {
  return <span>Python Nav</span>
}

export function RemotePyWorkbench() {
  const [status, setStatus] = useState<LspStatusSnapshot | null>(null)
  const [currentDir, setCurrentDir] = useState<string>('')
  const [entries, setEntries] = useState<RemoteFileEntry[]>([])
  const [selectedFile, setSelectedFile] = useState<string>('')
  const [treeCollapsed, setTreeCollapsed] = useState(false)
  const [loadingDir, setLoadingDir] = useState(false)
  const [dirError, setDirError] = useState<string | null>(null)

  const loadDirectory = useCallback(async (dir?: string) => {
    setLoadingDir(true)
    setDirError(null)
    try {
      const listing = await remotePyLspApi.listFiles(dir)
      setCurrentDir(listing.dir)
      setEntries(listing.entries)
    } catch (err) {
      setDirError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingDir(false)
    }
  }, [])

  useEffect(() => {
    void (async () => {
      try {
        const st = await remotePyLspApi.status()
        setStatus(st)
        await loadDirectory(st.remoteRoot || undefined)
      } catch (err) {
        setDirError(err instanceof Error ? err.message : String(err))
      }
    })()
  }, [loadDirectory])

  const goParentDir = useCallback(() => {
    if (!currentDir || currentDir === '/') return
    const parent = currentDir.replace(/\/+$/, '').replace(/\/[^/]+$/, '') || '/'
    void loadDirectory(parent)
  }, [currentDir, loadDirectory])

  return (
    <div className="dsh-pylsp-root" data-dsh-remote-py-workbench>
      <div className="dsh-pylsp-workbench">
        {!treeCollapsed && (
        <div className="dsh-pylsp-tree">
          <div className="dsh-pylsp-tree-head">
            <span title={currentDir} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {status ? `${status.targetLabel}` : 'Remote Files'}
            </span>
            <div style={{ display: 'flex', gap: 4 }}>
              <button type="button" className="dsh-pylsp-btn" title="Parent directory" onClick={goParentDir}>
                ..
              </button>
              <button
                type="button"
                className="dsh-pylsp-btn"
                title="Refresh"
                onClick={() => void loadDirectory(currentDir || undefined)}
              >
                ↻
              </button>
              <button
                type="button"
                className="dsh-pylsp-btn"
                title="Hide file tree"
                onClick={() => setTreeCollapsed(true)}
              >
                ⇤
              </button>
            </div>
          </div>

          <div
            style={{
              padding: '4px 8px',
              fontSize: 10.5,
              opacity: 0.65,
              fontFamily: 'ui-monospace, monospace',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              borderBottom: '1px solid rgba(128,128,128,0.12)',
            }}
            title={currentDir}
          >
            {currentDir || '/'}
          </div>

          {dirError && (
            <div style={{ padding: 8, fontSize: 11, color: '#f87171' }}>{dirError}</div>
          )}

          <div className="dsh-pylsp-tree-list">
            {loadingDir && entries.length === 0 ? (
              <div style={{ padding: 10, fontSize: 11.5, opacity: 0.7 }}>Loading…</div>
            ) : (
              entries.map((entry) => {
                const isPy = entry.kind === 'file' && /\.(?:py|pyi)$/i.test(entry.name)
                const isActive = entry.remotePath === selectedFile
                return (
                  <button
                    type="button"
                    key={entry.remotePath}
                    className={`dsh-pylsp-tree-item ${isActive ? 'dsh-pylsp-tree-item-active' : ''}`}
                    title={entry.remotePath}
                    onClick={() => {
                      if (entry.kind === 'directory') {
                        void loadDirectory(entry.remotePath)
                      } else {
                        setSelectedFile(entry.remotePath)
                      }
                    }}
                  >
                    <span>{entry.kind === 'directory' ? '📁' : isPy ? '🐍' : '📄'}</span>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{entry.name}</span>
                  </button>
                )
              })
            )}
          </div>
        </div>
        )}

        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', position: 'relative' }}>
          {treeCollapsed && (
            <button
              type="button"
              className="dsh-pylsp-btn"
              title="Show remote file tree"
              onClick={() => setTreeCollapsed(false)}
              style={{ position: 'absolute', left: 8, bottom: 8, zIndex: 10, background: 'var(--bg-primary, #1e1e1e)' }}
            >
              📁 Files
            </button>
          )}
          {selectedFile ? (
            <PythonLspEditor
              initialPath={selectedFile}
              externalStatus={status}
              onActivePathChange={(p) => setSelectedFile(p)}
              onStatusChange={(next) => {
                setStatus(next)
                if (next.remoteRoot && next.remoteRoot !== status?.remoteRoot) {
                  void loadDirectory(next.remoteRoot)
                }
              }}
            />
          ) : (
            <div className="dsh-pylsp-empty">
              <div style={{ fontSize: 15, fontWeight: 600 }}>Python Nav Workbench</div>
              <div>
                Select a <code>.py</code> file on the left to open it with Monaco Editor,{' '}
                <strong>Ctrl+Click / F12</strong> Go to Definition, <strong>Shift+F12</strong> References, and Hover.
              </div>
              {status && (
                <div style={{ fontSize: 11.5, opacity: 0.75 }}>
                  Target: <code>{status.targetLabel}</code> · Root: <code>{status.remoteRoot || '(not set)'}</code> ·
                  Engine: <code>{status.resolvedServer ?? status.config.server}</code>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
