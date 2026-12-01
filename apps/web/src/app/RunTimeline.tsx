import { useEffect, useRef, useState } from 'react'

import type { SlotComponent, ToolRecord } from './layout.ts'
import { toolTitle, type Message, type ModifiedFile, type RunMarker, type RunStep, type ToolCall } from './conversation.ts'
import { Markdown } from './Markdown.tsx'
import { ToolCard } from './ToolCard.tsx'
import styles from './RunTimeline.module.css'

interface RunTimelineProps {
  message: Message
  autoFold: boolean
  readRecord?: (recordId: string) => Promise<ToolRecord>
  Slot: SlotComponent
  onOpenFile: (file: ModifiedFile) => void
}

export function RunTimeline({ message, autoFold, readRecord, Slot, onOpenFile }: RunTimelineProps) {
  const running = message.status === 'streaming'
  const parts = message.steps ?? []
  const lastStep = [...parts].reverse().find((part): part is RunStep => part.kind === 'step')
  const visible = parts.filter((part) => {
    if (part.kind === 'marker') return true
    // 最终回答由正文区展示，不在执行过程里重复一遍。
    if (!running && part.id === lastStep?.id && part.tools.length === 0) return false
    return true
  })
  if (visible.length === 0) return null
  const currentStepId = running ? lastStep?.id : undefined
  return (
    <section className={styles.run}>
      <div className={styles.head}>
        <span className={styles.live} data-live={running ? '' : undefined} />
        <span className={styles.headTitle}>执行过程</span>
        <RunElapsed start={message.at} end={running ? undefined : message.finishedAt} live={running} />
      </div>
      <div className={styles.timeline}>
        {visible.map((part) => part.kind === 'marker'
          ? <RunMarkerRow key={part.id} marker={part} />
          : (
            <RunStepRow
              key={part.id}
              step={part}
              current={part.id === currentStepId}
              autoFold={autoFold}
              readRecord={readRecord}
              Slot={Slot}
              onOpenFile={onOpenFile}
            />
          ))}
      </div>
    </section>
  )
}

function RunStepRow({ step, current, autoFold, readRecord, Slot, onOpenFile }: {
  step: RunStep
  current: boolean
  autoFold: boolean
  readRecord?: (recordId: string) => Promise<ToolRecord>
  Slot: SlotComponent
  onOpenFile: (file: ModifiedFile) => void
}) {
  const files = modifiedFilesOfStep(step)
  const runningTools = step.tools.filter((tool) => tool.status === 'running')
  const settledTools = step.tools.filter((tool) => tool.status !== 'running')
  return (
    <section className={styles.step} data-current={current ? '' : undefined} data-status={step.status}>
      <StepSummary step={step} current={current} />
      {files.length > 0 && <FileChanges files={files} onOpenFile={onOpenFile} />}
      {settledTools.length > 0 && (
        <ToolFold
          tools={settledTools}
          autoFold={autoFold}
          readRecord={readRecord}
          Slot={Slot}
        />
      )}
      {runningTools.length > 0 && (
        <Tools tools={runningTools} autoFold={autoFold} readRecord={readRecord} Slot={Slot} />
      )}
    </section>
  )
}

