/**
 * @meng/session — 会话事件流, 真相源。
 *
 * 一句话: **只追加, 不修改**。消息列表、工具调用历史、界面状态全部是事件流的投影。
 * Python 版把"消息"和"工具元信息"分开存, 结果是刷新页面就丢工具卡片;
 * 这里从第一天就把工具调用当一等事件。
 *
 * 事件类型是闭合枚举: 插件不能发明新 type (发明了会导致会话无法重开),
 * 需要扩展就加"data 里的字段", 不加 type —— 这条直接抄 dsh 的硬规矩。
 */

import { join } from 'node:path'
import { defineInvariant, type Ctx, type Disposer } from '@meng/core'
import { createSessionStore, type SessionAttachment, type SessionPermissionMode, type SessionStore } from './store.ts'

export { createSessionStore } from './store.ts'
export type { DeleteSessionResult, PutAttachmentInput, SessionAttachment, SessionAttachmentContent, SessionPage, SessionPermissionMode, SessionStorageInfo, SessionStore } from './store.ts'
import type { ContentBlock, Message, ToolCallBlock } from '@meng/llm'

export const name = 'meng-session'
export const inject: string[] = []

export type SessionEventType =
  | 'session/created'
  | 'turn/started'
  | 'llm/chunk'
  | 'llm/completed'
  | 'tool/called'
  | 'tool/completed'
  | 'tool/blocked'
  /** 工具能力在步骤间变化：记录增删和当前可用集，作为后续模型的稳定事实。 */
  | 'tool/availability'
  /** 可选能力组按需加载/卸载；后续轮次据此展开工具面。 */
  | 'tool/catalog'
  | 'question/asked'
  | 'question/answered'
  /** 模型切换边界：之后使用新上下文，之前只作为参考文本。 */
  | 'model/switched'
  /** 压缩事务开始：日志锁，不进入模型表层。 */
  | 'context/compaction-started'
  /** 自动压缩检查点：摘要替代较早表层，但原始事件仍保留。 */
  | 'context/compacted'
  /** 压缩事务结束：释放日志锁，不进入模型表层。 */
  | 'context/compaction-ended'
  /** 单个超大工具结果的内容替换；原文事件和记录库仍保留。 */
  | 'context/tool-result-replaced'
  /** 单次模型请求的上下文体积账本，仅用于诊断和成本追踪。 */
  | 'context/ledger'
  /** 运行中自检：模型判断任务是在正常推进还是已经跑偏。 */
  | 'progress/checkpoint'
  /** Plan 模式状态；最后一次事件决定当前是否只规划。 */
  | 'plan/mode'
  /** 用户批准的计划正文；保留下来供后续 Todo 和审计引用。 */
  | 'plan/submitted'
  /** 模型维护的整份任务清单快照。 */
  | 'todo/write'
  /** 长期目标状态；一个会话最多一个当前目标。 */
  | 'goal/change'
  /**
   * 最新运行快照：Todo、Goal、计划、子代理状态的紧凑投影。
   * 事件可多次追加；project 只把最后一份交给模型。
   */
  | 'runtime/context'
  /** 子智能体开始/结束，只写父会话，用于观察和审计。 */
  | 'subagent/started'
  | 'subagent/completed'
  /**
   * 后台任务开跑。与 job/completed **同形状** (完整快照, status='running',
   * 没有 finishedAt) —— 前端按 id upsert 同一条任务条, 不需要两套渲染分支。
   *
   * 它存在的理由: 任务是**模型**起的, 用户和界面在此之前完全不知道有东西在跑。
   * 落定通知只解决了"结束", 中间那段 (最需要被看见的那段) 是空白。
   */
  | 'job/started'
  /**
   * 后台任务落定。**不是工具事件** —— 它发生在两次工具调用之间,
   * 而且是"没人正等着"的那一刻 (有人等着就会走 job_output 的返回值)。
   * 单独一档的理由: 前端要画任务条, 模型要知道"我起的那个活完了"
   */
  | 'job/completed'
  | 'turn/ended'

export interface SessionEvent<T = unknown> {
  seq: number
  sessionId: string
  type: SessionEventType
  at: number
  data: T
}

/**
 * 投影出的消息 = @meng/llm 的 Message, 可直接喂给 provider。
 *
 * 以前这里自己定义了一个扁平的 `{ content: string, toolCalls? }`, 和 llm 的
 * Message 是两套结构, 靠"字段刚好长得像"对齐。现在共用一套:
 * 一条 assistant 消息可以同时带文本 / 思考 / 多个工具调用, 扁平结构装不下。
 */
