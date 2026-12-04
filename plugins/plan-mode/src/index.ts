import type { Ctx, Disposer } from '@meng/core'
import type { PromptService } from '@meng/prompt'
import type { QuestionsService } from '@meng/questions'
import type { SessionEvent, SessionService } from '@meng/session'
import type { PreDecision, ToolCall, ToolDef, ToolService } from '@meng/tools'
import { HttpError, type WebService } from '@meng/web'

export const name = 'meng-plugin-plan-mode'
export const inject = ['session', 'tools', 'questions', 'prompt']

export interface PlanState {
  active: boolean
  plan?: string
  submittedAt?: number
}

export function foldPlan(events: readonly SessionEvent[]): PlanState {
  let state: PlanState = { active: false }
  for (const event of events) {
    if (event.type === 'plan/mode') {
      const data = event.data as { active?: unknown }
      state = { ...state, active: data.active === true }
    }
    if (event.type === 'plan/submitted') {
      const data = event.data as { plan?: unknown }
      const plan = typeof data.plan === 'string' ? data.plan.trim() : ''
      state = { ...state, ...(plan ? { plan } : {}), submittedAt: event.at }
    }
  }
  return state
}

function planOf(session: SessionService, sessionId: string): PlanState {
  return foldPlan(session.read(sessionId))
}

function appendMode(session: SessionService, sessionId: string, active: boolean): void {
  session.append(sessionId, 'plan/mode', { active })
}

const EXPLICIT_PLAN_REQUEST_RE = /先.{0,8}(方案|计划|规划)|先规划|先调研|plan\s*mode|只出方案|(?:^|\s)\/plan(?:\s|$)/i

/** 用户在本轮已经明确要方案时，就是进入计划模式的确认，不再重复弹窗。 */
function explicitPlanRequest(session: SessionService, sessionId: string): boolean {
  const events = session.read(sessionId)
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'turn/started') continue
    const text = (event.data as { text?: unknown }).text
    return typeof text === 'string' && EXPLICIT_PLAN_REQUEST_RE.test(text)
  }
  return false
}

