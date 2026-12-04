import type { SessionEvent } from '@meng/session'
import { isReadOnlyBashCommand } from '@meng/tools'

export type RunMarkerKind = 'read' | 'write' | 'search' | 'verify'
export type RunMarkerStatus = 'running' | 'ok' | 'failed' | 'blocked'
export type VerificationKind = 'test' | 'build' | 'typecheck' | 'lint' | 'check' | 'command'

export interface RunMarker {
  seq: number
  callId: string
  tool: string
  kind: RunMarkerKind
  status: RunMarkerStatus
  target?: string
  verification?: VerificationKind
}

export interface RunSnapshot {
  runId?: string
  startedAt: number
  markers: RunMarker[]
  modifiedFiles: string[]
  verificationMarkers: RunMarker[]
}

interface PendingCall {
  seq: number
  callId: string
  tool: string
  args: Record<string, unknown>
  kind?: RunMarkerKind
  target?: string
  verification?: VerificationKind
}

const MARKER_TOOLS = new Set([
  'read', 'write', 'edit', 'glob', 'grep', 'bash',
  'studio_create', 'studio_adapt',
  'studio_finish', 'studio_validate', 'studio_build', 'studio_pack',
  'studio_verify', 'studio_install', 'studio_install_package',
])

/**
 * 只投影“任务动作”，不投影工具输出。
 *
 * 这里刻意不 generic 地记录所有工具：memory_search、job_list、网页抓取等
 * 与当前读写证据无关，混进来只会让模型把状态当内容继续复述。
 */
export function snapshotCurrentRun(events: readonly SessionEvent[]): RunSnapshot | undefined {
  let turnIndex = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'turn/started') { turnIndex = i; break }
  }
  if (turnIndex < 0) return undefined
  const turn = events[turnIndex]!
  const runData = turn.data as { runId?: unknown }
  const runId = typeof runData.runId === 'string' && runData.runId ? runData.runId : undefined
  const inRun = (event: SessionEvent): boolean => {
    if (event.seq <= turn.seq) return false
    const id = (event.data as { runId?: unknown } | undefined)?.runId
    return runId === undefined || id === undefined || id === runId
  }

  const pending = new Map<string, PendingCall>()
  const markers: RunMarker[] = []

  for (const event of events) {
    if (!inRun(event)) continue
    const data = (event.data ?? {}) as Record<string, unknown>
    const callId = typeof data.callId === 'string' ? data.callId : ''
    if (!callId) continue
    if (event.type === 'tool/called') {
      const tool = typeof data.tool === 'string' ? data.tool : ''
      if (!MARKER_TOOLS.has(tool)) continue
      const args = data.args && typeof data.args === 'object' ? data.args as Record<string, unknown> : {}
      const classified = classifyCall(tool, args)
      if (!classified) continue
      pending.set(callId, {
        seq: event.seq,
        callId,
        tool,
        args,
        kind: classified.kind,
        ...(classified.target ? { target: classified.target } : {}),
        ...(classified.verification ? { verification: classified.verification } : {}),
      })
      continue
    }
    if (event.type === 'tool/completed') {
      const item = pending.get(callId)
      if (!item?.kind) continue
      markers.push({
        seq: item.seq,
        callId,
        tool: item.tool,
        kind: item.kind,
        status: data.ok === false ? 'failed' : 'ok',
        ...(item.target ? { target: item.target } : {}),
        ...(item.verification ? { verification: item.verification } : {}),
      })
      pending.delete(callId)
      continue
    }
    if (event.type === 'tool/blocked') {
      const item = pending.get(callId)
      const tool = typeof data.tool === 'string' ? data.tool : item?.tool ?? ''
      if (!MARKER_TOOLS.has(tool)) continue
      const classified = item?.kind ? item : classifyCall(tool, {})
      if (!classified?.kind) continue
      markers.push({
        seq: item?.seq ?? event.seq,
        callId,
        tool,
        kind: classified.kind,
        status: 'blocked',
        ...(classified.target ? { target: classified.target } : {}),
        ...(classified.verification ? { verification: classified.verification } : {}),
      })
      pending.delete(callId)
    }
  }

  for (const item of pending.values()) {
    if (!item.kind) continue
    markers.push({
      seq: item.seq,
      callId: item.callId,
      tool: item.tool,
      kind: item.kind,
      status: 'running',
      ...(item.target ? { target: item.target } : {}),
      ...(item.verification ? { verification: item.verification } : {}),
    })
  }

  const modifiedFiles = unique(markers
    .filter((marker) => marker.kind === 'write' && marker.status === 'ok' && marker.target)
    .map((marker) => marker.target!))
  const verificationMarkers = markers.filter((marker) => marker.kind === 'verify' && marker.status === 'ok')
  return { ...(runId ? { runId } : {}), startedAt: turn.at, markers, modifiedFiles, verificationMarkers }
}

