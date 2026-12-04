import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import type { Ctx, Disposer } from '@meng/core'
import type { LoopService } from '@meng/loop'
import type { PreDecision, ToolCall, ToolDef } from '@meng/tools'
import type { SessionEvent, SessionService } from '@meng/session'
import {
  provideSubagent,
  type SubagentLiveStatus,
  type SubagentRequest,
  type SubagentResult,
  type SubagentRole,
  type SubagentRun,
  type SubagentService,
  type SubagentSnapshot,
} from '@meng/subagent'
import { HttpError, type WebService } from '@meng/web'

export const name = 'meng-plugin-subagent-local'
export const inject = ['session', 'loop']

export interface SubagentConfig {
  maxConcurrent?: number
  maxResultChars?: number
}

interface RunState {
  status: SubagentLiveStatus
  lastActivityAt: number
  lastEventSeq?: number
  lastTool?: string
  lastText?: string
  toolCalls: number
  summary?: string
  error?: string
  finishedAt?: number
}

interface InternalRun extends SubagentRun {
  parentSessionId: string
  controller: AbortController
  settled: boolean
  role: SubagentRole
  writeScope: string[]
  state: RunState
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function latestModel(events: readonly SessionEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'llm/completed') continue
    const model = (event.data as { model?: unknown }).model
    if (typeof model === 'string' && model.trim()) return model
  }
  return undefined
}

function finalText(session: SessionService, sessionId: string): string {
  const events = session.read(sessionId)
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'llm/completed') continue
    const data = event.data as { text?: unknown; toolCalls?: unknown }
    const text = typeof data.text === 'string' ? data.text.trim() : ''
    if (text && (!Array.isArray(data.toolCalls) || data.toolCalls.length === 0)) return text
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'llm/completed') continue
    const text = (event.data as { text?: unknown }).text
    if (typeof text === 'string' && text.trim()) return text.trim()
  }
  return ''
}

function subagentPrompt(role: SubagentRole, objective: string, writeScope: readonly string[]): string {
  const common = [
    '<subagent_task>',
    `Role: ${role}`,
    `Objective: ${objective}`,
    'You are an isolated child agent and do not inherit the parent conversation. Complete only this objective and do not expand scope.',
    'Do not call subagent or ralph, and do not create a long-running goal.',
  ]
  const roleLines = role === 'explorer'
    ? [
        'Read-only exploration: use read, grep, glob, and skill to locate facts and files.',
        'Do not modify files or run state-changing commands.',
        'Report format: conclusion, evidence paths, unresolved items, and recommended next step for the parent.',
      ]
    : role === 'reviewer'
      ? [
          'Independent review: inspect goal-relevant changes, boundaries, regression risk, and acceptance gaps.',
          'Read-only: do not modify files. Every finding must include file or behavior evidence and severity.',
          'Report format: findings, evidence, recommended fixes, and checks not yet run.',
        ]
      : [
          `Write only within write_scope: ${writeScope.join(', ')}.`,
          'Do not modify files outside scope and do not perform unrelated refactors.',
          'After implementation, run scope-relevant verification and report changed files, test commands, and remaining risk.',
        ]
  return [...common, ...roleLines, '</subagent_task>'].join('\n')
}

function excludedToolsForRole(role: SubagentRole): string[] {
  const common = ['subagent', 'ralph', 'create_goal', 'update_goal']
  if (role === 'explorer' || role === 'reviewer') {
    return [...common, 'write', 'edit', 'bash', 'todo_write', 'enter_plan_mode', 'exit_plan_mode']
  }
  return common
}

function normalizeScope(workspace: string | undefined, scopes: readonly string[]): string[] {
  const root = resolve(workspace ?? process.cwd())
  return scopes.map((scope) => {
    const abs = resolve(root, scope)
    const rel = relative(root, abs)
    if (!rel) return '.'
    if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`writeScope 越界: ${scope}`)
    return rel.split(sep).join('/')
  })
}

