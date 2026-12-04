/**
 * ⌘K 命令面板。
 *
 * 参考 agent-hud 的做法: 一个输入框同时承担「找会话」和「执行命令」——
 * 用户不需要先想清楚自己要的是导航还是动作, 打出字就同时过滤两类结果。
 *
 * 键盘契约:
 *   ⌘K / Ctrl+K  开关
 *   ↑ ↓          移动
 *   Enter        执行
 *   Esc          关闭
 *
 * 它只画界面, 不碰状态: 命令是宿主传进来的, 会话也是。这样换掉布局插件时
 * 面板仍然能拿到同一份动作, 不需要知道 App 内部怎么实现。
 */
import { Fragment, useEffect, useMemo, useRef, useState } from 'react'

import type { SessionSummary } from './sessions.ts'
import styles from './CommandPalette.module.css'

export interface PaletteCommand {
  id: string
  label: string
  /** 右侧的快捷键/说明, 没有就不画 */
  hint?: string
  run: () => void
}

interface CommandPaletteProps {
  commands: PaletteCommand[]
  sessions: SessionSummary[]
  onSelectSession: (sessionId: string) => void
}

type Row =
  | { kind: 'command'; key: string; command: PaletteCommand }
  | { kind: 'session'; key: string; session: SessionSummary }

const MAX_SESSIONS = 8

export function CommandPalette({ commands, sessions, onSelectSession }: CommandPaletteProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const previousFocus = useRef<HTMLElement | null>(null)

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setOpen((value) => !value)
        setQuery('')
        setActive(0)
        return
      }
      if (!open) return
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  useEffect(() => {
    if (open) {
      previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      input.current?.focus()
      return
    }
    previousFocus.current?.focus()
    previousFocus.current = null
  }, [open])

  const rows = useMemo<Row[]>(() => {
    const needle = query.trim().toLowerCase()
    const matchedCommands = commands
      .filter((command) => needle === '' || command.label.toLowerCase().includes(needle))
      .map<Row>((command) => ({ kind: 'command', key: `c:${command.id}`, command }))
    const matchedSessions = sessions
      .filter((session) => needle === '' || session.title.toLowerCase().includes(needle))
      .slice(0, MAX_SESSIONS)
      .map<Row>((session) => ({ kind: 'session', key: `s:${session.sessionId}`, session }))
    return [...matchedCommands, ...matchedSessions]
  }, [commands, sessions, query])

  useEffect(() => {
    setActive(0)
  }, [query])

  // 选中项滚进视野: 键盘连按 ↓ 时不能停在看不见的行上。
  useEffect(() => {
    const node = list.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)
    node?.scrollIntoView({ block: 'nearest' })
  }, [active])

  if (!open) return null

  const run = (row: Row | undefined): void => {
    if (row === undefined) return
    setOpen(false)
    setQuery('')
    if (row.kind === 'command') row.command.run()
    else onSelectSession(row.session.sessionId)
  }

  return (
    <div className={styles.scrim} role="presentation" onMouseDown={() => setOpen(false)}>
      <div
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key !== 'Tab') return
          const targets = event.currentTarget.querySelectorAll<HTMLElement>('input, button:not([disabled])')
          if (targets.length === 0) return
          const first = targets[0]
          const last = targets[targets.length - 1]
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault()
            last?.focus()
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault()
            first?.focus()
          }
        }}
      >
        <input
          ref={input}
          className={styles.search}
          value={query}
          placeholder="搜索会话，或输入命令…"
          aria-label="搜索会话或命令"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setActive((value) => (rows.length === 0 ? 0 : (value + 1) % rows.length))
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setActive((value) => (rows.length === 0 ? 0 : (value - 1 + rows.length) % rows.length))
            } else if (event.key === 'Enter') {
              event.preventDefault()
              run(rows[active])
            }
          }}
        />

        <div className={styles.list} ref={list} role="listbox">
          {rows.length === 0 && <div className={styles.empty}>没有匹配的会话或命令</div>}
          {rows.map((row, index) => (
            <Fragment key={row.key}>
              {row.kind === 'session' && rows[index - 1]?.kind !== 'session' && (
                <div className={styles.groupLabel}>会话</div>
              )}
              <button
                type="button"
                role="option"
                aria-selected={index === active}
                data-index={index}
                className={styles.row}
                data-active={index === active ? '' : undefined}
                onMouseMove={() => setActive(index)}
                onClick={() => run(row)}
              >
                <span className={styles.mark} data-kind={row.kind} aria-hidden="true">
                  {row.kind === 'command' ? '⌘' : '#'}
                </span>
                <span className={styles.label}>
                  {row.kind === 'command' ? row.command.label : row.session.title}
                </span>
                {row.kind === 'command' && row.command.hint !== undefined && (
                  <span className={styles.hint}>{row.command.hint}</span>
                )}
              </button>
            </Fragment>
          ))}
        </div>

        <div className={styles.foot}>
          <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
          <span><kbd>↵</kbd> 执行</span>
          <span><kbd>esc</kbd> 关闭</span>
        </div>
      </div>
    </div>
  )
}
