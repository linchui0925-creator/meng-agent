import type { Ctx, Disposer } from '@meng/core'
import type { SessionEvent, SessionService } from '@meng/session'
import type { ToolService } from '@meng/tools'
import { HttpError, type WebService } from '@meng/web'

export const name = 'meng-plugin-tool-todo'
export const inject = ['session', 'tools']

export type TodoStatus = 'pending' | 'in_progress' | 'completed'

export interface TodoItem {
  content: string
  status: TodoStatus
  /** 可选：这一步完成后如何验收。 */
  acceptance?: string
  /** 可选：完成证据、命令结果或用户可见结果。 */
  evidence?: string
}

export interface TaskPlan {
  /** 本轮要交付的最终结果，不是过程描述。 */
  objective: string
  /** 允许修改或检索的范围。 */
  scope: string[]
  /** 整体完成标准。 */
  acceptance: string[]
}

export interface TodoConfig {}

const STATUSES = new Set<TodoStatus>(['pending', 'in_progress', 'completed'])

export function foldTodos(events: readonly SessionEvent[]): TodoItem[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'todo/write') continue
    const data = event.data as { todos?: unknown }
    if (!Array.isArray(data.todos)) return []
    return data.todos.flatMap((item): TodoItem[] => {
      if (!item || typeof item !== 'object') return []
      const row = item as { content?: unknown; status?: unknown; acceptance?: unknown; evidence?: unknown }
      const content = typeof row.content === 'string' ? row.content.trim() : ''
      const status = row.status as TodoStatus
      const acceptance = typeof row.acceptance === 'string' ? row.acceptance.trim() : ''
      const evidence = typeof row.evidence === 'string' ? row.evidence.trim() : ''
      return content && STATUSES.has(status)
        ? [{ content, status, ...(acceptance ? { acceptance } : {}), ...(evidence ? { evidence } : {}) }]
        : []
    })
  }
  return []
}

function latestTurnSeq(events: readonly SessionEvent[]): number {
  for (let i = events.length - 1; i >= 0; i--) if (events[i]?.type === 'turn/started') return events[i]!.seq
  return -1
}

function latestTodoEvent(events: readonly SessionEvent[]): {
  event: SessionEvent
  todos: TodoItem[]
  plan?: TaskPlan
} | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (!event || event.type !== 'todo/write') continue
    const data = event.data as { todos?: unknown; plan?: unknown }
    const todos = Array.isArray(data.todos) ? data.todos.flatMap((item): TodoItem[] => {
      if (!item || typeof item !== 'object') return []
      const row = item as { content?: unknown; status?: unknown; acceptance?: unknown; evidence?: unknown }
      const content = typeof row.content === 'string' ? row.content.trim() : ''
      const status = row.status as TodoStatus
      if (!content || !STATUSES.has(status)) return []
      const acceptance = typeof row.acceptance === 'string' ? row.acceptance.trim() : ''
      const evidence = typeof row.evidence === 'string' ? row.evidence.trim() : ''
      return [{ content, status, ...(acceptance ? { acceptance } : {}), ...(evidence ? { evidence } : {}) }]
    }) : []
    const parsed = parsePlan(data.plan)
    return { event, todos, ...(parsed && !(parsed instanceof Error) ? { plan: parsed } : {}) }
  }
  return undefined
}

function isDelegationTodo(item: TodoItem): boolean {
  return /子代理|subagent|委派|并行派发|并行处理|delegat|parallel/i.test(`${item.content} ${item.acceptance ?? ''}`)
}

function matchesStudioPhase(item: TodoItem, tool: string): boolean {
  const text = `${item.content} ${item.acceptance ?? ''}`
  const install = /安装.*profile|安装插件|studio_install|studio_finish/i.test(text)
  const verify = /隔离验证|verification|verify/i.test(text)
  const pack = /打包|pack/i.test(text)
  const build = /构建|build/i.test(text)
  const validate = /规范校验|校验|validate/i.test(text)
  if (tool === 'studio_finish') return install || verify || pack || build || validate
  if (install) return tool === 'studio_install' || tool === 'studio_install_package'
  if (verify) return tool === 'studio_verify'
  if (pack) return tool === 'studio_pack'
  if (build) return tool === 'studio_build'
  if (validate) return tool === 'studio_validate'
  return false
}

