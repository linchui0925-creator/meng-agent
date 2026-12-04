/**
 * dsh 风格的分层上下文压缩。
 *
 * 原始事件只追加；压缩只替换模型当前可见的表层：
 * 先做无模型工具结果剪枝，仍超限才用当前模型生成结构化摘要，
 * 再用一个摘要节点替换较早的完整表层区间。
 */
import { randomUUID } from 'node:crypto'
import type { Ctx } from '@meng/core'
import type { LLMService, Message, ModelInfo, StreamChunk } from '@meng/llm'
import type { MemoryPrepareInput, MemoryPrepareResult, MemoryStatus } from '@meng/loop'
import type { PromptService } from '@meng/prompt'
import type { ToolService } from '@meng/tools'
import {
  COMPACTION_CHECKPOINT_PREAMBLE,
  RUNTIME_CONTEXT_PREAMBLE,
  compactionCheckpointMessage,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
  type SessionService,
  type SessionSurfaceNode,
} from '@meng/session'
import { estimateTokens } from './tokens.ts'
import { DEFAULT_PRUNE, pruneToolResults } from './prune.ts'

export interface CompactionConfig {
  thresholdRatio?: number
  retainRatio?: number
  summaryMaxTokens?: number
  toolResultThresholdChars?: number
  toolResultHeadChars?: number
  toolResultTailChars?: number
  compactionRetries?: number
}

export const DEFAULT_COMPACTION: Required<CompactionConfig> = {
  thresholdRatio: 0.8,
  retainRatio: 0.16,
  summaryMaxTokens: 8192,
  toolResultThresholdChars: DEFAULT_PRUNE.thresholdChars,
  toolResultHeadChars: DEFAULT_PRUNE.headChars,
  toolResultTailChars: DEFAULT_PRUNE.tailChars,
  compactionRetries: 1,
}

/**
 * Synthetic messages also use the `user` role so providers accept them between
 * real turns. They must not become compaction boundaries.
 */
const SYNTHETIC_USER_PREFIXES = [
  COMPACTION_CHECKPOINT_PREAMBLE,
  RUNTIME_CONTEXT_PREAMBLE,
  '<runtime-snapshot>',
  '[Tool availability changed]',
  '[Subagent ',
  '[Background job ',
  '[Runtime supervisor]',
  '[Runtime reminder]',
  '[Repeated tool call]',
  '[Repeated read skipped:',
  '[Repeated read joined',
  '[Tool block reminder]',
] as const