export function hasValidationAfterLastWrite(snapshot: RunSnapshot): boolean {
  if (snapshot.modifiedFiles.length === 0) return true
  const lastWriteSeq = Math.max(...snapshot.markers
    .filter((marker) => marker.kind === 'write' && marker.status === 'ok')
    .map((marker) => marker.seq))
  const codeFiles = snapshot.modifiedFiles.filter(isCodeFile)
  if (codeFiles.length > 0) {
    return snapshot.verificationMarkers.some((marker) =>
      marker.seq > lastWriteSeq && marker.verification !== 'command'
    )
  }
  const readBack = snapshot.markers.some((marker) =>
    marker.kind === 'read' &&
    marker.status === 'ok' &&
    marker.seq > lastWriteSeq &&
    marker.target !== undefined &&
    snapshot.modifiedFiles.includes(marker.target)
  )
  return readBack || snapshot.verificationMarkers.some((marker) => marker.seq > lastWriteSeq)
}

export function dedupeMarkers(markers: readonly RunMarker[]): Array<RunMarker & { count: number }> {
  const out = new Map<string, RunMarker & { count: number }>()
  for (const marker of markers) {
    const key = [marker.kind, marker.tool, marker.target ?? '', marker.verification ?? '', marker.status].join('|')
    const found = out.get(key)
    if (found) found.count++
    else out.set(key, { ...marker, count: 1 })
  }
  return [...out.values()].sort((a, b) => a.seq - b.seq)
}

function classifyCall(tool: string, args: Record<string, unknown>): Pick<RunMarker, 'kind' | 'target' | 'verification'> | undefined {
  if (tool === 'read') return { kind: 'read', ...(pathOf(args) ? { target: pathOf(args)! } : {}) }
  if (tool === 'write' || tool === 'edit') return { kind: 'write', ...(pathOf(args) ? { target: pathOf(args)! } : {}) }
  if (tool === 'glob') return { kind: 'search', ...(stringOf(args.pattern) ? { target: stringOf(args.pattern)! } : {}) }
  if (tool === 'grep') {
    const pattern = stringOf(args.pattern)
    return { kind: 'search', ...(pattern ? { target: pattern } : {}) }
  }
  if (tool === 'studio_create' || tool === 'studio_adapt') {
    const pluginId = stringOf(args.id) ?? stringOf(args.plugin_id) ?? stringOf(args.name)
    return { kind: 'write', ...(pluginId ? { target: pluginId } : {}) }
  }
  if (tool === 'bash') {
    const command = stringOf(args.command) ?? ''
    if (isReadOnlyBashCommand(command)) {
      return { kind: 'search', ...(command ? { target: command } : {}) }
    }
    const verification = verificationKind(command)
    return verification === 'command' ? undefined : { kind: 'verify', verification }
  }
  if (tool === 'studio_finish' || tool === 'studio_validate' || tool === 'studio_verify' || tool === 'studio_install' || tool === 'studio_install_package') {
    return { kind: 'verify', verification: 'check' }
  }
  if (tool === 'studio_build' || tool === 'studio_pack') {
    return { kind: 'verify', verification: 'build' }
  }
  return undefined
}

function verificationKind(command: string): VerificationKind {
  if (/\b(?:test|vitest|jest|pytest|go\s+test|cargo\s+test)\b/i.test(command)) return 'test'
  if (/\b(?:typecheck|tsc(?:\s|$))\b/i.test(command)) return 'typecheck'
  if (/\b(?:build|vite\s+build|pnpm\s+run\s+build)\b/i.test(command)) return 'build'
  if (/\b(?:lint|eslint|ruff)\b/i.test(command)) return 'lint'
  if (/\b(?:check|verify|validate)\b/i.test(command)) return 'check'
  return 'command'
}

function pathOf(args: Record<string, unknown>): string | undefined {
  const raw = args.file_path ?? args.path
  return typeof raw === 'string' && raw.trim() ? raw.trim().slice(0, 300) : undefined
}

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 300) : undefined
}

function isCodeFile(file: string): boolean {
  return /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|php|css|scss|vue|svelte)$/i.test(file)
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)]
}

export interface RuntimeTodoItem {
  content: string
  status: string
}

export interface RuntimeGoalState {
  phase: string
  objective: string
  rounds: string
  blockedReason?: string
}

export interface RuntimeSubagentState {
  id: string
  role: string
  status: 'running'
  mainLane: string
  objective?: string
}

