import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { Button, IconButton, Input, Spinner, Textarea, type SidebarFeatureViewProps, defineSidebarFeature } from '@meng/ui'

import type { Note } from './types.ts'

const LIST_DAYS = 30
const SEARCH_DELAY_MS = 250
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

interface ListReply {
  ok?: boolean
  notes?: Note[]
  error?: string
}

interface AddReply {
  ok?: boolean
  note?: Note
  error?: string
}

interface RemoveReply {
  ok?: boolean
  removed?: Note
  error?: string
}

function message(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

function dateString(at: Date): string {
  const month = String(at.getMonth() + 1).padStart(2, '0')
  const day = String(at.getDate()).padStart(2, '0')
  return `${at.getFullYear()}-${month}-${day}`
}

function dayLabel(date: string, today: string, yesterday: string): string {
  const [year = 0, month = 0, day = 0] = date.split('-').map(Number)
  if (!year || !month || !day) return date
  const weekday = WEEKDAYS[new Date(year, month - 1, day).getDay()] ?? ''
  const prefix = date === today
    ? '今天'
    : date === yesterday
      ? '昨天'
      : year === Number(today.slice(0, 4)) ? '' : `${year}年`
  return [prefix, `${month}月${day}日`, weekday].filter(Boolean).join(' · ')
}

function ScratchpadView({ invoke }: SidebarFeatureViewProps) {
  const [notes, setNotes] = useState<Note[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [query, setQuery] = useState('')
  const [confirmId, setConfirmId] = useState<string | null>(null)
  const [removingId, setRemovingId] = useState<string | null>(null)

  const composer = useRef<HTMLTextAreaElement | null>(null)
  const alive = useRef(true)
  const loaded = useRef(false)
  const sequence = useRef(0)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  const trimmedQuery = query.trim()

  const load = useCallback(async (text: string) => {
    const token = ++sequence.current
    if (loaded.current) setBusy(true)
    else setLoading(true)
    setError('')
    try {
      const reply = text
        ? await invoke<ListReply>('scratchpad.search', { query: text })
        : await invoke<ListReply>('scratchpad.list', { days: LIST_DAYS })
      // 慢的那次回来时如果已经有更新的请求，就别覆盖新结果
      if (!alive.current || token !== sequence.current) return
      if (reply.ok === false) setError(reply.error ?? '读取失败')
      else setNotes(reply.notes ?? [])
    } catch (reason) {
      if (alive.current && token === sequence.current) setError(message(reason))
    } finally {
      if (alive.current && token === sequence.current) {
        loaded.current = true
        setLoading(false)
        setBusy(false)
      }
    }
  }, [invoke])

  useEffect(() => {
    if (!trimmedQuery) {
      void load('')
      return
    }
    const timer = setTimeout(() => { void load(trimmedQuery) }, SEARCH_DELAY_MS)
    return () => clearTimeout(timer)
  }, [trimmedQuery, load])

  const { today, yesterday } = useMemo(() => {
    const now = new Date()
    return {
      today: dateString(now),
      yesterday: dateString(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)),
    }
  }, [])

  // notes 已经是最新在前，分组时保持这个顺序
  const groups = useMemo(() => {
    const map = new Map<string, Note[]>()
    for (const note of notes) {
      const items = map.get(note.date)
      if (items) items.push(note)
      else map.set(note.date, [note])
    }
    return [...map.entries()]
  }, [notes])

  async function submit(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault()
    if (saving || draft.trim() === '') return
    setSaving(true)
    setError('')
    try {
      const reply = await invoke<AddReply>('scratchpad.add', { text: draft })
      if (reply.ok === false) {
        setError(reply.error ?? '保存失败')
        return
      }
      if (!alive.current) return
      setDraft('')
      setConfirmId(null)
      // 搜索状态下新记的那条多半不匹配，清掉过滤让它直接出现在最上面
      if (trimmedQuery) setQuery('')
      else void load('')
      composer.current?.focus()
    } catch (reason) {
      if (alive.current) setError(message(reason))
    } finally {
      if (alive.current) setSaving(false)
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault()
      void submit()
    }
  }

  async function remove(note: Note) {
    if (removingId) return
    setRemovingId(note.id)
    setError('')
    try {
      const reply = await invoke<RemoveReply>('scratchpad.remove', { id: note.id, text: note.text })
      if (reply.ok === false) {
        setError(reply.error ?? '删除失败')
        return
      }
      if (!alive.current) return
      setNotes((current) => current.filter((item) => item.id !== note.id))
      setConfirmId(null)
      // 删掉一行后同一天其它条目的行号会变，重新拉一次让 id 对得上
      void load(trimmedQuery)
    } catch (reason) {
      if (alive.current) setError(message(reason))
    } finally {
      if (alive.current) setRemovingId(null)
    }
  }

  return (
    <section className="scratchpad" aria-label="随手记">
      <form className="scratchpad__composer" onSubmit={(event) => void submit(event)}>
        <Textarea
          ref={composer}
          autoGrow
          className="scratchpad__input"
          aria-label="随手记内容"
          placeholder="想到什么，随手记下来…"
          value={draft}
          disabled={saving}
          onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={onKeyDown}
        />
        <div className="scratchpad__composer-bar">
          <span className="scratchpad__hint">Ctrl / ⌘ + Enter 记下，单独按 Enter 换行</span>
          <Button type="submit" variant="primary" size="sm" disabled={saving || draft.trim() === ''}>
            {saving ? <Spinner label="保存中" /> : null}
            记下
          </Button>
        </div>
      </form>

      <div className="scratchpad__toolbar">
        <Input
          className="scratchpad__search"
          type="search"
          aria-label="搜索随手记"
          placeholder="搜索全部随手记…"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
        />
        <span className="scratchpad__count" aria-live="polite">
          {busy
            ? '读取中…'
            : trimmedQuery
              ? `匹配 ${notes.length} 条`
              : `最近 ${LIST_DAYS} 天 · ${notes.length} 条`}
        </span>
      </div>

      {error ? <p className="scratchpad__error" role="alert">{error}</p> : null}

      {loading ? (
        <div className="scratchpad__empty"><Spinner size="md" label="读取随手记" /></div>
      ) : notes.length === 0 ? (
        <p className="scratchpad__empty">
          {trimmedQuery ? `没有包含「${trimmedQuery}」的随手记。` : '还没有随手记，上面写一条试试。'}
        </p>
      ) : (
        <div className="scratchpad__days">
          {groups.map(([date, items]) => (
            <section className="scratchpad__day" key={date} aria-label={dayLabel(date, today, yesterday)}>
              <h2 className="scratchpad__day-title">
                {dayLabel(date, today, yesterday)}
                <span className="scratchpad__day-count">{items.length} 条</span>
              </h2>
              <ul className="scratchpad__list">
                {items.map((note) => (
                  <li className="scratchpad__item" key={note.id}>
                    <time className="scratchpad__time">{note.time}</time>
                    <p className="scratchpad__text">{note.text}</p>
                    <div className="scratchpad__actions">
                      {confirmId === note.id ? (
                        <>
                          <Button
                            variant="danger"
                            size="sm"
                            disabled={removingId === note.id}
                            onClick={() => void remove(note)}
                          >
                            确认删除
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => setConfirmId(null)}>取消</Button>
                        </>
                      ) : (
                        <IconButton
                          variant="ghost"
                          size="sm"
                          aria-label={`删除 ${note.date} ${note.time} 的随手记`}
                          onClick={() => setConfirmId(note.id)}
                        >
                          <svg viewBox="0 0 16 16" aria-hidden="true" width="14" height="14">
                            <path
                              d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8h5.8l.6-8"
                              fill="none"
                              stroke="currentColor"
                              strokeWidth="1.3"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        </IconButton>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </section>
  )
}

export default defineSidebarFeature({
  title: '随手记',
  icon: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M3.5 2.5h9v11h-9zM5.5 5.5h5M5.5 8h5M5.5 10.5h3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  ),
  view: ScratchpadView,
})