function withinScope(scopes: readonly string[], file: string, workspace: string | undefined): boolean {
  const root = resolve(workspace ?? process.cwd())
  const target = relative(root, resolve(root, file)).split(sep).join('/')
  if (target.startsWith('..') || isAbsolute(target)) return false
  return scopes.some((scope) => scope === '.' || target === scope || target.startsWith(`${scope}/`))
}

function scopesOverlap(a: readonly string[], b: readonly string[]): boolean {
  return a.some((left) => b.some((right) =>
    left === '.' || right === '.' || left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
  ))
}

export function apply(ctx: Ctx, config: SubagentConfig = {}): Disposer {
  const session = ctx.get<SessionService>('session')
  const loop = ctx.get<LoopService>('loop')
  if (!session || !loop) throw new Error('subagent-local 需要 session / loop')
  const maxConcurrent = Math.max(1, Math.floor(config.maxConcurrent ?? 4))
  const maxResultChars = Math.max(2000, Math.floor(config.maxResultChars ?? 16_000))
  const runs = new Map<string, InternalRun>()
  const byParent = new Map<string, Set<string>>()
  const childScopes = new Map<string, { role: SubagentRole; writeScope: string[]; workspace?: string }>()
  let active = 0
  const hasOverlappingWorker = (parentSessionId: string, scopes: readonly string[]): boolean => {
    for (const id of byParent.get(parentSessionId) ?? []) {
      const run = runs.get(id)
      if (!run || run.settled || run.role !== 'worker') continue
      if (scopesOverlap(run.writeScope, scopes)) return true
    }
    return false
  }

  const service: SubagentService = {
    start(input: SubagentRequest): SubagentRun {
      if (active >= maxConcurrent) throw new Error(`子智能体并发已达上限 ${maxConcurrent}`)
      const objective = input.objective.trim()
      if (!objective) throw new Error('子智能体 objective 不能为空')
      const mainLane = input.mainLane?.trim() || '等待并验收子代理结果'
      if (!input.parentSessionId) throw new Error('子智能体缺少 parentSessionId')
      const id = `sub-${randomUUID().slice(0, 8)}`
      const sessionId = `sess-${id}`
      const startedAt = Date.now()
      const controller = new AbortController()
      const parentSignal = input.signal
      if (parentSignal) {
        if (parentSignal.aborted) controller.abort(parentSignal.reason)
        else parentSignal.addEventListener('abort', () => controller.abort(parentSignal.reason), { once: true })
      }
      const workspace = input.workspace ?? session.workspaceOf(input.parentSessionId)
      const model = input.model ?? latestModel(session.read(input.parentSessionId))
      const role = input.role ?? 'explorer'
      const writeScope = input.writeScope ?? []
      if (role === 'worker' && writeScope.length === 0) throw new Error('worker 必须提供 writeScope')
      const normalizedScope = role === 'worker' ? normalizeScope(workspace, writeScope) : []
      if (role === 'worker' && hasOverlappingWorker(input.parentSessionId, normalizedScope)) {
        throw new Error('同一父会话已有重叠写范围的 Worker 在运行；请拆成互不重叠的目录或串行执行')
      }

      session.append(sessionId, 'session/created', {
        title: `子智能体 · ${input.title?.trim() || objective.slice(0, 40)}`,
        ...(workspace ? { workspace } : {}),
      })
      session.append(input.parentSessionId, 'subagent/started', {
        id,
        childSessionId: sessionId,
        title: input.title?.trim() || objective.slice(0, 80),
        objective: objective.slice(0, 1000),
        mainLane,
        role,
        ...(normalizedScope.length ? { writeScope: normalizedScope } : {}),
        startedAt,
      })
      const parentSet = byParent.get(input.parentSessionId) ?? new Set<string>()
      parentSet.add(id)
      byParent.set(input.parentSessionId, parentSet)
      active++
      childScopes.set(sessionId, { role, writeScope: normalizedScope, ...(workspace ? { workspace } : {}) })

      const state: RunState = {
        status: 'running',
        lastActivityAt: startedAt,
        toolCalls: 0,
      }
      let run: InternalRun
      const done = (async (): Promise<SubagentResult> => {
        let status: SubagentResult['status'] = 'failed'
        let error: string | undefined
        try {
          for await (const event of loop.run({
            sessionId,
            text: subagentPrompt(role, objective, normalizedScope),
            ...(model ? { model } : {}),
            ...(input.runId ? { runId: `${input.runId}-${id}` } : { runId: id }),
            signal: controller.signal,
            excludeTools: excludedToolsForRole(role),
          })) {
            const latest = session.read(sessionId).at(-1)
            state.lastActivityAt = Date.now()
            if (latest) state.lastEventSeq = latest.seq
            if (event.type === 'text') state.lastText = event.text
            if (event.type === 'tool') {
              state.lastTool = event.call.name
              state.toolCalls++
            }
            if (event.type === 'done') {
              status = event.reason === 'stop' ? 'completed' : event.reason === 'aborted' ? 'aborted' : 'failed'
              state.status = status
              if (event.reason === 'error') error = event.error ?? '子智能体执行失败'
            }
          }
        } catch (err) {
          status = controller.signal.aborted ? 'aborted' : 'failed'
          error = errText(err)
        } finally {
          childScopes.delete(sessionId)
        }
        const finishedAt = Date.now()
        const summary = finalText(session, sessionId).slice(0, maxResultChars)
          || (status === 'completed' ? '子智能体完成，但没有返回文字报告' : (error ?? '子智能体未返回报告'))
        const result: SubagentResult = {
          id,
          sessionId,
          status,
          summary,
          ...(error ? { error } : {}),
          role,
          mainLane,
          ...(normalizedScope.length ? { writeScope: normalizedScope } : {}),
          startedAt,
          finishedAt,
        }
        state.status = status
        state.summary = summary
        state.error = error
        state.finishedAt = finishedAt
        state.lastActivityAt = finishedAt
        const current = runs.get(id)
        if (current) current.settled = true
        active = Math.max(0, active - 1)
        session.append(input.parentSessionId, 'subagent/completed', {
          id,
          childSessionId: sessionId,
          status,
          summary: summary.slice(0, 2000),
          role,
          mainLane,
          ...(normalizedScope.length ? { writeScope: normalizedScope } : {}),
          finishedAt,
          ...(error ? { error } : {}),
        })
        return result
      })()

      const snapshot = (): SubagentSnapshot => ({
        id,
        sessionId,
        status: state.status,
        settled: run.settled,
        role,
        objective,
        mainLane,
        ...(normalizedScope.length ? { writeScope: normalizedScope } : {}),
        startedAt,
        lastActivityAt: state.lastActivityAt,
        ...(state.lastEventSeq === undefined ? {} : { lastEventSeq: state.lastEventSeq }),
        ...(state.lastTool ? { lastTool: state.lastTool } : {}),
        ...(state.lastText ? { lastText: state.lastText.slice(-500) } : {}),
        toolCalls: state.toolCalls,
        ...(state.summary ? { summary: state.summary } : {}),
        ...(state.error ? { error: state.error } : {}),
        ...(state.finishedAt === undefined ? {} : { finishedAt: state.finishedAt }),
      })
      run = {
        id,
        sessionId,
        parentSessionId: input.parentSessionId,
        startedAt,
        done,
        settled: false,
        controller,
        role,
        objective,
        mainLane,
        writeScope: normalizedScope,
        state,
        snapshot,
        async wait(timeoutMs = 30_000) {
          const ms = Math.max(1, Math.min(Math.floor(timeoutMs), 300_000))
          let timedOut = false
          let timer: ReturnType<typeof setTimeout> | undefined
          const timeout = new Promise<void>((resolve) => {
            timer = setTimeout(() => { timedOut = true; resolve() }, ms)
          })
          try {
            await Promise.race([run.done.then(() => undefined), timeout])
          } finally {
            if (timer) clearTimeout(timer)
          }
          return { ...snapshot(), ...(timedOut ? { waitTimedOut: true } : {}) }
        },
        cancel() {
          controller.abort('cancelled by parent')
        },
      }
      runs.set(id, run)
      return run
    },
    get(id) {
      return runs.get(id)
    },
    list(parentSessionId) {
      if (!parentSessionId) return [...runs.values()]
      return [...(byParent.get(parentSessionId) ?? [])].flatMap((id) => {
        const run = runs.get(id)
        return run ? [run] : []
      })
    },
    status(id) {
      return runs.get(id)?.snapshot()
    },
    async wait(id, timeoutMs = 30_000) {
      return runs.get(id)?.wait(timeoutMs)
    },
  }

  const offService = provideSubagent(ctx, service)
  const offGuard = ctx.on('tools/pre-execute', (call: ToolCall, def: ToolDef, next: () => Promise<PreDecision>): Promise<PreDecision> | PreDecision => {
    // 父代理不得写入仍在运行的 Worker 已认领范围。否则两边会同时改同一批文件，
    // 子代理报告和父代理改动都可能互相覆盖。
    if (call.sessionId && (def.name === 'write' || def.name === 'edit')) {
      const file = typeof call.args.file_path === 'string'
        ? call.args.file_path
        : typeof call.args.path === 'string' ? call.args.path : ''
      if (file) {
        for (const child of runs.values()) {
          if (child.parentSessionId !== call.sessionId || child.settled || child.role !== 'worker') continue
          const childScope = childScopes.get(child.sessionId)
          if (childScope && withinScope(childScope.writeScope, file, childScope.workspace)) {
            return {
              allow: false,
              reason: `路径 ${file} 已委派给 ${child.id}。父代理应执行 main_lane「${child.mainLane ?? ''}」或等待/验收结果，不要重复写入。`,
            }
          }
        }
      }
    }
    const scope = call.sessionId ? childScopes.get(call.sessionId) : undefined
    if (!scope) return next()
    if (scope.role !== 'worker') {
      if (def.mutates === true || def.name === 'bash') {
        return { allow: false, reason: `${scope.role} 子智能体只读，不能调用 ${def.name}` }
      }
      return next()
    }
    if (def.name === 'write' || def.name === 'edit') {
      const file = typeof call.args.file_path === 'string' ? call.args.file_path : typeof call.args.path === 'string' ? call.args.path : ''
      if (!file || !withinScope(scope.writeScope, file, scope.workspace)) {
        return { allow: false, reason: `Worker 只能写 write_scope：${scope.writeScope.join(', ')}` }
      }
    }
    return next()
  }, { priority: 120 })
  const webOffs: Disposer[] = []
  let boundWeb: WebService | undefined
  const bindWeb = (web: WebService): void => {
    if (boundWeb === web) return
    boundWeb = web
    webOffs.push(web.op('subagent.status', (payload) => {
      const parentSessionId = String(payload.sessionId ?? '')
      if (!parentSessionId) throw new HttpError('bad-request', '缺 sessionId')
      return {
        runs: service.list(parentSessionId).map((run) => {
          const snapshot = run.snapshot()
          return {
            ...snapshot,
            role: snapshot.role ?? 'explorer',
            running: !snapshot.settled,
          }
        }),
      }
    }))
  }
  const existingWeb = ctx.get<WebService>('web')
  if (existingWeb) bindWeb(existingWeb)
  const offWebRegistered = ctx.on('capability/registered', (capability: string, value: unknown) => {
    if (capability === 'web') bindWeb(value as WebService)
  })
  const offWebUnregistered = ctx.on('capability/unregistered', (capability: string) => {
    if (capability !== 'web') return
    for (const off of webOffs.splice(0).reverse()) off()
    boundWeb = undefined
  })

  return () => {
    offWebUnregistered()
    offWebRegistered()
    for (const off of webOffs.splice(0).reverse()) off()
    offGuard()
    offService()
  }
}