export interface RuntimeTaskState {
  phase: 'research' | 'execute' | 'verify'
  firstArtifact?: string
  nextAction?: string
  researchClosed?: true
  researchCloseClaims?: number
  researchReadOnlyCallsSinceClose?: number
}

export interface RuntimeState {
  plan: {
    mode: 'active' | 'off'
    approved?: string
  }
  goal?: RuntimeGoalState
  todo: {
    done: number
    total: number
    current?: string
    items?: RuntimeTodoItem[]
  }
  files: {
    read: string[]
    modified: string[]
    verified: VerificationKind[]
  }
  validation?: {
    needed: true
    changed: string[]
  }
  task?: RuntimeTaskState
  subagents?: RuntimeSubagentState[]
  truncated?: true
}

export interface RuntimeStateLimits {
  planChars: number
  goalChars: number
  todoItems: number
  todoChars: number
  files: number
  subagents: number
  subagentChars: number
}

const RUNTIME_STATE_LEVELS: readonly RuntimeStateLimits[] = [
  { planChars: 1600, goalChars: 400, todoItems: 24, todoChars: 200, files: 16, subagents: 8, subagentChars: 180 },
  { planChars: 800, goalChars: 240, todoItems: 12, todoChars: 140, files: 8, subagents: 4, subagentChars: 120 },
  { planChars: 400, goalChars: 140, todoItems: 6, todoChars: 100, files: 4, subagents: 2, subagentChars: 80 },
  { planChars: 200, goalChars: 80, todoItems: 3, todoChars: 72, files: 2, subagents: 1, subagentChars: 60 },
  { planChars: 0, goalChars: 48, todoItems: 1, todoChars: 48, files: 1, subagents: 0, subagentChars: 40 },
]

/**
 * 运行状态是会话日志的只读投影。
 *
 * 不保存第二份可变状态，也不把工具正文塞进 JSON。这里只回答：
 * 当前是否在计划中、正在做什么、改过什么、验证是否缺失、哪些子代理还在跑。
 */
export function runtimeStateFromEvents(events: readonly SessionEvent[]): RuntimeState | undefined {
  let planMode: 'active' | 'off' = 'off'
  let approvedPlan = ''
  let goal: RuntimeGoalState | undefined
  let todos: RuntimeTodoItem[] = []
  const activeSubagents = new Map<string, RuntimeSubagentState>()

  for (const event of events) {
    const data = (event.data ?? {}) as Record<string, unknown>
    if (event.type === 'plan/mode') {
      planMode = data.active === true ? 'active' : 'off'
      continue
    }
    if (event.type === 'plan/submitted') {
      if (typeof data.plan === 'string' && data.plan.trim()) approvedPlan = data.plan.trim()
      continue
    }
    if (event.type === 'todo/write') {
      const raw = data.todos
      todos = Array.isArray(raw) ? raw.flatMap((item): RuntimeTodoItem[] => {
        if (!item || typeof item !== 'object') return []
        const row = item as { content?: unknown; status?: unknown }
        const content = typeof row.content === 'string' ? row.content.trim() : ''
        const status = typeof row.status === 'string' ? row.status : ''
        return content && status ? [{ content, status }] : []
      }) : []
      continue
    }
    if (event.type === 'goal/change') {
      const raw = data.goal
      if (!raw || typeof raw !== 'object') {
        goal = undefined
        continue
      }
      const row = raw as Record<string, unknown>
      if (typeof row.phase === 'string' && typeof row.objective === 'string') {
        goal = {
          phase: row.phase,
          objective: row.objective.trim(),
          rounds: `${typeof row.roundsStarted === 'number' ? row.roundsStarted : 0}/${typeof row.maxGoalRounds === 'number' ? row.maxGoalRounds : 0}`,
          ...(typeof row.blockedReason === 'string' && row.blockedReason.trim()
            ? { blockedReason: row.blockedReason.trim() }
            : {}),
        }
      }
      continue
    }
    if (event.type === 'subagent/started') {
      const id = typeof data.id === 'string' ? data.id : ''
      if (!id) continue
      activeSubagents.set(id, {
        id,
        role: typeof data.role === 'string' ? data.role : 'explorer',
        status: 'running',
        mainLane: typeof data.mainLane === 'string' ? data.mainLane : '',
        ...(typeof data.objective === 'string' && data.objective.trim() ? { objective: data.objective.trim() } : {}),
      })
      continue
    }
    if (event.type === 'subagent/completed') {
      const id = typeof data.id === 'string' ? data.id : ''
      if (id) activeSubagents.delete(id)
    }
  }

  const snapshot = snapshotCurrentRun(events)
  const readFiles = snapshot
    ? unique(dedupeMarkers(snapshot.markers)
        .filter((marker) => marker.kind === 'read' && marker.status === 'ok' && marker.target)
        .map((marker) => marker.target!))
    : []
  const modifiedFiles = snapshot?.modifiedFiles ?? []
  const verified = snapshot
    ? unique(snapshot.verificationMarkers.map((marker) => marker.verification ?? 'command')) as VerificationKind[]
    : []
  const needsValidation = Boolean(snapshot && modifiedFiles.length > 0 && !hasValidationAfterLastWrite(snapshot))
  const task = taskStateFromEvents(events, snapshot, needsValidation)
  const currentTodo = todos.find((item) => item.status === 'in_progress') ?? todos.find((item) => item.status !== 'completed')
  const done = todos.filter((item) => item.status === 'completed').length
  const active = [...activeSubagents.values()]

  const hasMeaningfulState = Boolean(
    planMode === 'active' ||
    approvedPlan ||
    (goal && goal.phase !== 'completed') ||
    todos.length > 0 ||
    readFiles.length > 0 ||
    modifiedFiles.length > 0 ||
    verified.length > 0 ||
    needsValidation ||
    task !== undefined ||
    active.length > 0
  )
  if (!hasMeaningfulState) return undefined

  return {
    plan: {
      mode: planMode,
      ...(approvedPlan ? { approved: approvedPlan } : {}),
    },
    ...(goal && goal.phase !== 'completed' ? { goal } : {}),
    todo: {
      done,
      total: todos.length,
      ...(currentTodo ? { current: currentTodo.content } : {}),
      ...(todos.length ? { items: todos } : {}),
    },
    files: {
      read: readFiles,
      modified: modifiedFiles,
      verified,
    },
    ...(needsValidation ? { validation: { needed: true as const, changed: modifiedFiles } } : {}),
    ...(task ? { task } : {}),
    ...(active.length ? { subagents: active } : {}),
  }
}

