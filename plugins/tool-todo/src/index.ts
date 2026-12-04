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
}

const STATUSES = new Set<TodoStatus>(['pending', 'in_progress', 'completed'])

function parseTodos(value: unknown): TodoItem[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((item): TodoItem[] => {
    if (!item || typeof item !== 'object') return []
    const row = item as { content?: unknown; status?: unknown }
    const content = typeof row.content === 'string' ? row.content.trim() : ''
    const status = row.status as TodoStatus
    return content && STATUSES.has(status) ? [{ content, status }] : []
  })
}

export function foldTodos(events: readonly SessionEvent[]): TodoItem[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'todo/write') continue
    return parseTodos((event.data as { todos?: unknown }).todos)
  }
  return []
}

function latestTodoEvent(events: readonly SessionEvent[]): { event: SessionEvent; todos: TodoItem[] } | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'todo/write') continue
    return { event, todos: parseTodos((event.data as { todos?: unknown }).todos) }
  }
  return undefined
}

export function apply(ctx: Ctx): Disposer {
  const session = ctx.get<SessionService>('session')
  const tools = ctx.get<ToolService>('tools')
  if (!session || !tools) throw new Error('tool-todo 需要 session / tools')
  const offs: Disposer[] = []

  offs.push(tools.register({
    name: 'todo_write',
    group: 'todo',
    description: [
      'Record or replace a short execution checklist for multi-step work.',
      'Use it only after implementation has started. Each entry is a concrete action with pending, in_progress, or completed status.',
      'Do not store a plan, objective, scope, acceptance matrix, or evidence log here. Plan mode owns the reviewed plan.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: 'A concrete execution step.' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] },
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
      const events = session.read(sessionId)
      const raw = Array.isArray(args.todos) ? args.todos : []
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
        const row = item as { content?: unknown; status?: unknown }
        const content = String(row.content ?? '').trim()
        const status = String(row.status ?? '') as TodoStatus
        if (!content) return { ok: false, text: '', error: 'content 不能为空' }
        if (seen.has(content)) return { ok: false, text: '', error: `重复任务: ${content}` }
        if (!STATUSES.has(status)) return { ok: false, text: '', error: `非法状态: ${status}` }
        seen.add(content)
        todos.push({ content, status })
      }

      const previous = latestTodoEvent(events)
      if (previous && JSON.stringify(todos) === JSON.stringify(previous.todos)) {
        return {
          ok: true,
          text: 'Todo 未变化，跳过重复写入。',
          value: { todos, unchanged: true },
        }
      }

      session.append(sessionId, 'todo/write', { todos })
      const pending = todos.filter((item) => item.status === 'pending').length
      const running = todos.filter((item) => item.status === 'in_progress').length
      const completed = todos.filter((item) => item.status === 'completed').length
      const checklist = todos
        .map((item) => `- [${item.status === 'completed' ? 'x' : item.status === 'in_progress' ? '>' : ' '}] ${item.content}`)
        .join('\n')
      return {
        ok: true,
        text: `Todo 已更新：${pending} 待处理，${running} 进行中，${completed} 已完成。\n当前清单：\n${checklist}`,
        value: { todos, counts: { pending, inProgress: running, completed } },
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
