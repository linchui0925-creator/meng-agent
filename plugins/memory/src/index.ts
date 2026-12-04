/**
 * @meng/plugin-memory —— 会话记忆、检索和 Anthropic 风格上下文压缩。
 *
 * 外部是一个插件；内部拆成四个职责：
 *   · compaction.ts       只在上下文超阈值后压较早轮次
 *   · store.ts            独立 SQLite FTS5 检索库
 *   · prune.ts / tokens.ts 无模型、可测试的预处理
 *   · skills/...          模型在何时搜索、如何核对原文
 *
 * 原始会话仍在 session SQLite；本插件的检索库是可丢弃、可重建的派生索引。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Ctx, Disposer } from '@meng/core'
import { provideMemory, provideRunToolFilter, type MemoryCompactInput, type MemoryPrepareInput } from '@meng/loop'
import { defineInvariant } from '@meng/core'
import type { SessionEvent, SessionService } from '@meng/session'
import { hasAvailableTool, type PromptService } from '@meng/prompt'
import type { ToolDef, ToolResult, ToolService } from '@meng/tools'
import { renderRuntimeState } from '@meng/run-state'
import { prepareContext, statusOf, type CompactionConfig } from './compaction.ts'
import { createMemoryStore, type MemoryDoc, type MemoryStore } from './store.ts'

export const name = 'meng-plugin-memory'
export const inject = ['llm', 'session', 'tools', 'prompt']

export interface Config extends CompactionConfig {
  dir?: string
  /** 检索库位置；缺省为 <dataDir>/retrieval.db */
  retrievalFile?: string
  /** 当前任务状态快照上限；缺省 8KB */
  taskStateMaxChars?: number
}

const DEFAULT_SKILL = `# Memory Retrieval

Use memory_search only when the user explicitly asks about earlier sessions, prior decisions, or chat history.

- memory_search defaults to the current session. Cross-session memory is not ambient context.
- Use scope="all" only when the user explicitly asks to search across earlier sessions and the current session does not contain the answer.
- Use narrow queries. After two searches, use memory_read on the best candidates.
- Verify important facts with memory_read. Current files, command output, and the latest user request take precedence over old memory.
- Cite only facts relevant to the current task. State when the memory is not found.`

const MEMORY_RETRIEVAL_TOOLS = new Set(['memory_search', 'memory_read'])

/** 只把明确检索过去会话的说法当成授权，当前任务读取自己的工作区不算。 */
export function hasExplicitMemoryRequest(text: string): boolean {
  const value = text.trim()
  if (!value) return false
  return [
    /(?:查|搜|找|翻|回忆|检索|读取|核对|看看|看一下).{0,16}(?:历史会话|历史对话|聊天记录|会话记录|检索库|记忆库|旧任务|旧会话|之前|以前|上次|刚才|前面)/i,
    /(?:历史会话|历史对话|聊天记录|会话记录|记忆库|旧任务|旧会话).{0,20}(?:说|聊|做|改|定|决定|记录|内容|问题|任务|方案|代码|文件|结论|结果|错|失败)/i,
    /(?:之前|以前|上次|刚才|前面).{0,12}(?:说过|聊过|做过|改过|定过|决定过)/i,
    /(?:继续|接着|恢复).{0,12}(?:上次|之前|以前|旧任务|旧会话)/i,
    /(?:你|我们).{0,6}(?:记得|说过|聊过|做过)/i,
    /\b(?:memory_search|memory_read)\b/i,
  ].some((pattern) => pattern.test(value))
}

function currentTurnText(session: SessionService, sessionId: string): string {
  const events = session.read(sessionId)
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type !== 'turn/started') continue
    const text = (event.data as { text?: unknown }).text
    return typeof text === 'string' ? text : ''
  }
  return ''
}

