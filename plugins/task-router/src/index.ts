import type { Ctx, Disposer } from '@meng/core'
import type { PromptService } from '@meng/prompt'
import type { SessionEvent, SessionService } from '@meng/session'
import {
  classifyTask,
  isContinuationTask,
  isTaskRoute,
  provideTaskRouter,
  type TaskRoute,
  type TaskRouterService,
} from '@meng/task-router'

export const name = 'meng-plugin-task-router'
export const inject = ['session', 'prompt']

export function apply(ctx: Ctx): Disposer {
  const session = ctx.get<SessionService>('session')
  const prompt = ctx.get<PromptService>('prompt')
  if (!session || !prompt) throw new Error('task-router 需要 session / prompt')
  const offs: Disposer[] = []

  const classify = (input: { sessionId: string; text: string; attachmentCount?: number }): TaskRoute => {
    const events = session.read(input.sessionId)
    const state = sessionSignals(events)
    return classifyTask({
      text: input.text,
      ...(input.attachmentCount === undefined ? {} : { attachmentCount: input.attachmentCount }),
      ...(state.planActive ? { planActive: true } : {}),
      ...(state.goalActive ? { goalActive: true } : {}),
    })
  }

  const service: TaskRouterService = {
    classify,
    current(sessionId) {
      const events = session.read(sessionId)
      const turn = latestTurn(events)
      if (!turn) return undefined
      const stored = (turn.data as { taskRoute?: unknown }).taskRoute
      if (isTaskRoute(stored)) return stored
      const data = turn.data as { text?: unknown; attachments?: unknown }
      return classify({
        sessionId,
        text: typeof data.text === 'string' ? data.text : '',
        ...(Array.isArray(data.attachments) ? { attachmentCount: data.attachments.length } : {}),
      })
    },
  }

  offs.push(provideTaskRouter(ctx, service))

  offs.push(prompt.section({
    id: 'task/route',
    order: 105,
    render: (_ctx, input) => {
      if (!input?.sessionId) return ''
      const route = service.current(input.sessionId)
      if (!route) return ''
      const turn = latestTurn(session.read(input.sessionId))
      const turnText = String((turn?.data as { text?: unknown } | undefined)?.text ?? '')
      return renderRouteState(route, { continuation: isContinuationTask(turnText) })
    },
  }))

  return () => {
    for (const off of offs.reverse()) off()
  }
}

function latestTurn(events: readonly SessionEvent[]): SessionEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'turn/started') return events[i]
  }
  return undefined
}

function sessionSignals(events: readonly SessionEvent[]): { planActive: boolean; goalActive: boolean } {
  let planActive = false
  let goalActive = false
  for (const event of events) {
    if (event.type === 'plan/mode') {
      planActive = (event.data as { active?: unknown }).active === true
    }
    if (event.type === 'goal/change') {
      const goal = (event.data as { goal?: unknown }).goal
      if (!goal || typeof goal !== 'object') {
        goalActive = false
      } else {
        const phase = (goal as { phase?: unknown }).phase
        goalActive = phase === 'active' || phase === 'paused' || phase === 'blocked'
      }
    }
  }
  return { planActive, goalActive }
}

export function renderRouteState(
  route: TaskRoute,
  state: { continuation?: boolean } = {},
): string {
  return renderRoute(route, state.continuation === true)
}

export function renderRoute(route: TaskRoute, continuation = false): string {
  const lines = [
    '<task-context>',
    `delivery_hint: ${route.mode}`,
    `confidence: ${route.confidence}`,
    `workspace_context: ${route.workspaceContext ? 'on' : 'off'}`,
    ...(continuation ? ['continuation: yes'] : []),
    '</task-context>',
  ]
  return lines.join('\n')
}
