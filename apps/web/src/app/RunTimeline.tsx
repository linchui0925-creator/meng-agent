import { useCallback, useEffect, useRef, useState } from 'react'

import type { SlotComponent, ToolRecord } from './layout.ts'
import { toolTitle, type Message, type ModifiedFile, type RunMarker, type RunPart, type RunStep, type ToolCall } from './conversation.ts'
import { ToolCard } from './ToolCard.tsx'
import { completedRunSummary, latestRunActivity } from './run-presentation.ts'
import styles from './RunTimeline.module.css'

interface RunTimelineProps {
  message: Message
  /** 下一条用户消息已经出现时，这一轮的完成态自动收起。 */
  collapseCompleted: boolean
  autoFold: boolean
  readRecord?: (recordId: string) => Promise<ToolRecord>
  Slot: SlotComponent
  onOpenFile: (file: ModifiedFile) => void
}

const ACTIVITY_SETTLE_MS = 160
const EMPTY_PARTS: RunPart[] = []

export function RunTimeline({ message, collapseCompleted, autoFold, readRecord, Slot, onOpenFile }: RunTimelineProps) {
  const running = message.status === 'streaming'
  const failed = message.status === 'error'
  const parts = message.steps ?? EMPTY_PARTS
  const lastStep = [...parts].reverse().find((part): part is RunStep => part.kind === 'step')
  const visible = parts.filter((part) => {
    if (part.kind === 'marker') return true
    // 最终回答由正文区展示，不在执行过程里重复一遍。
    if (!running && part.id === lastStep?.id && part.tools.length === 0) return false
    return true
  })

  // 最新一轮完成态保持展开；下一条用户消息出现后才收起。
  const [open, setOpen] = useState(running || !collapseCompleted)
  useEffect(() => {
    setOpen(running || !collapseCompleted)
  }, [running, collapseCompleted])

  const rawActivity = latestRunActivity(parts)
  const rawDetail = rawActivity.detail || latestClause(parts)
  const activityLabel = useStableText(running ? rawActivity.label : '', ACTIVITY_SETTLE_MS)
  const activityDetail = useStableText(running ? rawDetail : '', ACTIVITY_SETTLE_MS)
  const completion = completedRunSummary(parts)
  const processRef = useRef<HTMLDivElement>(null)
  const processAtBottom = useRef(true)
  const processFrame = useRef<number | undefined>(undefined)

  const followProcess = useCallback(() => {
    if (processFrame.current !== undefined) return
    processFrame.current = requestAnimationFrame(() => {
      processFrame.current = undefined
      const element = processRef.current
      if (element === null || !processAtBottom.current) return
      element.scrollTop = element.scrollHeight
    })
  }, [])

  useEffect(() => {
    if (!open) return
    processAtBottom.current = true
    followProcess()
  }, [followProcess, open])

  useEffect(() => {
    if (running && open) followProcess()
  }, [followProcess, open, parts, running])

  useEffect(() => () => {
    if (processFrame.current !== undefined) cancelAnimationFrame(processFrame.current)
  }, [])

  if (visible.length === 0) return null

  return (
    <section className={styles.run} data-live={running ? '' : undefined} data-failed={failed ? '' : undefined}>
      <button
        type="button"
        className={styles.workbar}
        aria-expanded={open}
        aria-controls={`run-${message.id}`}
        onClick={() => setOpen((value) => !value)}
        title={running ? [activityLabel, activityDetail].filter(Boolean).join(' · ') : completion}
      >
        <span className={styles.statusMark} aria-hidden="true">
          {running ? <span className={styles.breatheDot} /> : <span className={styles.doneMark}>{failed ? '!' : '✓'}</span>}
        </span>
        {running ? (
          <>
            <strong className={styles.workTitle}>正在{activityLabel || '准备任务'}</strong>
            {activityDetail !== '' && <span className={styles.workDetail}>· {activityDetail}</span>}
            <RunElapsed start={message.at} live />
          </>
        ) : (
          <>
            <strong className={styles.workTitle}>{failed ? '已中止' : '已完成'}</strong>
            <RunElapsed start={message.at} end={message.finishedAt} live={false} />
            <span className={styles.workDetail}>{completion}</span>
          </>
        )}
        <span className={styles.workChevron} data-open={open ? '' : undefined} aria-hidden="true">›</span>
      </button>

      {open && (
        <div className={styles.processViewport}>
          <div
            ref={processRef}
            id={`run-${message.id}`}
            className={styles.processBody}
            onScroll={(event) => {
              const element = event.currentTarget
              processAtBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24
            }}
          >
            {visible.map((part) => part.kind === 'marker'
              ? <RunMarkerRow key={part.id} marker={part} />
              : (
                <RunStepRow
                  key={part.id}
                  step={part}
                  current={running && part.id === lastStep?.id}
                  running={running}
                  autoFold={autoFold}
                  readRecord={readRecord}
                  Slot={Slot}
                  onOpenFile={onOpenFile}
                />
              ))}
          </div>
        </div>
      )}
    </section>
  )
}