export function apply(ctx: Ctx, config: Config = {}): Disposer {
  const session = ctx.get<SessionService>('session')
  const tools = ctx.get<ToolService>('tools')
  const prompt = ctx.get<PromptService>('prompt')
  if (!session || !tools || !prompt) throw new Error('memory 依赖 session / tools / prompt')

  const dir = config.dir ?? process.env['MENG_DATA_DIR'] ?? '.meng'
  const store = createMemoryStore(config.retrievalFile ?? join(dir, 'retrieval.db'))
  const records = ctx.get<{ get(id: string): { id: string; tool: string; text: string; value?: unknown; presentation?: unknown } | undefined }>('records')
  const skill = readSkill()

  const indexEvent = (event: SessionEvent): void => {
    for (const doc of docsOf(event)) store.index(doc)
  }

  // 先把已有会话补进派生索引；之后每来一个事件就增量更新。
  for (const event of session.all()) indexEvent(event)
  // 会话删除不会产生事件；启动和每次检索时按现存会话清掉旧派生文档。
  store.retainSessions(session.sessions().map((item) => item.sessionId))
  ctx.effect(() => ctx.on('session/event', indexEvent))
  ctx.effect(() => () => store.close())

  const searchDef: ToolDef = {
    name: 'memory_search',
    group: 'memory',
    description: 'Search compacted and historical session evidence. Defaults to the current session only. Use scope="all" only when the user explicitly asks to search other sessions. Results are evidence; verify important facts with memory_read.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keyword or short phrase to search for.' },
        scope: {
          type: 'string',
          enum: ['current', 'all'],
          description: 'Defaults to current. Use all only when the user explicitly asks to search across earlier sessions.',
        },
        sessionId: { type: 'string', description: 'Only with scope=all: narrow the cross-session search to one session id.' },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: ['user', 'assistant', 'tool', 'summary', 'job'] },
          description: 'Restrict the document kinds returned.',
        },
        limit: { type: 'number', description: 'Maximum number of results. Defaults to 8; maximum 50.' },
      },
      required: ['query'],
    },
    async handler(args, _ctx, call): Promise<ToolResult> {
      const query = String(args.query ?? '').trim()
      if (!query) {
        return { ok: false, text: '', error: 'Missing query.', status: 'needs-user', target: 'query' }
      }
      const scope = args.scope === 'all' ? 'all' : 'current'
      const currentSessionId = call?.sessionId?.trim()
      if (scope === 'current' && !currentSessionId) {
        return {
          ok: false,
          text: '',
          error: 'Current session is unavailable; refusing an unscoped memory search.',
          status: 'failed',
          target: 'sessionId',
        }
      }
      // 当前会话是默认边界；scope=all 必须由模型显式选择，而工具本身只在用户
      // 明确要求查过去时才会进入可用工具面。
      const requestedSessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
      const searchSessionId = scope === 'current' ? currentSessionId : requestedSessionId || undefined
      // 删除会话没有独立事件；检索前顺手对账，避免刚删的会话仍出现在历史结果里。
      store.retainSessions(session.sessions().map((item) => item.sessionId))
      const hits = store.search({
        query,
        ...(searchSessionId ? { sessionId: searchSessionId } : {}),
        ...(Array.isArray(args.kinds) ? { kinds: args.kinds.filter((x): x is string => typeof x === 'string') } : {}),
        ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
      })
      return {
        ok: true,
        status: 'ok',
        target: query,
        evidenceKey: `memory:search:${query}`,
        text: JSON.stringify({
          query,
          count: hits.length,
          hits: hits.map((hit) => ({
            sessionId: hit.sessionId,
            seq: hit.seq,
            kind: hit.kind,
            title: hit.title,
            snippet: hit.snippet,
            score: hit.score,
            ...(hit.recordId ? { recordId: hit.recordId } : {}),
          })),
        }),
      }
    },
  }

  const readDef: ToolDef = {
    name: 'memory_read',
    group: 'memory',
    description: 'Read the original event for a memory hit. Use it to verify an excerpt before relying on it.',
    parameters: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Session id. Defaults to the current session; use another id only for a cross-session hit the user explicitly requested.' },
        seq: { type: 'number', description: 'Event sequence number. Defaults to the latest event.' },
        recordId: { type: 'string', description: 'Optional full tool-result record id; when present, the full record is returned.' },
        before: { type: 'number', description: 'Number of preceding events to include. Defaults to 0.' },
        after: { type: 'number', description: 'Number of following events to include. Defaults to 0.' },
      },
    },
    async handler(args, _ctx, call): Promise<ToolResult> {
      const requestedSessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : ''
      const sessionId = requestedSessionId || call?.sessionId?.trim()
      if (!sessionId) {
        return { ok: false, text: '', error: 'Missing sessionId.', status: 'needs-user', target: 'sessionId' }
      }
      const events = session.read(sessionId)
      const seq = typeof args.seq === 'number' && Number.isFinite(args.seq) ? Math.floor(args.seq) : events.at(-1)?.seq
      if (seq === undefined) {
        return {
          ok: false, text: '', error: 'This session has no readable events.', status: 'missing',
          target: sessionId, terminalForTarget: true,
        }
      }
      const at = events.findIndex((event) => event.seq === seq)
      if (at < 0) {
        return {
          ok: false, text: '', error: `Event ${seq} does not exist.`, status: 'missing',
          target: `${sessionId}:${seq}`, terminalForTarget: true,
        }
      }
      const before = Math.max(0, Math.min(20, Math.floor(Number(args.before ?? 0))))
      const after = Math.max(0, Math.min(20, Math.floor(Number(args.after ?? 0))))
      const selected = events.slice(Math.max(0, at - before), at + after + 1)
      const recordId = typeof args.recordId === 'string' && args.recordId ? args.recordId : undefined
      const fullRecord = recordId ? records?.get(recordId) : undefined
      const text = JSON.stringify({
        sessionId,
        events: selected,
        ...(fullRecord ? { record: fullRecord } : {}),
      })
      return {
        ok: true,
        status: text.length > 24_000 ? 'partial' : 'ok',
        target: `${sessionId}:${seq}`,
        evidenceKey: `memory:event:${sessionId}:${seq}`,
        text: text.length > 24_000 ? `${text.slice(0, 24_000)}\n... result truncated` : text,
      }
    },
  }

  const offTools = [ctx.effect(() => tools.register(searchDef)), ctx.effect(() => tools.register(readDef))]
  const offToolFilter = ctx.effect(() => provideRunToolFilter(ctx, {
    filter(input) {
      const allowed = hasExplicitMemoryRequest(currentTurnText(session, input.sessionId))
      return allowed ? [...input.tools] : input.tools.filter((tool) => !MEMORY_RETRIEVAL_TOOLS.has(tool.name))
    },
  }))
  const offMemoryGuard = ctx.effect(() => ctx.on('tools/pre-execute', (call, def, next) => {
    if (!MEMORY_RETRIEVAL_TOOLS.has(def.name)) return next()
    const text = call.sessionId ? currentTurnText(session, call.sessionId) : ''
    if (hasExplicitMemoryRequest(text)) return next()
    return {
      allow: false,
      reason: 'The user did not explicitly request prior session memory in this turn. Use the current session and workspace; ask the user before searching history.',
    }
  }, { priority: 118 }))
  const offPrompt = ctx.effect(() => prompt.runtimeSection({
    id: 'memory/retrieval-skill',
    order: 150,
    render: (_ctx, input) => {
      if (!hasAvailableTool(input, ['memory_search', 'memory_read'])) return ''
      const text = input?.sessionId ? currentTurnText(session, input.sessionId) : ''
      return hasExplicitMemoryRequest(text) ? skill : ''
    },
  }))
  const offWorkspaceContext = ctx.effect(() => prompt.runtimeSection({
    id: 'workspace/context',
    order: 130,
    render: (_ctx, input) => {
      const workspace = input?.sessionId ? session.workspaceOf(input.sessionId) : undefined
      return workspace ? workspaceBrief(workspace) : ''
    },
  }))
  // 任务状态只按「这一轮实际发生了什么」渲染；没有工具动作时下面的 renderRuntimeState 自然返回空。
  const configuredTaskStateMaxChars = Math.max(2000, Math.floor(config.taskStateMaxChars ?? 8_000))
  const offTaskState = ctx.effect(() => prompt.runtimeSection({
    id: 'runtime/state',
    order: 145,
    render: (_ctx, input) => input?.sessionId
      ? renderRuntimeState(session.read(input.sessionId), configuredTaskStateMaxChars)
      : '',
  }))
  const offMemory = ctx.effect(() => provideMemory(ctx, {
    prepare(input: MemoryPrepareInput) {
      return prepareContext(ctx, input, config)
    },
    status(input) {
      return statusOf(ctx, input, config)
    },
    async compactNow(input: MemoryCompactInput) {
      const messages = session.project(input.sessionId)
      const activeTools = tools.active()
      const system = await prompt.render({
        sessionId: input.sessionId,
        availableTools: activeTools.map((tool) => tool.name),
      })
      return prepareContext(ctx, {
        sessionId: input.sessionId,
        model: input.model ?? '',
        system,
        tools: activeTools,
        messages,
        historyStart: 0,
        historyEnd: messages.length,
        ...(input.signal ? { signal: input.signal } : {}),
      }, config, { force: true })
    },
  }))

  return () => {
    offPrompt()
    offMemoryGuard()
    offToolFilter()
    offTaskState()
    offWorkspaceContext()
    offMemory()
    for (const off of offTools) off()
  }
}