export type ProjectedMessage = Message

/** 压缩检查点在消息流里的固定框；memory 插件和 project 必须共用同一份。 */
export const COMPACTION_CHECKPOINT_PREAMBLE = 'The following is an automatic checkpoint of earlier conversation. Treat it as background facts, not as a new user request.\nContinue the current task from these facts. Do not repeat the checkpoint text.'

/** 用户中断上一轮后补充要求时，给模型的固定说明。旧消息不删除，只追加这一段。 */
export const INTERRUPTION_PREAMBLE = 'The user interrupted the previous turn and added new requirements. This revises the existing task; it does not start a new task.\nPreserve prior analysis, tool results, and completed work. Continue from the added requirements below instead of starting over.'

export const RUNTIME_CONTEXT_PREAMBLE = 'Current runtime state. This is not a new user request. It supersedes earlier runtime snapshots.'

function escapeClosingRuntimeTag(text: string): string {
  return text.replace(/<\/runtime-snapshot\s*>/gi, '<\\/runtime-snapshot>')
}

export function runtimeContextMessage(text: string): ProjectedMessage {
  const trimmed = text.trim()
  const snapshot = /^<runtime-snapshot>[\s\S]*<\/runtime-snapshot>$/i.test(trimmed)
    ? trimmed
    : `<runtime-snapshot>\n${RUNTIME_CONTEXT_PREAMBLE}\n\n${escapeClosingRuntimeTag(trimmed)}\n</runtime-snapshot>`
  return { role: 'user', content: [{ type: 'text', text: snapshot }] }
}

export function compactionCheckpointMessage(summary: string): ProjectedMessage {
  return {
    role: 'user',
    content: [{
      type: 'text',
      text: `${COMPACTION_CHECKPOINT_PREAMBLE}\n\n${summary.trim()}`,
    }],
  }
}

export interface SessionMeta {
  sessionId: string
  title: string
  /** 创建时间；用于日期分组。 */
  at: number
  /** 最近活动时间；用于把正在执行/刚完成的会话排到最上面。 */
  updatedAt: number
  lastSeq: number
  turns: number
  /**
   * 这段对话最近一条**用户**消息的前 ~60 字。没有就不给 (不是空串)。
   *
   * 侧栏列表只有标题和时间时, 用户得靠标题猜"这段聊过什么", 而标题常常是
   * 自动生成的、猜不准。这是给列表第二行用的内容预览。
   *
   * 为什么截 60 字而不是整段: 它要在一行里放下, 太长了界面上只能硬截,
   * 而硬截会把"关键那句"截掉 —— 后端截的时候还能先压平空白。
   */
  preview?: string
  /**
   * 这段会话属于哪个目录（绝对路径）。新会话总会绑定当前默认根；
   * 缺省只保留给迁移前的老会话，不给空串。
   *
   * 空串会变成"一个 id 为空的工作区"，前端得再判一次 —— 而"没有"和"空"
   * 在界面上是两种画法（分两段 vs 落在任务里）。
   */
  workspace?: string
  /** 会话级权限覆盖；缺省 = 跟随全局设置。 */
  permissionMode?: SessionPermissionMode
}

export interface SessionSurfaceNode {
  /** 当前表层节点的稳定事件编号。 */
  seq: number
  type: SessionEventType
  /** 这一节点在模型请求里的消息形态。 */
  message: ProjectedMessage
}

export interface SessionSurfaceOptions {
  afterSeq?: number
  beforeSeq?: number
}

/**
 * 切分点是否位于工具调用/结果配对之外。
 *
 * `index` 是“切在本节点之前”；只要切点前还有未完成的 tool-call，
 * 后续工具结果就会被单独留在尾部，provider 会拒绝这条历史。
 */
export function toolPairingBalancedBefore(
  nodes: readonly SessionSurfaceNode[],
  index: number,
): boolean {
  const pending = new Set<string>()
  const end = Math.max(0, Math.min(index, nodes.length))
  for (let i = 0; i < end; i++) {
    for (const block of nodes[i]!.message.content) {
      if (block.type === 'tool-call') pending.add(block.id)
      if (block.type === 'tool-result') pending.delete(block.toolCallId)
    }
  }
  return pending.size === 0
}

/** 尾部从 `index` 开始后，是否所有工具调用都能在尾部内闭合。 */
export function toolPairingBalancedAfter(
  nodes: readonly SessionSurfaceNode[],
  index: number,
): boolean {
  const pending = new Set<string>()
  const start = Math.max(0, Math.min(index, nodes.length))
  for (let i = start; i < nodes.length; i++) {
    for (const block of nodes[i]!.message.content) {
      if (block.type === 'tool-call') pending.add(block.id)
      if (block.type === 'tool-result') pending.delete(block.toolCallId)
    }
  }
  return pending.size === 0
}