function isUserTurnMessage(message: Message): boolean {
  if (message.role !== 'user') return false
  const text = message.content
    .filter((block): block is Extract<Message['content'][number], { type: 'text' }> => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trimStart()
  return !SYNTHETIC_USER_PREFIXES.some((prefix) => text.startsWith(prefix))
}

export const COMPACTION_INSTRUCTION = [
  'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.',
  '',
  'Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.',
  '',
  '## Primary Request and Intent',
  '- [the user original and evolving goals; quote verbatim where exact wording matters]',
  '',
  '## Key Technical Concepts',
  '- [technologies, frameworks, patterns, and conventions in play]',
  '',
  '## Files and Code',
  '- [exact path: why it matters, key changes or snippets]',
  '',
  '## Errors and Fixes',
  '- [error: how it was resolved, plus related user feedback]',
  '',
  '## Pending Jobs',
  '- [explicitly requested work not yet completed]',
  '',
  '## Current Work',
  '- [precisely what was in progress at this checkpoint]',
  '',
  '## Next Step',
  '- [the single next action, directly in line with the most recent request, or "(none)"]',
  '',
  '## Critical Context',
  '- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]',
  '',
  'Rules:',
  '- Write concise English engineering prose. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments.',
  '- Capture user feedback and explicit instructions faithfully, especially corrections.',
  '- Do NOT mention this summarization request or that the context was compacted.',
  '- Output only the checkpoint text: do not call any tool or take any other action.',
  '- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.',
].join('\n')

export interface CompactableSurfaceRange {
  keepFromIdx: number
  startSeq: number
  endSeq: number
  shadowedSeqs: number[]
  prefix: Message[]
  tail: Message[]
}

/**
 * 从最老的完整表层单元开始选压缩范围，保留最近一段原文。
 * `retainTokens = 0` 用于手动压缩：只保留最后一个安全单元。
 */
export function selectCompactableSurfaceRange(
  nodes: readonly SessionSurfaceNode[],
  retainTokens: number,
  messages?: readonly Message[],
): CompactableSurfaceRange | null {
  if (nodes.length === 0) return null
  const aligned = messages && messages.length === nodes.length
    ? messages
    : nodes.map((node) => node.message)
  if (nodes.length !== aligned.length) return null

  let accumulated = 0
  let keepFromIdx = nodes.length
  for (let index = nodes.length - 1; index >= 0; index--) {
    accumulated += Math.max(1, estimateTokens([aligned[index]!]))
    keepFromIdx = index
    if (accumulated >= retainTokens) break
  }
  if (keepFromIdx === 0) return null

  while (keepFromIdx > 0 && !toolPairingBalancedBefore(nodes, keepFromIdx)) {
    keepFromIdx--
  }
  if (keepFromIdx === 0) return null
  if (!toolPairingBalancedAfter(nodes, keepFromIdx)) return null

  return {
    keepFromIdx,
    startSeq: nodes[0]!.seq,
    endSeq: nodes[keepFromIdx - 1]!.seq,
    shadowedSeqs: nodes.slice(0, keepFromIdx).map((node) => node.seq),
    prefix: aligned.slice(0, keepFromIdx),
    tail: aligned.slice(keepFromIdx),
  }
}

function displayPrunedMessages(
  messages: readonly Message[],
  replacements: readonly { callId?: string; originalChars: number; summary: string }[],
): Message[] {
  const byCall = new Map(replacements.flatMap((item) => item.callId ? [[item.callId, item] as const] : []))
  if (byCall.size === 0) return [...messages]
  return messages.map((message) => ({
    ...message,
    content: message.content.map((block) => {
      if (block.type !== 'tool-result' || !block.toolCallId) return block
      const replacement = byCall.get(block.toolCallId)
      if (!replacement) return block
      const nonText = block.content.filter((item) => item.type !== 'text')
      return {
        ...block,
        content: [{
          type: 'text' as const,
          text: `[Compressed tool result; ${replacement.originalChars} chars originally]\n${replacement.summary}`,
        }, ...nonText],
        truncated: true,
        bytes: replacement.originalChars,
      }
    }),
  }))
}

const activeCompactions = new Map<string, string>()

function recoverStaleCompactionLocks(session: SessionService, sessionId: string): void {
  const open = new Set<string>()
  for (const event of session.read(sessionId)) {
    if (event.type === 'context/compaction-started') {
      const id = (event.data as { compactionId?: unknown } | null)?.compactionId
      if (typeof id === 'string' && id) open.add(id)
    }
    if (event.type === 'context/compaction-ended') {
      const id = (event.data as { compactionId?: unknown } | null)?.compactionId
      if (typeof id === 'string') open.delete(id)
    }
  }
  for (const compactionId of open) {
    session.append(sessionId, 'context/compaction-ended', {
      compactionId,
      ok: false,
      recovered: true,
      error: 'stale compaction lock recovered after restart',
    })
  }
}

export async function prepareContext(
  ctx: Ctx,
  input: MemoryPrepareInput,
  config: CompactionConfig = {},
  options: { force?: boolean } = {},
): Promise<MemoryPrepareResult> {
  const policy = { ...DEFAULT_COMPACTION, ...config }
  const llm = ctx.get<LLMService>('llm')
  const session = ctx.get<SessionService>('session')
  if (!llm || !session) return { messages: input.messages, compacted: false }

  const beforeTokens = estimateTokens(input.messages, input.system, input.tools)
  const target = modelInfoOf(llm, input.model)
  if (!target?.contextWindow || target.contextWindow <= 0) {
    return { messages: input.messages, compacted: false, estimatedInputTokens: beforeTokens, reason: '模型没有报告上下文窗口' }
  }
  const thresholdTokens = Math.floor(target.contextWindow * policy.thresholdRatio)
  if (!options.force && beforeTokens < thresholdTokens) {
    return { messages: input.messages, compacted: false, estimatedInputTokens: beforeTokens }
  }

  const compactionId = activeCompactions.get(input.sessionId)
  if (compactionId) {
    return {
      messages: input.messages,
      compacted: false,
      estimatedInputTokens: beforeTokens,
      reason: `压缩任务 ${compactionId} 正在执行`,
    }
  }

  const ownerId = randomUUID()
  activeCompactions.set(input.sessionId, ownerId)
  try {
    recoverStaleCompactionLocks(session, input.sessionId)

    let currentMessages = input.messages
    let pruned = 0
    if (!options.force) {
      const prunedResult = pruneToolResults(currentMessages, {
        thresholdChars: policy.toolResultThresholdChars,
        headChars: policy.toolResultHeadChars,
        tailChars: policy.toolResultTailChars,
      })
      if (prunedResult.pruned > 0) {
        for (const replacement of prunedResult.replacements) {
          session.append(input.sessionId, 'context/tool-result-replaced', {
            ...(replacement.callId ? { callId: replacement.callId } : {}),
            summary: replacement.summary,
            originalChars: replacement.originalChars,
            summaryChars: replacement.summary.length,
            mode: 'head-tail',
            trigger: 'pressure',
            provider: target.provider,
            model: target.model,
            ...(input.runId ? { runId: input.runId } : {}),
          })
        }
        currentMessages = displayPrunedMessages(prunedResult.messages, prunedResult.replacements)
        pruned = prunedResult.pruned
      }
      const prunedTokens = estimateTokens(currentMessages, input.system, input.tools)
      if (prunedTokens < thresholdTokens) {
        return {
          messages: currentMessages,
          compacted: pruned > 0,
          estimatedInputTokens: prunedTokens,
          beforeTokens,
          afterTokens: prunedTokens,
          reason: pruned > 0 ? '工具结果剪枝后已低于阈值' : undefined,
        }
      }
    }

    const historyStart = Math.max(0, Math.min(input.historyStart ?? 0, currentMessages.length))
    const historyEnd = Math.max(historyStart, Math.min(input.historyEnd ?? currentMessages.length, currentMessages.length))
    const retainTokens = options.force ? 0 : Math.floor(target.contextWindow * policy.retainRatio)
    const attempts = options.force ? 1 : 1 + Math.max(0, policy.compactionRetries)
    let latestSummarySeq: number | undefined
    let compacted = pruned > 0
    let afterTokens = estimateTokens(currentMessages, input.system, input.tools)
    let reason: string | undefined

    for (let attempt = 0; attempt < attempts; attempt++) {
      const nodes = session.surface(input.sessionId, {
        ...(input.afterSeq === undefined ? {} : { afterSeq: input.afterSeq }),
      })
      const history = currentMessages.slice(historyStart, historyEnd)
      const selection = selectCompactableSurfaceRange(nodes, retainTokens, history)
      if (!selection) {
        reason = compacted ? '没有更多可压缩的较早表层' : '没有可压缩的较早表层'
        break
      }

      const attemptBefore = estimateTokens(currentMessages, input.system, input.tools)
      session.append(input.sessionId, 'context/compaction-started', {
        compactionId: ownerId,
        trigger: options.force ? 'manual' : 'pressure',
        provider: target.provider,
        model: target.model,
        beforeTokens: attemptBefore,
        ...(input.runId ? { runId: input.runId } : {}),
      })

      try {
        const summary = (await summarize(llm, input, target, selection.prefix, policy.summaryMaxTokens)).trim()
        if (!summary) throw new Error('摘要为空')
        const candidateHistory = [compactionCheckpointMessage(summary), ...selection.tail]
        const candidate = [
          ...currentMessages.slice(0, historyStart),
          ...candidateHistory,
          ...currentMessages.slice(historyEnd),
        ]
        const candidateTokens = estimateTokens(candidate, input.system, input.tools)
        if (candidateTokens >= attemptBefore) {
          throw new Error(`摘要没有缩小上下文 (${attemptBefore} → ${candidateTokens})`)
        }

        const summaryEvent = session.append(input.sessionId, 'context/compacted', {
          compactionId: ownerId,
          summary,
          surfaceOp: { op: 'replace', start: selection.startSeq, end: selection.endSeq },
          shadowedSeqs: selection.shadowedSeqs,
          startSeq: selection.startSeq,
          endSeq: selection.endSeq,
          retainedSeqs: nodes.slice(selection.keepFromIdx).map((node) => node.seq),
          trigger: options.force ? 'manual' : 'pressure',
          provider: target.provider,
          model: target.model,
          beforeTokens: attemptBefore,
          afterTokens: candidateTokens,
          retainedMessages: selection.tail.length,
          ...(input.runId ? { runId: input.runId } : {}),
        })
        session.append(input.sessionId, 'context/compaction-ended', {
          compactionId: ownerId,
          ok: true,
          summarySeq: summaryEvent.seq,
        })
        currentMessages = candidate
        afterTokens = candidateTokens
        latestSummarySeq = summaryEvent.seq
        compacted = true
        reason = undefined
        if (options.force || afterTokens < thresholdTokens) break
        reason = `压缩后仍超过阈值 (${afterTokens} >= ${thresholdTokens})`
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        try {
          session.append(input.sessionId, 'context/compaction-ended', {
            compactionId: ownerId,
            ok: false,
            error: message,
          })
        } catch (closeErr) {
          console.warn(`[meng] compaction end 写入失败，保留未闭合锁: ${(closeErr as Error).message}`)
        }
        reason = `压缩失败，原历史保持不变: ${message}`
        break
      }
    }

    return {
      messages: currentMessages,
      compacted,
      estimatedInputTokens: afterTokens,
      ...(beforeTokens !== afterTokens ? { beforeTokens } : {}),
      ...(compacted ? { afterTokens } : {}),
      ...(latestSummarySeq === undefined ? {} : { summarySeq: latestSummarySeq }),
      ...(reason ? { reason } : {}),
    }
  } finally {
    activeCompactions.delete(input.sessionId)
  }
}

/** 给输入框下方状态条使用的只读快照；不触发压缩。 */
export async function statusOf(
  ctx: Ctx,
  input: { sessionId: string; model?: string },
  config: CompactionConfig = {},
): Promise<MemoryStatus> {
  const policy = { ...DEFAULT_COMPACTION, ...config }
  const llm = ctx.get<LLMService>('llm')
  const session = ctx.get<SessionService>('session')
  const prompt = ctx.get<PromptService>('prompt')
  const tools = ctx.get<ToolService>('tools')
  if (!llm || !session) {
    return {
      sessionId: input.sessionId,
      usedTokens: 0,
      usedSource: 'estimate',
      thresholdRatio: policy.thresholdRatio,
      retainRatio: policy.retainRatio,
      compacted: false,
      compactionCount: 0,
      canCompact: false,
      reason: '记忆服务未装载',
    }
  }
  const history = session.project(input.sessionId)
  const activeTools = tools?.active() ?? []
  const system = prompt
    ? await prompt.render({ sessionId: input.sessionId, availableTools: activeTools.map((tool) => tool.name) })
    : ''
  const usedTokens = estimateTokens(history, system, activeTools)
  const target = modelInfoOf(llm, input.model ?? '')
  const events = session.read(input.sessionId)
  const compactions = events.filter((event) => event.type === 'context/compacted')
  const last = compactions.at(-1)
  const nodes = session.surface(input.sessionId)
  const retainTokens = target?.contextWindow
    ? Math.floor(target.contextWindow * policy.retainRatio)
    : 0
  const canCompact = Boolean(target?.contextWindow && selectCompactableSurfaceRange(nodes, retainTokens, history))
  return {
    sessionId: input.sessionId,
    ...(input.model ? { model: input.model } : {}),
    ...(target?.contextWindow ? { contextWindow: target.contextWindow } : {}),
    usedTokens,
    usedSource: 'estimate',
    thresholdRatio: policy.thresholdRatio,
    retainRatio: policy.retainRatio,
    ...(target?.contextWindow ? { thresholdTokens: Math.floor(target.contextWindow * policy.thresholdRatio) } : {}),
    compacted: compactions.length > 0,
    compactionCount: compactions.length,
    ...(last ? { lastCompactedAt: last.at, lastSummarySeq: last.seq } : {}),
    canCompact,
    ...(canCompact ? {} : { reason: target?.contextWindow ? '没有可压缩的较早轮次' : '模型没有报告上下文窗口' }),
  }
}

function modelInfoOf(llm: LLMService, model: string): (ModelInfo & { provider: string; model: string }) | undefined {
  try {
    const target = llm.resolve(model || undefined)
    const info = llm.listProviders().find((provider) => provider.id === target.id)?.models.find((item) => item.id === target.model)
    return info ? { ...info, provider: target.id, model: target.model } : undefined
  } catch {
    return undefined
  }
}

/** 兼容旧测试/调用方的用户轮次保留算法；生产选择使用表层节点。 */
export function retainStart(messages: readonly Message[], retainTokens: number): number {
  const userIndexes = messages.flatMap((message, index) => (isUserTurnMessage(message) ? [index] : []))
  if (userIndexes.length === 0) return 0
  let start = messages.length
  for (let index = userIndexes.length - 1; index >= 0; index--) {
    const candidate = userIndexes[index]!
    const tokens = estimateTokens(messages.slice(candidate))
    if (tokens > retainTokens && start < messages.length) break
    start = candidate
  }
  return start
}

async function summarize(
  llm: LLMService,
  input: MemoryPrepareInput,
  target: ModelInfo & { provider: string; model: string },
  prefix: readonly Message[],
  maxTokens: number,
): Promise<string> {
  const systemText = input.system.trim() ||
    'You compress conversation history into a durable technical checkpoint. Follow the requested structure exactly.'
  const system: Message = {
    role: 'system',
    content: [{ type: 'text', text: systemText }],
  }
  const instruction: Message = {
    role: 'user',
    content: [{ type: 'text', text: COMPACTION_INSTRUCTION }],
  }
  let text = ''
  for await (const chunk of llm.stream({
    model: target.model,
    provider: target.provider,
    messages: [system, ...prefix, instruction],
    tools: input.tools,
    maxTokens,
    ...(input.signal ? { signal: input.signal } : {}),
  }) as AsyncIterable<StreamChunk>) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  return text.trim()
}