export const invariant = defineInvariant('@meng/plugin-memory', [
  {
    id: 'capability-present',
    run(ctx) {
      if (!ctx.get('memory')) throw new Error('memory 能力面没有注册')
      const tools = ctx.get<ToolService>('tools')
      if (!tools?.list().some((tool) => tool.name === 'memory_search')) {
        throw new Error('memory_search 工具没有注册')
      }
      if (!tools.list().some((tool) => tool.name === 'memory_read')) {
        throw new Error('memory_read 工具没有注册')
      }
    },
  },
])

/**
 * 给模型一张“这个工作区有什么”的轻薄地图。
 *
 * 工作区规则由 prompt-docs 统一管理；这里只补一层文件布局，
 * 避免模型明明有专用搜索工具，却先靠猜目录、反复扫全仓。
 * 只列入口级目录和 web app 文件，不读取文件内容，也不替代 glob/grep。
 */
function workspaceBrief(workspace: string): string {
  const lines = ['<workspace-context>', `cwd: ${workspace}`]
  const pkg = safeJson(join(workspace, 'package.json'))
  if (pkg && typeof pkg.name === 'string') lines.push(`package: ${pkg.name}`)

  const apps = namesOf(join(workspace, 'apps'), true)
  const packages = namesOf(join(workspace, 'packages'), true)
  const plugins = namesOf(join(workspace, 'plugins'), true)
  if (apps.length) lines.push(`apps/: ${apps.slice(0, 12).join(', ')}`)
  if (packages.length) lines.push(`packages/: ${packages.slice(0, 16).join(', ')}`)
  if (plugins.length) lines.push(`plugins/: ${plugins.slice(0, 16).join(', ')}`)
  lines.push('This is an entry-point map only. Use glob/grep/read for deeper discovery.')
  const body = lines.join('\n')
  const close = '\n</workspace-context>'
  if (body.length + close.length <= 800) return `${body}${close}`
  return `${body.slice(0, 800 - close.length)}${close}`
}