function isStudioProgressTool(tool: string): boolean {
  return tool === 'studio_finish'
    || tool === 'studio_validate'
    || tool === 'studio_build'
    || tool === 'studio_pack'
    || tool === 'studio_verify'
    || tool === 'studio_install'
    || tool === 'studio_install_package'
}

function isVerificationCommand(command: string): boolean {
  return /(?:^|[\s;&|])(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:test|build|lint|typecheck)\b|\b(?:pytest|vitest|jest|tsc|eslint|go\s+test|cargo\s+test)\b/i.test(command)
}

function matchesVerification(item: TodoItem, command: string): boolean {
  if (/README|文档|前端|frontend|联调|integration/i.test(item.content)) return false
  const text = `${item.content} ${item.acceptance ?? ''}`
  if (/\btest\b|测试|test\//i.test(command)) return /\btest\b|测试|test\//i.test(text)
  if (/\bbuild\b|构建|vite/i.test(command)) return /\bbuild\b|构建|vite/i.test(text)
  if (/typecheck|tsc|类型检查/i.test(command)) return /typecheck|tsc|类型检查/i.test(text)
  if (/lint|eslint/i.test(command)) return /lint|eslint/i.test(text)
  return false
}

function verificationSucceeded(command: string, output: string): boolean {
  const lower = output.toLowerCase()
  const exitMatch = /(?:exit(?:[_ ]code)?|退出码)\s*[=:]\s*(\d+)/i.exec(output)
  if (exitMatch && Number(exitMatch[1]) !== 0) return false
  if (/\bnot ok\b|\bfailed\b|\bfailure\b|\berror\b|missing expected exception/i.test(lower) && !/\b0 failed\b|\b0 failures\b/.test(lower)) return false
  if (/[|;&]/.test(command) && !/(?:exit(?:[_ ]code)?|退出码)\s*[=:]\s*0/i.test(output)) return false
  return true
}

function parsePlan(value: unknown): TaskPlan | undefined | Error {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object') return new Error('plan 必须是对象')
  const row = value as Record<string, unknown>
  const objective = typeof row.objective === 'string' ? row.objective.trim() : ''
  const scope = normalizeStringList(row.scope)
  const acceptance = normalizeStringList(row.acceptance)
  if (!objective) return new Error('plan.objective 不能为空')
  if (scope.length === 0) return new Error('plan.scope 至少需要一个目录或文件范围')
  if (acceptance.length === 0) return new Error('plan.acceptance 至少需要一条整体验收标准')
  return { objective, scope, acceptance }
}

function latestEvidenceByContent(events: readonly SessionEvent[]): Map<string, string> {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'todo/write') continue
    const todos = (event.data as { todos?: unknown }).todos
    const evidence = new Map<string, string>()
    if (Array.isArray(todos)) {
      for (const item of todos) {
        if (!item || typeof item !== 'object') continue
        const row = item as { content?: unknown; evidence?: unknown }
        if (typeof row.content === 'string' && typeof row.evidence === 'string' && row.evidence.trim()) {
          evidence.set(row.content, row.evidence.trim())
        }
      }
    }
    return evidence
  }
  return new Map()
}

function latestPlan(events: readonly SessionEvent[]): TaskPlan | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'todo/write') continue
    const parsed = parsePlan((event.data as { plan?: unknown }).plan)
    return parsed instanceof Error ? undefined : parsed
  }
  return undefined
}

function normalizeStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((item): string[] => typeof item === 'string' && item.trim() ? [item.trim()] : [])
    : []
}