export function apply(ctx: Ctx): Disposer {
  const session = ctx.get<SessionService>('session')
  const tools = ctx.get<ToolService>('tools')
  const questions = ctx.get<QuestionsService>('questions')
  const prompt = ctx.get<PromptService>('prompt')
  if (!session || !tools || !questions || !prompt) throw new Error('plan-mode 需要 session / tools / questions / prompt')

  const offs: Disposer[] = []
  const planAllowedMutations = new Set(['enter_plan_mode', 'exit_plan_mode'])
  offs.push(ctx.on('tools/pre-execute', (call: ToolCall, def: ToolDef, next: () => Promise<PreDecision>) => {
    if (!call.sessionId || !def.mutates || planAllowedMutations.has(call.name)) return next()
    const state = planOf(session, call.sessionId)
    if (!state.active) return next()
    return {
      allow: false as const,
      reason: 'Plan mode permits research and plan submission only. This tool changes state or files. Call exit_plan_mode and obtain user approval first.',
    }
  }, { priority: 95 }))

  offs.push(tools.register({
    name: 'enter_plan_mode',
    group: 'plan',
    description: 'Enter plan mode when the user asks to plan first or uses /plan. Ask for confirmation before entering on your own. Read-only until the plan is approved.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    mutates: true,
    async handler(_args, _ctx, call) {
      const sessionId = call?.sessionId
      if (!sessionId) return { ok: false, text: '', error: 'Session ownership is missing.' }
      if (planOf(session, sessionId).active) {
        return { ok: true, text: 'Plan mode is already active. Continue read-only research and submit the complete plan.' }
      }
      if (!explicitPlanRequest(session, sessionId)) {
        const resolution = await questions.ask({
          kind: 'approval',
          title: '进入计划模式',
          body: '进入后只能调研和制定方案，不能修改文件；提交方案后还需要你批准才能执行。',
          choices: [
            { key: 'approve', label: '进入计划模式', description: '先调研并提交方案，批准前不改文件' },
            { key: 'deny', label: '保持当前模式', description: '不进入计划模式' },
          ],
          toolName: 'enter_plan_mode',
          callId: call?.id,
          sessionId,
          runId: call?.runId,
          signal: call?.signal,
        })
        if (resolution.outcome === 'timeout') return { ok: false, text: '', error: 'Plan mode confirmation timed out; mode unchanged.' }
        if (resolution.outcome === 'aborted') return { ok: false, text: '', error: 'Plan mode confirmation was aborted; mode unchanged.' }
        if (resolution.outcome === 'failed') return { ok: false, text: '', error: `Plan mode confirmation failed: ${resolution.error ?? 'unknown error'}` }
        if (resolution.outcome !== 'approved') return { ok: false, text: '', error: 'The user did not approve entering plan mode.' }
      }
      appendMode(session, sessionId, true)
      return {
        ok: true,
        text: 'Plan mode is active. Complete read-only research, then call exit_plan_mode with the complete plan. Do not write, edit, or run mutating commands before approval.',
      }
    },
  }))

  offs.push(tools.register({
    name: 'exit_plan_mode',
    group: 'plan',
    description: 'Present the complete plan for approval. Use only in plan mode. The plan must cover the goal, files, reuse, steps, verification, and assumptions.',
    parameters: {
      type: 'object',
      properties: {
        plan: { type: 'string', description: 'Complete Markdown plan beginning with a level-one heading.' },
      },
      required: ['plan'],
      additionalProperties: false,
    },
    mutates: true,
    timeoutMs: 300_000,
    async handler(args, _ctx, call) {
      const sessionId = call?.sessionId
      if (!sessionId) return { ok: false, text: '', error: '缺少会话归属' }
      if (!planOf(session, sessionId).active) return { ok: false, text: '', error: 'Plan mode is not active.' }
      const plan = String(args.plan ?? '').trim()
      if (!plan) return { ok: false, text: '', error: 'Plan content cannot be empty.' }
      const resolution = await questions.ask({
        kind: 'approval',
        title: '批准计划',
        body: plan,
        choices: [
          { key: 'approve', label: '批准并执行', description: '退出 Plan 模式，按这份计划继续' },
          { key: 'reject', label: '暂不批准', description: '继续讨论或修改计划' },
        ],
        toolName: 'exit_plan_mode',
        callId: call?.id,
        sessionId,
        runId: call?.runId,
        signal: call?.signal,
      })
      if (resolution.outcome === 'approved' || resolution.answer === 'approve') {
        appendMode(session, sessionId, false)
        session.append(sessionId, 'plan/submitted', { plan })
        return { ok: true, text: 'Plan approved. Execute it step by step and verify each step.' }
      }
      if (resolution.outcome === 'timeout') return { ok: false, text: '', error: 'Plan approval timed out; plan mode remains active.' }
      if (resolution.outcome === 'aborted') return { ok: false, text: '', error: 'Plan approval was aborted; plan mode remains active.' }
      const note = resolution.note ? `\nUser note: ${resolution.note}` : ''
      return { ok: false, text: '', error: `The user has not approved the plan. Stay in plan mode and revise it.${note}` }
    },
  }))

  offs.push(prompt.runtimeSection({
    id: 'plan/mode',
    order: 118,
    render: (_ctx, input) => {
      if (!input?.sessionId || !planOf(session, input.sessionId).active) return ''
      return [
        'Plan mode is active. The user does not want execution yet.',
        'Do not edit files, change config, run mutating commands, or commit.',
        'Explore first with read, grep, and glob. Reuse existing functions and patterns.',
        'Resolve discoverable facts by inspection. Ask the user only about user-owned choices or material ambiguity that inspection cannot answer.',
        'Start with a short plan outline, then refine it as you learn. Do not explore exhaustively before asking the user.',
        'A complete plan covers the context, goal and success criteria, files to change, existing code to reuse, implementation steps, verification, and assumptions.',
        'Do not create or update Todo while planning. Todo is the execution checklist after this plan is approved.',
        'When ready, call exit_plan_mode with the complete plan. Do not request approval in a normal reply.',
      ].join('\n')
    },
  }))

  const webOffs: Disposer[] = []
  let boundWeb: WebService | undefined
  const bindWeb = (web: WebService): void => {
    if (boundWeb === web) return
    boundWeb = web
    webOffs.push(web.op('plan.status', (payload) => {
      const sessionId = String(payload.sessionId ?? '')
      if (!sessionId) return { active: false }
      return planOf(session, sessionId)
    }))
    webOffs.push(web.op('plan.set', (payload) => {
      const sessionId = String(payload.sessionId ?? '')
      if (!sessionId) throw new HttpError('bad-request', '缺 sessionId')
      appendMode(session, sessionId, payload.active === true)
      return planOf(session, sessionId)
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
    for (const off of offs.reverse()) off()
  }
}
