import { useCallback, useEffect, useMemo, useState } from 'react'

type DocId = 'system' | 'user' | 'agent'

interface PromptDoc {
  id: DocId
  label: string
  filename: string
  path: string
  sourcePath: string
  content: string
  enabled: boolean
  switchable: boolean
  source: 'default' | 'file' | 'legacy'
  bytes: number
}

interface ListResult {
  docs: PromptDoc[]
  maxBytes: number
  workspace: string
}

interface Props {
  invoke: <T = unknown>(op: string, payload?: unknown) => Promise<T>
}

export function PromptDocsPanel({ invoke }: Props) {
  const [docs, setDocs] = useState<PromptDoc[]>()
  const [maxBytes, setMaxBytes] = useState(64 * 1024)
  const [workspace, setWorkspace] = useState('')
  const [active, setActive] = useState<DocId>('system')
  const [drafts, setDrafts] = useState<Partial<Record<DocId, string>>>({})
  const [busy, setBusy] = useState<string>()
  const [error, setError] = useState<string>()
  const [message, setMessage] = useState<string>()

  const load = useCallback(async () => {
    setError(undefined)
    try {
      const result = await invoke<ListResult>('prompt.docs.list')
      setDocs(result.docs)
      setMaxBytes(result.maxBytes)
      setWorkspace(result.workspace)
      setDrafts(Object.fromEntries(result.docs.map((doc) => [doc.id, doc.content])))
    } catch (err) {
      setError(errText(err))
    }
  }, [invoke])

  useEffect(() => {
    void load()
  }, [load])

  const current = docs?.find((doc) => doc.id === active)
  const draft = current ? drafts[current.id] ?? current.content : ''
  const dirty = current !== undefined && draft !== current.content
  const bytes = useMemo(() => new TextEncoder().encode(draft).length, [draft])

  async function save() {
    if (!current || busy) return
    setBusy('save')
    setError(undefined)
    setMessage(undefined)
    try {
      const saved = await invoke<PromptDoc>('prompt.docs.save', {
        id: current.id,
        content: draft,
      })
      setDocs((items) => items?.map((doc) => doc.id === saved.id ? saved : doc))
      setDrafts((items) => ({ ...items, [saved.id]: saved.content }))
      setMessage('已保存，下一轮对话生效。')
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy(undefined)
    }
  }

  async function toggle() {
    if (!current?.switchable || busy) return
    setBusy('toggle')
    setError(undefined)
    setMessage(undefined)
    try {
      const changed = await invoke<PromptDoc>('prompt.docs.toggle', {
        id: current.id,
        enabled: !current.enabled,
      })
      setDocs((items) => items?.map((doc) => doc.id === changed.id ? changed : doc))
      setMessage(changed.enabled ? `${changed.filename} 已启用。` : `${changed.filename} 已关闭。`)
    } catch (err) {
      setError(errText(err))
    } finally {
      setBusy(undefined)
    }
  }

  if (!docs) {
    return error
      ? <div className="pd-state" data-tone="error">{error}</div>
      : <div className="pd-state">正在读取提示词文档…</div>
  }

  return (
    <div className="pd-root">
      <div className="pd-tabs" role="tablist" aria-label="提示词文档">
        {docs.map((doc) => (
          <button
            key={doc.id}
            type="button"
            role="tab"
            aria-selected={doc.id === active}
            className="pd-tab"
            data-active={doc.id === active ? '' : undefined}
            onClick={() => {
              setActive(doc.id)
              setError(undefined)
              setMessage(undefined)
            }}
          >
            <span>{doc.label}</span>
            <code>{doc.filename}</code>
          </button>
        ))}
      </div>

      {current && (
        <section className="pd-card" aria-label={current.label}>
          <header className="pd-head">
            <div className="pd-headText">
              <div className="pd-titleLine">
                <h3>{current.label}</h3>
                <span className="pd-stateBadge" data-on={current.enabled ? '' : undefined}>
                  {current.switchable ? (current.enabled ? '已启用' : '未启用') : '始终启用'}
                </span>
              </div>
              <p className="pd-path" title={current.sourcePath}>{current.sourcePath}</p>
              {current.source === 'legacy' && (
                <p className="pd-legacy">内容兼容读取自 AGENTS.md；保存后写入 agent.md，后续以 agent.md 为准。</p>
              )}
            </div>

            {current.switchable ? (
              <button
                type="button"
                role="switch"
                aria-checked={current.enabled}
                aria-label={`${current.label}注入开关`}
                className="pd-switch"
                data-on={current.enabled ? '' : undefined}
                disabled={busy !== undefined}
                onClick={() => void toggle()}
              >
                <span />
              </button>
            ) : (
              <span className="pd-lock">固定</span>
            )}
          </header>

          <div className="pd-editor" data-over={bytes > maxBytes ? '' : undefined}>
            <textarea
              aria-label={`编辑 ${current.filename}`}
              spellCheck={false}
              value={draft}
              onChange={(event) => {
                const value = event.target.value
                setDrafts((items) => ({ ...items, [current.id]: value }))
                setMessage(undefined)
              }}
            />
            <footer className="pd-foot">
              <span className="pd-count" data-over={bytes > maxBytes ? '' : undefined}>
                {formatBytes(bytes)} / {formatBytes(maxBytes)}
              </span>
              <span className="pd-dirty">{dirty ? '有未保存修改' : '已保存'}</span>
              <button
                type="button"
                className="pd-revert"
                disabled={!dirty || busy !== undefined}
                onClick={() => setDrafts((items) => ({ ...items, [current.id]: current.content }))}
              >
                撤销
              </button>
              <button
                type="button"
                className="pd-save"
                disabled={!dirty || bytes > maxBytes || busy !== undefined}
                onClick={() => void save()}
              >
                {busy === 'save' ? '保存中' : '保存'}
              </button>
            </footer>
          </div>

          {current.id === 'agent' && (
            <p className="pd-hint">项目文档来自 {workspace || '当前工作区'}。</p>
          )}
          {error && <p className="pd-msg" data-tone="error" role="alert">{error}</p>}
          {message && <p className="pd-msg" data-tone="ok" role="status">{message}</p>}
        </section>
      )}
    </div>
  )
}

function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`
  return `${(value / 1024).toFixed(value >= 10 * 1024 ? 0 : 1)} KB`
}