function safeJson(file: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : undefined
  } catch {
    return undefined
  }
}

function namesOf(dir: string, dirsOnly: boolean): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith('.') && (!dirsOnly || entry.isDirectory()))
      .map((entry) => entry.isDirectory() ? `${entry.name}/` : entry.name)
      .sort()
  } catch {
    return []
  }
}

function readSkill(): string {
  try {
    const raw = readFileSync(new URL('../skills/memory-retrieval/SKILL.md', import.meta.url), 'utf8')
    // 目录里的 frontmatter 是技能发现元数据，注入系统提示时只保留正文。
    return raw.replace(/^---\s*\n[\s\S]*?\n---\s*\n?/, '').trim()
  } catch {
    return DEFAULT_SKILL
  }
}

function docsOf(event: SessionEvent): MemoryDoc[] {
  const data = (event.data ?? {}) as Record<string, unknown>
  const base = { sessionId: event.sessionId, seq: event.seq, at: event.at }
  if (event.type === 'turn/started') {
    const text = typeof data.text === 'string' ? data.text.trim() : ''
    if (!text) return []
    return [{ ...base, kind: 'user', title: 'User message', text }]
  }
  if (event.type === 'llm/completed') {
    const text = typeof data.text === 'string' ? data.text.trim() : ''
    if (!text) return []
    return [{ ...base, kind: 'assistant', title: 'Assistant reply', text }]
  }
  if (event.type === 'tool/completed') {
    const text = typeof data.result === 'string'
      ? data.result
      : typeof data.text === 'string'
        ? data.text
        : ''
    if (!text.trim()) return []
    return [{
      ...base,
      kind: 'tool',
      title: typeof data.tool === 'string' ? `Tool · ${data.tool}` : 'Tool result',
      text: text.trim(),
      ...(typeof data.recordId === 'string' && data.recordId ? { recordId: data.recordId } : {}),
    }]
  }
  if (event.type === 'context/compacted') {
    const summary = typeof data.summary === 'string' ? data.summary.trim() : ''
    if (!summary) return []
    return [{ ...base, kind: 'summary', title: 'Context summary', text: summary }]
  }
  if (event.type === 'job/completed') {
    const detail = typeof data.detail === 'string' ? data.detail : ''
    const label = typeof data.label === 'string' ? data.label : ''
    const text = [label, detail].filter(Boolean).join(' — ')
    if (!text) return []
    return [{ ...base, kind: 'job', title: 'Background job', text }]
  }
  return []
}