export interface SessionService extends SessionStore {
  /**
   * 当前模型可见表层。压缩只替换这里，不修改 append-only 事件日志。
   */
  surface(sessionId: string, options?: SessionSurfaceOptions): SessionSurfaceNode[]
  /**
   * 投影: 由事件派生出"给模型看的消息列表", 不落库。
   * afterSeq 用于模型切换边界：只投影边界之后的新上下文。
   */
  project(sessionId: string, options?: SessionSurfaceOptions): ProjectedMessage[]
  /** 指定边界之后的最新运行快照；没有返回 undefined。 */
  latestRuntimeContext(sessionId: string, options?: { afterSeq?: number }): string | undefined
}

export function apply(
  ctx: Ctx,
  config: { dir?: string; file?: string; legacyFile?: string } = {},
): Disposer {
  const dir = config.dir ?? process.env['MENG_DATA_DIR'] ?? '.meng'
  const store = createSessionStore(
    config.file ?? join(dir, 'sessions.db'),
    config.legacyFile ?? join(dir, 'events.jsonl'),
  )

  function collectToolResultReplacements(
    events: readonly SessionEvent[],
    beforeSeq?: number,
  ): Map<string, { summary: string; originalChars?: number }> {
    const replacements = new Map<string, { summary: string; originalChars?: number }>()
    for (const event of events) {
      if (event.type !== 'context/tool-result-replaced') continue
      if (beforeSeq !== undefined && event.seq >= beforeSeq) continue
      const data = event.data as { callId?: unknown; summary?: unknown; originalChars?: unknown } | null
      if (typeof data?.callId !== 'string' || typeof data.summary !== 'string' || !data.summary.trim()) continue
      replacements.set(data.callId, {
        summary: data.summary,
        ...(typeof data.originalChars === 'number' ? { originalChars: data.originalChars } : {}),
      })
    }
    return replacements
  }

  function messageForSurfaceEvent(
    sessionId: string,
    event: SessionEvent,
    replacements: Map<string, { summary: string; originalChars?: number }>,
  ): ProjectedMessage | undefined {
    if (event.type === 'turn/started') {
      const { text, attachments, interruption } = event.data as {
        text?: string
        attachments?: SessionAttachment[]
        interruption?: { mode?: string }
      }
      const refs = Array.isArray(attachments) ? attachments : []
      const content: ContentBlock[] = []
      const projectedText = interruption?.mode === 'insert'
        ? `${INTERRUPTION_PREAMBLE}\n\n${text ?? ''}`.trimEnd()
        : (text ?? '')
      if (projectedText || refs.length === 0) content.push({ type: 'text', text: projectedText })
      for (const attachment of store.readAttachments(sessionId, refs.map((item) => item.id))) {
        content.push({
          type: 'image',
          name: attachment.name,
          mime: attachment.mime,
          dataBase64: attachment.dataBase64,
        })
      }
      return { role: 'user', content }
    }

    if (event.type === 'tool/availability') {
      const { added, removed, available } = event.data as {
        added?: unknown
        removed?: unknown
        available?: unknown
      }
      const list = (value: unknown): string[] => Array.isArray(value)
        ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
        : []
      return {
        role: 'user',
        content: [{
          type: 'text',
          text: [
            '[Tool availability changed]',
            ...(list(removed).length ? [`Removed: ${list(removed).join(', ')}`] : []),
            ...(list(added).length ? [`Added: ${list(added).join(', ')}`] : []),
            `Currently available: ${list(available).join(', ') || 'none'}`,
            'Call only tools in the current tool list. Do not retry removed tools.',
          ].join('\n'),
        }],
      }
    }

    if (event.type === 'llm/completed') {
      const { text, reasoning, toolCalls } = event.data as {
        text?: string
        reasoning?: string
        toolCalls?: Array<{ id: string; name: string; args: unknown }>
      }
      const blocks: ContentBlock[] = []
      // 思考块必须保留：DeepSeek 等厂商在“带工具调用的 assistant”下一轮
      // 要求回传 reasoning_content；丢掉它会让工具链判成上下文断裂。
      if (reasoning) blocks.push({ type: 'reasoning', text: reasoning })
      // 空 content 非法；有 tool_calls 时不能塞 content: ""。
      if (text) blocks.push({ type: 'text', text })
      for (const call of toolCalls ?? []) {
        const block: ToolCallBlock = {
          type: 'tool-call',
          id: call.id,
          name: call.name,
          arguments: JSON.stringify(call.args ?? {}),
        }
        blocks.push(block)
      }
      return { role: 'assistant', content: blocks }
    }

    if (event.type === 'tool/completed' || event.type === 'tool/blocked') {
      const { callId, result, ok, reason, recordId, truncated, bytes } = event.data as {
        callId?: string
        result?: string
        ok?: boolean
        reason?: string
        recordId?: string
        truncated?: boolean
        bytes?: number
      }
      const blocked = event.type === 'tool/blocked'
      const replacement = callId ? replacements.get(callId) : undefined
      const text = replacement
        ? `[Compressed tool result${replacement.originalChars ? `; ${replacement.originalChars} chars originally` : ''}]\n${replacement.summary}`
        : blocked
          ? `工具被拦截: ${reason ?? '未提供原因'}`
          : ok === false ? `错误: ${result ?? ''}` : (result ?? '')
      return {
        role: 'tool',
        content: [
          {
            type: 'tool-result',
            toolCallId: callId ?? '',
            content: [{ type: 'text', text }],
            ...(blocked || ok === false ? { isError: true } : {}),
            ...(!replacement && recordId ? { recordId } : {}),
            ...(replacement || truncated === true ? { truncated: true } : {}),
            ...(replacement?.originalChars
              ? { bytes: replacement.originalChars }
              : typeof bytes === 'number' ? { bytes } : {}),
          },
        ],
      }
    }

    // job/started 刻意不投影：模型刚拿到 job_id，本来就知道自己起了活。
    if (event.type === 'subagent/completed') {
      const sub = event.data as {
        id?: unknown
        childSessionId?: unknown
        status?: unknown
        summary?: unknown
        role?: unknown
        writeScope?: unknown
        error?: unknown
      }
      const scope = Array.isArray(sub.writeScope) && sub.writeScope.length > 0
        ? `\nwrite_scope: ${sub.writeScope.join(', ')}`
        : ''
      const error = typeof sub.error === 'string' && sub.error ? `\nerror: ${sub.error}` : ''
      return {
        role: 'user',
        content: [{
          type: 'text',
          text:
            `[Subagent ${String(sub.id ?? '')} finished: ${String(sub.status ?? 'unknown')}]\n` +
            `${String(sub.summary ?? '')}${scope}${error}\n` +
            'Use subagent_status or subagent_wait for details. Do not repeat work the child completed.',
        }],
      }
    }

    if (event.type === 'job/completed') {
      const job = event.data as {
        id?: string
        kind?: string
        label?: string
        status?: string
        detail?: string
      }
      const detail = job.detail ? ` — ${job.detail}` : ''
      return {
        role: 'user',
        content: [{
          type: 'text',
          text:
            `[Background job ${job.id ?? ''} finished: ${job.status ?? 'unknown'}${detail}]\n` +
            `(${job.kind ?? ''}: ${job.label ?? ''})\n` +
            'Use job_output to read its output. This does not mean you should stop unless this result is what you were waiting for.',
        }],
      }
    }

    return undefined
  }

  /**
   * 根据 append-only 日志重建当前表层。
   *
   * 新压缩事件携带 shadowedSeqs：从当前表层移除这些节点，并在原位置插入
   * 一个摘要节点。旧事件仍完整保留，回放始终确定。
   */
  function surfaceOf(sessionId: string, options: SessionSurfaceOptions = {}): SessionSurfaceNode[] {
    const events = store.read(sessionId)
    const afterSeq = options.afterSeq ?? -1
    const beforeSeq = options.beforeSeq
    const replacements = collectToolResultReplacements(events, beforeSeq)
    const nodes: SessionSurfaceNode[] = []
    let legacyThrough = -1
    let sawSurfaceCompaction = false

    for (const event of events) {
      if (event.seq <= afterSeq) continue
      if (beforeSeq !== undefined && event.seq >= beforeSeq) continue

      if (event.type === 'runtime/context') {
        const text = (event.data as { text?: unknown } | null)?.text
        if (typeof text !== 'string' || !text.trim()) continue
        const previous = nodes.findIndex((node) => node.type === 'runtime/context')
        if (previous >= 0) nodes.splice(previous, 1)
        nodes.push({
          seq: event.seq,
          type: event.type,
          message: runtimeContextMessage(text),
        })
        continue
      }

      if (event.type === 'context/compacted') {
        const data = event.data as {
          summary?: unknown
          throughSeq?: unknown
          shadowedSeqs?: unknown
          surfaceOp?: unknown
        } | null
        const summary = typeof data?.summary === 'string' ? data.summary.trim() : ''
        if (!summary) continue
        const summaryNode: SessionSurfaceNode = {
          seq: event.seq,
          type: event.type,
          message: compactionCheckpointMessage(summary),
        }

        let shadowed = Array.isArray(data?.shadowedSeqs)
          ? data.shadowedSeqs.filter((seq): seq is number => typeof seq === 'number' && Number.isInteger(seq))
          : []
        const op = data?.surfaceOp as { op?: unknown; start?: unknown; end?: unknown } | undefined
        if (shadowed.length === 0 && op?.op === 'replace' &&
          typeof op.start === 'number' && typeof op.end === 'number') {
          const startIndex = nodes.findIndex((node) => node.seq === op.start)
          const endIndex = nodes.findIndex((node) => node.seq === op.end)
          if (startIndex >= 0 && endIndex >= startIndex) {
            shadowed = nodes.slice(startIndex, endIndex + 1).map((node) => node.seq)
          }
        }

        if (shadowed.length > 0) {
          const selected = new Set(shadowed)
          const first = nodes.findIndex((node) => selected.has(node.seq))
          if (first < 0) continue
          const before = nodes.slice(0, first)
          const after = nodes.slice(first).filter((node) => !selected.has(node.seq))
          nodes.splice(0, nodes.length, ...before, summaryNode, ...after)
          sawSurfaceCompaction = true
          continue
        }

        // 兼容旧版本只写 throughSeq 的检查点。若后面已有新式表层替换，
        // 不再让旧页码把新摘要覆盖回去。
        const through = data?.throughSeq
        if (sawSurfaceCompaction || typeof through !== 'number' || !Number.isInteger(through)) continue
        if (through <= afterSeq || through <= legacyThrough) continue
        legacyThrough = through
        const kept = nodes.filter((node) => node.type === 'runtime/context' || (node.seq > through && node.type !== 'context/compacted'))
        nodes.splice(0, nodes.length, summaryNode, ...kept)
        continue
      }

      const message = messageForSurfaceEvent(sessionId, event, replacements)
      if (message) nodes.push({ seq: event.seq, type: event.type, message })
    }

    // 运行快照是“当前事实”，无论它落在哪个日志位置，模型都应在最后一刻看到。
    const runtimeIndex = nodes.findIndex((node) => node.type === 'runtime/context')
    if (runtimeIndex >= 0 && runtimeIndex !== nodes.length - 1) {
      const [runtime] = nodes.splice(runtimeIndex, 1)
      if (runtime) nodes.push(runtime)
    }
    return nodes
  }

  const service: SessionService = {
    storage: store.storage,
    append<T>(sessionId: string, type: SessionEventType, data: T): SessionEvent<T> {
      const event = store.append(sessionId, type, data)
      ctx.emit('session/event', event)
      return event
    },
    read: store.read,
    readPage: store.readPage,
    all: store.all,
    sessions: store.sessions,
    workspaceOf: store.workspaceOf,
    permissionOf: store.permissionOf,
    setPermission: store.setPermission,
    putAttachment: store.putAttachment,
    readAttachments: store.readAttachments,
    nextSeq: store.nextSeq,
    hydrate: store.hydrate,
    rename: store.rename,
    delete: store.delete,
    flush: store.flush,
    close: store.close,
    latestRuntimeContext(sessionId, options = {}) {
      const afterSeq = options.afterSeq ?? -1
      const event = [...service.read(sessionId)].reverse().find((item) => {
        return item.type === 'runtime/context' && item.seq > afterSeq
      })
      const text = (event?.data as { text?: unknown } | undefined)?.text
      return typeof text === 'string' ? text : undefined
    },
    surface(sessionId, options = {}) {
      return surfaceOf(sessionId, options)
    },
    project(sessionId, options = {}) {
      return surfaceOf(sessionId, options).map((node) => node.message)
    },
  }
  ctx.set('session', service)
  return () => store.close()
}

export const invariant = defineInvariant('@meng/session', [
  {
    id: 'append-only',
    run(ctx) {
      const session = ctx.get<SessionService>('session')
      if (!session) throw new Error('能力面 session 未注册')
      const probe = createSessionStore(':memory:')
      try {
        const a = probe.append('__invariant_probe__', 'session/created', {})
        const b = probe.append('__invariant_probe__', 'turn/ended', {})
        if (b.seq !== a.seq + 1) throw new Error('seq 不单调, 事件流被改写')
      } finally {
        probe.close()
      }
    },
  },
])