/** 渲染为一份有严格字符预算的 JSON 运行状态；绝不输出半截 JSON。 */
export function renderRuntimeState(events: readonly SessionEvent[], maxChars = 8_000): string {
  const state = runtimeStateFromEvents(events)
  if (!state) return ''
  const budget = Math.max(256, Math.floor(maxChars))
  for (const limits of RUNTIME_STATE_LEVELS) {
    const compacted = compactRuntimeState(state, limits)
    const json = JSON.stringify(compacted)
    const text = `<runtime-state>${json}</runtime-state>`
    if (text.length <= budget) return text
  }

  const done = state.todo.done
  const total = state.todo.total
  const minimal: RuntimeState = {
    plan: { mode: state.plan.mode },
    todo: { done, total },
    files: {
      read: [],
      modified: state.files.modified.slice(0, 1).map((item) => clipText(item, 80)),
      verified: state.files.verified.slice(0, 1),
    },
    ...(state.task ? { task: state.task } : {}),
    truncated: true,
  }
  const json = JSON.stringify(minimal)
  const text = `<runtime-state>${json}</runtime-state>`
  if (text.length <= budget) return text
  return ''
}

function compactRuntimeState(state: RuntimeState, limits: RuntimeStateLimits): RuntimeState {
  let truncated = false
  const clip = (value: string, max: number): string => {
    if (max <= 0) {
      truncated = true
      return ''
    }
    if (value.length <= max) return value
    truncated = true
    return `${value.slice(0, Math.max(0, max - 1))}…`
  }
  const planApproved = state.plan.approved ? clip(state.plan.approved, limits.planChars) : ''
  const goal = state.goal && limits.goalChars > 0
    ? {
        ...state.goal,
        objective: clip(state.goal.objective, limits.goalChars),
        ...(state.goal.blockedReason ? { blockedReason: clip(state.goal.blockedReason, limits.goalChars) } : {}),
      }
    : undefined
  const todoItems = (state.todo.items ?? []).slice(0, Math.max(0, limits.todoItems)).map((item) => ({
    content: clip(item.content, limits.todoChars),
    status: item.status,
  }))
  if ((state.todo.items?.length ?? 0) > todoItems.length) truncated = true
  const current = state.todo.current ? clip(state.todo.current, limits.todoChars) : ''
  const fileLimit = Math.max(0, limits.files)
  const read = state.files.read.slice(0, fileLimit).map((item) => clip(item, 240))
  const modified = state.files.modified.slice(0, fileLimit).map((item) => clip(item, 240))
  if (state.files.read.length > read.length || state.files.modified.length > modified.length) truncated = true
  const subagents = (state.subagents ?? []).slice(0, Math.max(0, limits.subagents)).map((item) => ({
    ...item,
    mainLane: clip(item.mainLane, limits.subagentChars),
    ...(item.objective ? { objective: clip(item.objective, limits.subagentChars) } : {}),
  }))
  if ((state.subagents?.length ?? 0) > subagents.length) truncated = true

  return {
    plan: {
      mode: state.plan.mode,
      ...(planApproved ? { approved: planApproved } : {}),
    },
    ...(goal ? { goal } : {}),
    todo: {
      done: state.todo.done,
      total: state.todo.total,
      ...(current ? { current } : {}),
      ...(todoItems.length ? { items: todoItems } : {}),
    },
    files: {
      read,
      modified,
      verified: state.files.verified.slice(0, fileLimit),
    },
    ...(state.validation
      ? {
          validation: {
            needed: true as const,
            changed: state.validation.changed.slice(0, fileLimit).map((item) => clip(item, 240)),
          },
        }
      : {}),
    ...(state.task ? { task: state.task } : {}),
    ...(subagents.length ? { subagents } : {}),
    ...(truncated ? { truncated: true as const } : {}),
  }
}