function RunStepRow({ step, current, running, autoFold, readRecord, Slot, onOpenFile }: {
  step: RunStep
  current: boolean
  running: boolean
  autoFold: boolean
  readRecord?: (recordId: string) => Promise<ToolRecord>
  Slot: SlotComponent
  onOpenFile: (file: ModifiedFile) => void
}) {
  const files = modifiedFilesOfStep(step)
  const narrative = latestMeaningfulClause(step.text || step.reasoning || '')
  const showSummary = step.tools.length === 0 || narrative !== ''
  return (
    <div className={styles.step} data-current={current ? '' : undefined} data-status={step.status}>
      {showSummary && <StepSummary step={step} current={current} narrative={narrative} />}
      {files.length > 0 && <FileChanges files={files} onOpenFile={onOpenFile} />}
      {step.tools.length > 0 && (
        <div className={styles.toolList}>
          <Tools tools={step.tools} autoFold={running ? false : autoFold} readRecord={readRecord} Slot={Slot} />
        </div>
      )}
    </div>
  )
}

function StepSummary({ step, current, narrative }: { step: RunStep; current: boolean; narrative: string }) {
  const [expanded, setExpanded] = useState(false)
  const text = step.text.trim()
  const reasoning = step.reasoning?.trim() ?? ''
  const hasDetails = text !== '' || reasoning !== ''
  const summary = narrative || summaryOf(step)
  return (
    <div className={styles.stepWrap}>
      <div className={styles.stepHead}>
        <span className={styles.stepMark} data-live={current ? '' : undefined} aria-hidden="true">
          {step.status === 'error' ? '!' : current ? '•' : '✓'}
        </span>
        <button
          type="button"
          className={styles.stepSummaryButton}
          aria-expanded={hasDetails ? expanded : undefined}
          disabled={!hasDetails}
          onClick={() => hasDetails && setExpanded((value) => !value)}
          title={summary}
        >
          <span className={styles.stepSummary}>{summary || (current ? '正在处理…' : '已完成这一步')}</span>
          {hasDetails && <span className={styles.stepChevron} data-open={expanded ? '' : undefined}>⌄</span>}
        </button>
      </div>
      {expanded && hasDetails && (
        <div className={styles.stepDetails}>
          {reasoning !== '' && <div className={styles.reasoningText}>{reasoning}</div>}
          {text !== '' && <div className={styles.stepText}>{text}</div>}
        </div>
      )}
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
    <>
      {tools.map((tool) => {
        const card = { tool, compact: true, autoFold, readRecord }
        return <Slot key={tool.callId} name="conversation.tool" props={card} fallback={<ToolCard {...card} />} />
      })}
    </>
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

function RunMarkerRow({ marker }: { marker: RunMarker }) {
  return (
    <div className={styles.marker} data-tone={marker.tone}>
      <span>{marker.label}{marker.detail ? ` · ${marker.detail}` : ''}</span>
    </div>
  )
}

function latestClause(parts: RunPart[]): string {
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]
    if (part?.kind !== 'step') continue
    const detail = latestMeaningfulClause(part.text || part.reasoning || '')
    if (detail !== '') return detail
  }
  return ''
}

function latestMeaningfulClause(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return ''
  const sentences = normalized.split(/(?<=[。！？!?])\s*/).filter(Boolean)
  const latest = sentences.at(-1) ?? normalized
  const clauses = latest.split(/[，,]\s*/).filter(Boolean)
  const meaningful = clauses.length > 1 && clauses[0]!.length <= 28
    ? clauses.slice(1).join('，')
    : latest
  return meaningful.slice(0, 120)
}

function summaryOf(step: RunStep): string {
  const action = actionSummaryOf(step)
  if (action) return action.slice(0, 160)
  const detail = latestMeaningfulClause(step.text || step.reasoning || '')
  if (detail) return detail
  return step.status === 'waiting' ? '等待工具结果…' : '已完成这一步'
}

function actionSummaryOf(step: RunStep): string {
  if (step.tools.length === 0) return ''
  const files = modifiedFilesOfStep(step)
  if (files.length > 0) {
    const names = files.slice(0, 2).map((file) => file.path.split(/[\\/]/).pop() ?? file.path)
    return `${names.join('、')}${files.length > 2 ? ` 等 ${files.length} 个文件` : ''}`
  }
  const titles = [...new Set(step.tools.map((tool) => toolTitle(tool)))]
  return `${titles.slice(0, 2).join(' · ')}${step.tools.length > 2 ? ` · 等 ${step.tools.length} 项` : ''}`
}

function useStableText(value: string, delay: number): string {
  const [stable, setStable] = useState(value)
  const latest = useRef(value)
  latest.current = value
  useEffect(() => {
    if (value === stable) return
    const timer = setTimeout(() => setStable(latest.current), delay)
    return () => clearTimeout(timer)
  }, [delay, stable, value])
  return stable
}

function RunElapsed({ start, end, live }: { start: number; end?: number; live: boolean }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!live) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [live])
  return (
    <span className={styles.elapsed} data-done={live ? undefined : ''}>
      {formatDuration(Math.max(0, (end ?? (live ? now : start)) - start))}
    </span>
  )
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