export function apply(ctx: Ctx, _config: TodoConfig = {}): Disposer {
  const session = ctx.get<SessionService>('session')
  const tools = ctx.get<ToolService>('tools')
  if (!session || !tools) throw new Error('tool-todo 需要 session / tools')
  const offs: Disposer[] = []

  // 子代理全部结束后，委派这一步已经由运行时事实完成。让模型再手工猜一次
  // evidence 只会制造空轮；这里记录 child id/status，父代理继续做集成验收。
  offs.push(ctx.on('session/event', (event: SessionEvent) => {
    if (event.type !== 'subagent/completed') return
    // 插件装载顺序不保证 subagent 先于 Todo 注册，必须按事件现取。
    const subagent = ctx.get<{
      list(parentSessionId?: string): Array<{ id: string; snapshot(): { settled: boolean; status: string } }>
    }>('subagent')
    if (!subagent) return
    const children = subagent.list(event.sessionId)
    if (children.length === 0 || children.some((run) => !run.snapshot().settled || run.snapshot().status !== 'completed')) return
    const events = session.read(event.sessionId)
    const latest = latestTodoEvent(events)
    if (!latest || latest.event.seq <= latestTurnSeq(events)) return
    const evidence = `子代理全部完成：${children.map((run) => `${run.id}(${run.snapshot().status})`).join(', ')}`
    let changed = false
    const todos = latest.todos.map((item) => {
      if (item.status === 'completed' || !isDelegationTodo(item)) return item
      changed = true
      return { ...item, status: 'completed' as const, evidence }
    })
    if (!changed) return
    session.append(event.sessionId, 'todo/write', {
      todos,
      ...(latest.plan ? { plan: latest.plan } : {}),
    })
  }))

  offs.push(ctx.on('session/event', (event: SessionEvent) => {
    if (event.type !== 'tool/completed') return
    const data = event.data as { tool?: unknown; ok?: unknown; result?: unknown }
    if (data.ok !== true || typeof data.tool !== 'string' || !isStudioProgressTool(data.tool)) return
    const events = session.read(event.sessionId)
    const latest = latestTodoEvent(events)
    if (!latest || latest.event.seq <= latestTurnSeq(events)) return
    const result = typeof data.result === 'string' ? data.result : ''
    const evidence = `${data.tool} -> ${result.slice(0, 240) || 'ok'}`
    let changed = false
    const todos = latest.todos.map((item) => {
      if (item.status === 'completed' || !matchesStudioPhase(item, data.tool as string)) return item
      changed = true
      return { ...item, status: 'completed' as const, evidence }
    })
    if (!changed) return
    session.append(event.sessionId, 'todo/write', {
      todos,
      ...(latest.plan ? { plan: latest.plan } : {}),
    })
  }))

  offs.push(ctx.on('session/event', (event: SessionEvent) => {
    if (event.type !== 'tool/completed') return
    const data = event.data as { tool?: unknown; ok?: unknown; callId?: unknown; result?: unknown }
    if (data.ok !== true || data.tool !== 'bash' || typeof data.callId !== 'string') return
    const events = session.read(event.sessionId)
    const commandEvent = [...events].reverse().find((entry) => {
      if (entry.type !== 'tool/called') return false
      return (entry.data as { callId?: unknown }).callId === data.callId
    })
    const args = commandEvent?.data && typeof commandEvent.data === 'object'
      ? (commandEvent.data as { args?: unknown }).args
      : undefined
    const command = args && typeof args === 'object' && typeof (args as { command?: unknown }).command === 'string'
      ? (args as { command: string }).command
      : ''
    if (!isVerificationCommand(command)) return
    const latest = latestTodoEvent(events)
    if (!latest || latest.event.seq <= latestTurnSeq(events)) return
    const result = typeof data.result === 'string' ? data.result : ''
    if (!verificationSucceeded(command, result)) return
    const evidence = `bash \`${command}\` -> ${result.slice(0, 240) || 'exit 0'}`
    let changed = false
    const todos = latest.todos.map((item) => {
      if (item.status === 'completed') return item
      if (!matchesVerification(item, command)) return item
      changed = true
      return { ...item, status: 'completed' as const, evidence }
    })
    if (!changed) return
    session.append(event.sessionId, 'todo/write', {
      todos,
      ...(latest.plan ? { plan: latest.plan } : {}),
    })
  }))

  offs.push(tools.register({
    name: 'todo_write',
    group: 'todo',
    description: [
      'Create or replace the task list for the current session when a visible checklist helps organize multi-step work.',
      'This tool is optional. Simple edits, quick checks, and conversational tasks can proceed without it.',
      'Each item requires content and status. acceptance and evidence are optional notes.',
      'plan.objective, plan.scope, and plan.acceptance are optional and useful for larger work.',
      'Send the complete list. Multiple in-progress items are allowed when the work is genuinely parallel.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        plan: {
          type: 'object',
          description: '多步骤任务的执行合同；普通单步收尾更新可省略。',
          properties: {
            objective: { type: 'string', description: 'The verifiable result to deliver.' },
            scope: {
              type: 'array',
              description: 'Paths or files this task may inspect or change.',
              items: { type: 'string' },
            },
            acceptance: {
              type: 'array',
              description: 'End-to-end completion checks, including tests or user-visible evidence.',
              items: { type: 'string' },
            },
          },
          required: ['objective', 'scope', 'acceptance'],
          additionalProperties: false,
        },
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: 'A concrete step that can be completed and verified independently.' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
              acceptance: { type: 'string', description: 'Evidence that proves this step is complete.' },
              evidence: { type: 'string', description: 'Command, result, record id, or user-visible evidence for a completed step.' },
            },
            required: ['content', 'status'],
            additionalProperties: false,
          },
        },
      },
      required: ['todos'],
      additionalProperties: false,
    },
    mutates: true,
    handler(args, _ctx, call) {
      const sessionId = call?.sessionId
      if (!sessionId) return { ok: false, text: '', error: 'todo_write 需要会话归属' }
      const requestedPlan = parsePlan(args.plan)
      if (requestedPlan instanceof Error) return { ok: false, text: '', error: requestedPlan.message }
      const events = session.read(sessionId)
      const plan = requestedPlan ?? latestPlan(events)
      const previousEvidence = latestEvidenceByContent(events)
      const raw = Array.isArray(args.todos) ? args.todos : []
      // 空数组是模型的常见收尾/试探调用。把它当真正的 no-op，不能清空当前计划。
      if (raw.length === 0) {
        return {
          ok: true,
          text: 'Todo 为空，未修改当前清单。',
          value: { todos: latestTodoEvent(events)?.todos ?? [], unchanged: true },
        }
      }
      const todos: TodoItem[] = []
      const seen = new Set<string>()
      for (const item of raw) {
        if (!item || typeof item !== 'object') return { ok: false, text: '', error: 'todo 必须是对象' }
        const row = item as { content?: unknown; status?: unknown; acceptance?: unknown; evidence?: unknown }
        const content = String(row.content ?? '').trim()
        const status = String(row.status ?? '') as TodoStatus
        const acceptance = String(row.acceptance ?? '').trim()
        const evidence = String(row.evidence ?? '').trim() || previousEvidence.get(content) || ''
        if (!content) return { ok: false, text: '', error: 'content 不能为空' }
        if (seen.has(content)) return { ok: false, text: '', error: `重复任务: ${content}` }
        if (!STATUSES.has(status)) return { ok: false, text: '', error: `非法状态: ${status}` }
        seen.add(content)
        todos.push({ content, status, ...(acceptance ? { acceptance } : {}), ...(evidence ? { evidence } : {}) })
      }
      const running = todos.filter((item) => item.status === 'in_progress').length
      const previous = latestTodoEvent(events)
      if (previous && JSON.stringify({ todos, ...(plan ? { plan } : {}) }) === JSON.stringify({ todos: previous.todos, ...(previous.plan ? { plan: previous.plan } : {}) })) {
        return {
          ok: true,
          text: 'Todo 未变化，跳过重复写入。',
          value: { ...(plan ? { plan } : {}), todos, unchanged: true },
        }
      }
      session.append(sessionId, 'todo/write', { todos, ...(plan ? { plan } : {}) })
      const pending = todos.filter((item) => item.status === 'pending').length
      const completed = todos.filter((item) => item.status === 'completed').length
      const planText = plan
        ? `\n计划目标：${plan.objective}\n允许范围：${plan.scope.join(', ')}\n整体验收：${plan.acceptance.join('；')}`
        : ''
      return {
        ok: true,
        text: `Todo 已更新：${pending} 待处理，${running} 进行中，${completed} 已完成。${planText}\n当前清单：\n${todos.map((item) => `- [${item.status === 'completed' ? 'x' : item.status === 'in_progress' ? '>' : ' '}] ${item.content}${item.acceptance ? `（验收：${item.acceptance}）` : ''}${item.evidence ? `（证据：${item.evidence}）` : ''}`).join('\n')}`,
        value: { ...(plan ? { plan } : {}), todos, counts: { pending, inProgress: running, completed } },
      }
    },
  }))

  const webOffs: Disposer[] = []
  let boundWeb: WebService | undefined
  const bindWeb = (web: WebService): void => {
    if (boundWeb === web) return
    boundWeb = web
    webOffs.push(web.op('todo.status', (payload) => {
      const sessionId = String(payload.sessionId ?? '')
      if (!sessionId) throw new HttpError('bad-request', '缺 sessionId')
      return { todos: foldTodos(session.read(sessionId)) }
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