function taskStateFromEvents(
  events: readonly SessionEvent[],
  snapshot: RunSnapshot | undefined,
  needsValidation: boolean,
): RuntimeTaskState | undefined {
  if (!snapshot) return undefined
  const markers = dedupeMarkers(snapshot.markers)
  const artifactMarkers = markers.filter((marker) => marker.kind === 'write' && marker.status === 'ok')
  const researchMarkers = markers.filter((marker) => (marker.kind === 'read' || marker.kind === 'search') && marker.status === 'ok')
  if (artifactMarkers.length === 0 && researchMarkers.length === 0) return undefined

  const lastArtifact = artifactMarkers.at(-1)
  const verifiedAfterArtifact = lastArtifact
    ? markers.some((marker) => marker.kind === 'verify' && marker.status === 'ok' && marker.seq > lastArtifact.seq)
    : false
  const phase: RuntimeTaskState['phase'] = lastArtifact
    ? verifiedAfterArtifact ? 'verify' : 'execute'
    : 'research'
  const researchClosed = hasResearchCloseClaimInCurrentRun(events)
  const readOnlySinceClose = researchClosed === undefined
    ? 0
    : markers.filter((marker) =>
        marker.seq > researchClosed.firstClaimSeq &&
        (marker.kind === 'read' || marker.kind === 'search')
      ).length

  return {
    phase,
    ...(artifactMarkers[0]?.target ? { firstArtifact: artifactMarkers[0].target } : {}),
    ...(phase === 'research' && researchClosed
      ? {
          nextAction: 'make the first concrete change, ask the one missing question, or answer from current evidence',
          researchClosed: true as const,
          researchCloseClaims: researchClosed.claims,
          researchReadOnlyCallsSinceClose: readOnlySinceClose,
        }
      : phase === 'execute' && needsValidation
        ? { nextAction: 'validate the current changes' }
        : {}),
  }
}

function hasResearchCloseClaimInCurrentRun(events: readonly SessionEvent[]): {
  claims: number
  firstClaimSeq: number
} | undefined {
  let start = 0
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'turn/started') {
      start = events[i]!.seq
      break
    }
  }
  let claims = 0
  let firstClaimSeq: number | undefined
  for (const event of events) {
    if (event.seq <= start || event.type !== 'llm/completed') continue
    const text = (event.data as { text?: unknown } | undefined)?.text
    if (typeof text === 'string' && hasResearchCloseClaim(text)) {
      claims++
      firstClaimSeq ??= event.seq
    }
  }
  return firstClaimSeq === undefined ? undefined : { claims, firstClaimSeq }
}

function hasResearchCloseClaim(text: string): boolean {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return false
  return /(?:调研|研究|调查|探索|分析|资料|信息|事实|契约)[^。！？!?\n]{0,32}(?:已经|已)?(?:足够|充分|完成|结束|够了|齐了|闭合|摸清|清楚|明确|收尾)/i.test(normalized) ||
    /(?:现在|接下来|下面|开始).{0,12}(?:实现|动手|编写|创建|修改|开发|交付)/i.test(normalized) ||
    /(?:research|investigation|analysis|exploration|contract)[^.!?\n]{0,48}(?:complete|completed|finished|sufficient|enough|closed|clear)/i.test(normalized) ||
    /(?:now|next|start).{0,20}(?:implement|write|create|edit|build|deliver)/i.test(normalized)
}

function clipText(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, Math.max(0, max - 1))}…`
}