function StepSummary({ step, current }: { step: RunStep; current: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const summaryRef = useRef<HTMLSpanElement>(null)
  const rich = (step.reasoning?.trim() || step.text.trim())
  const summary = summaryOf(step)
  const canExpand = rich.length > summary.length || rich.includes('\n')
  useEffect(() => {
    const element = summaryRef.current
    if (element === null || !current) return
    element.scrollTop = element.scrollHeight
  }, [current, summary])
  return (
    <div className={styles.stepWrap}>
      <div className={styles.stepHead}>
        <span className={styles.stepMark} data-live={current ? '' : undefined} aria-hidden="true">{current ? '•' : '✓'}</span>
        <button
          type="button"
          className={styles.stepSummaryButton}
          aria-expanded={canExpand ? expanded : undefined}
          onClick={() => canExpand && setExpanded((value) => !value)}
        >
          <span ref={summaryRef} className={styles.stepSummary}>{summary || (current ? '正在处理…' : '已完成这一步')}</span>
          {canExpand && <span className={styles.chevron}>{expanded ? '⌃' : '⌄'}</span>}
        </button>
      </div>
      {expanded && rich && <pre className={styles.reasoningBody}>{rich}</pre>}
    </div>
  )
}

function ToolFold({ tools, autoFold, readRecord, Slot }: {
  tools: ToolCall[]
  autoFold: boolean
  readRecord?: (recordId: string) => Promise<ToolRecord>
  Slot: SlotComponent
}) {
  const names = [...new Set(tools.map((tool) => toolTitle(tool)))].join(' · ')
  const running = tools.some((tool) => tool.status === 'running')
  return (
    <details className={styles.toolFold}>
      <summary>
        <span className={styles.toolFoldMark}>{tools[0]?.tool.charAt(0).toUpperCase() ?? 'T'}</span>
        <span className={styles.toolFoldNames}>{names}</span>
        <span className={styles.toolFoldCount}>{tools.length} 个工具</span>
        <span className={styles.toolFoldStatus}>{running ? '运行中' : '已完成'}</span>
        <span className={styles.chevron}>›</span>
      </summary>
      <div className={styles.toolFoldBody}>
        <Tools tools={tools} autoFold={autoFold} readRecord={readRecord} Slot={Slot} />
      </div>
    </details>
  )
}

function latestLine(text: string): string {
  const visible = text.trimEnd()
  const newline = visible.lastIndexOf('\n')
  return newline === -1 ? visible : visible.slice(newline + 1)
}

function firstLine(text: string): string {
  const newline = text.indexOf('\n')
  return newline === -1 ? text : text.slice(0, newline)
}

function summaryOf(step: RunStep): string {
  const text = (step.text.trim() || step.reasoning?.trim() || '').replace(/\s+/g, ' ')
  if (text) return step.status === 'streaming' ? text.slice(-120) : text.slice(0, 120)
  const tool = step.tools.at(-1)
  if (tool) {
    const title = toolTitle(tool)
    return step.status === 'streaming' || step.status === 'waiting' ? `${title}…` : title
  }
  return step.status === 'waiting' ? '等待工具结果…' : '已完成这一步'
}

function RunMarkerRow({ marker }: { marker: RunMarker }) {
  return (
    <div className={styles.marker} data-tone={marker.tone}>
      <span>{marker.label}{marker.detail ? ` · ${marker.detail}` : ''}</span>
    </div>
  )
}

function Tools({ tools, autoFold, readRecord, Slot }: {
  tools: ToolCall[]
  autoFold: boolean
  readRecord?: (recordId: string) => Promise<ToolRecord>
  Slot: SlotComponent
}) {
  return (
    <div className={styles.tools}>
      {tools.map((tool) => {
        const card = { tool, compact: true, autoFold, readRecord }
        return <Slot key={tool.callId} name="conversation.tool" props={card} fallback={<ToolCard {...card} />} />
      })}
    </div>
  )
}

function FileChanges({ files, onOpenFile }: { files: ModifiedFile[]; onOpenFile: (file: ModifiedFile) => void }) {
  return (
    <div className={styles.files} aria-label="修改的文件">
      {files.map((file) => (
        <button type="button" className={styles.file} key={`${file.callId}:${file.path}`} onClick={() => onOpenFile(file)} title={file.path}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
            <path d="M6 3h8l4 4v14H6zM14 3v5h4M9 13h6M9 17h5" />
          </svg>
          <span>{file.path.split(/[\\/]/).pop() ?? file.path}</span>
          <small>{file.tool === 'write' ? '写入' : '编辑'}</small>
        </button>
      ))}
    </div>
  )
}

function modifiedFilesOfStep(step: RunStep): ModifiedFile[] {
  return step.tools.flatMap((tool) => {
    if (tool.tool !== 'write' && tool.tool !== 'edit') return []
    const args = tool.args && typeof tool.args === 'object' ? tool.args as Record<string, unknown> : {}
    const path = typeof args.file_path === 'string' ? args.file_path : ''
    if (!path) return []
    return [{
      path,
      tool: tool.tool,
      callId: tool.callId,
      ...(tool.startedAt === undefined ? {} : { at: tool.startedAt }),
      ...(typeof args.content === 'string' ? { content: args.content } : {}),
      ...(typeof args.old_string === 'string' ? { oldText: args.old_string } : {}),
      ...(typeof args.new_string === 'string' ? { newText: args.new_string } : {}),
    }]
  })
}

function RunElapsed({ start, end, live }: { start: number; end?: number; live: boolean }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [live])
  return <span className={styles.elapsed}>{formatDuration(Math.max(0, (end ?? (live ? now : start)) - start))}</span>
}

function formatDuration(ms: number): string {
  const seconds = Math.floor(ms / 1000)
  const h = Math.floor(seconds / 3600)
  const m = Math.floor(seconds % 3600 / 60)
  const s = seconds % 60
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}
