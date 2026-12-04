/**
 * @meng/plugin-loop-basic —— 最基本的 ReAct 循环: 要回答 → 要工具 → 再要回答。
 *
 * 这个包是从 @meng/agent 原样搬过来的实现。搬家的理由不是"更优雅", 是
 * **循环是一种策略**: 想换成"先规划再执行"、或者单轮不循环, 应该是换一个
 * 插件, 而不是改内核。缝在 @meng/loop, 这里只是它的一种填法。
 *
 * 刻意写得短。Python 版 agent.py 是 2926 行, 因为它同时干了:
 * 循环 / 上下文压缩 / 审批 / 记忆 / 工具结果格式化 / 厂商怪癖兼容 / 落库。
 * 这里只保留循环本身, 其余全部是插件:
 *   压缩    → compaction 插件, 监听 turn/ended
 *   审批    → approval 插件, 监听 tools/pre-execute
 *   记忆    → memory 插件, 监听 turn/ended
 *   兼容    → provider 自己负责, 别让循环知道 minimax 的 XML 长什么样
 *
 * 这条边界一旦破了 (比如"就加个 if 判断"), 三年后就是第二个 2926 行。
 */

import { defineInvariant, type Ctx, type Disposer } from '@meng/core'
import { LLM_CODE, type LLMService, type LlmFailure, type Message, type StreamRequest, type TokenUsage } from '@meng/llm'
import type { SessionEvent, SessionService } from '@meng/session'
import type { PromptService } from '@meng/prompt'
import { isReadOnlyBashCommand, type ToolCall, type ToolResult, type ToolService } from '@meng/tools'
import { getMemory, getRunToolFilter, provideLoop, type LoopService, type TurnStopVerdict } from '@meng/loop'
import { getTaskRouter } from '@meng/task-router'

interface EvidencePressureState {
  keys: Set<string>
  targetNoEvidenceCounts: Map<string, number>
  targetNextReminderAt: Map<string, number>
  recentNoEvidenceTargets: string[]
  readOnlySinceEvidence: number
  nextGlobalReminderAt: number
  researchClaimPending: boolean
  researchCloseClaims: number
  researchCallsAfterClose: number
  researchNextActionCheckAt: number
  researchNextCheckpointAt?: number
  researchRefocused: boolean
  firstArtifactAt?: number
  /** 下一次「只读探索软提醒」的连续只读次数阈值 */
  nextExploreNudgeAt: number
}

const EVIDENCE_REMINDER_STEP = 3
/**
 * 连续只读、且一个字都还没写出来时的软提醒间隔。
 * 只往下一轮模型输入里加一句话, 不额外发监督请求 —— 提醒成本必须远低于它要省下的时间。
 */
const EXPLORE_NUDGE_STEP = 6

export const name = 'meng-loop-basic'
export const inject = ['llm', 'session', 'tools', 'prompt']

export function apply(ctx: Ctx, config: { checkpointEvery?: number; checkpointAfterReads?: number; hardStopSteps?: number; defaultModel?: string; streamStallMs?: number }): Disposer {
  /**
   * 流式断档上限。上游代理偶尔会「连上了但再也不吐」——没有报错，也没有 token。
   * 没有看门狗时用户只能盯着转圈，实测出现过 51 秒才结束的日常问答。
   * 20 秒没有任何新内容 = 这一次尝试已经死了。
   */
  const streamStallMs = Math.max(1000, Math.floor(config.streamStallMs ?? 20_000))
  const checkpointEvery = Math.max(4, Math.floor(config.checkpointEvery ?? 20))
  const checkpointAfterReads = Math.max(4, Math.floor(config.checkpointAfterReads ?? 8))
  const hardStopSteps = Math.max(checkpointEvery, Math.floor(config.hardStopSteps ?? 500))

  const service: LoopService = {
    async *run(input) {
      const llm = ctx.get<LLMService>('llm')
      const session = ctx.get<SessionService>('session')
      const tools = ctx.get<ToolService>('tools')
      const prompt = ctx.get<PromptService>('prompt')
      const memory = getMemory(ctx)
      const taskRouter = getTaskRouter(ctx)
      if (!llm || !session || !tools || !prompt) throw new Error('loop 依赖的能力面缺失')

      const runId = input.runId ?? ''
      const meta = (extra: Record<string, unknown> = {}) => ({ ...(runId ? { runId } : {}), ...extra })
      const taskRoute = taskRouter?.classify({
        sessionId: input.sessionId,
        text: input.text,
        ...(input.attachments?.length ? { attachmentCount: input.attachments.length } : {}),
      })

      session.append(input.sessionId, 'turn/started', meta({
        text: input.text,
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        ...(input.interruption === undefined ? {} : { interruption: input.interruption }),
        ...(taskRoute ? { taskRoute } : {}),
      }))

      const summaries: string[] = []
      const toolTrace: ProgressTool[] = []
      const filesTouched = new Set<string>()
      const excluded = new Set(input.excludeTools ?? [])
      let previousToolNames: Set<string> | undefined
      let consecutiveBlockedCalls = 0
      const activeTools = () => {
        const resolved = typeof tools.resolve === 'function'
          ? tools.resolve({
              sessionId: input.sessionId,
              ...(excluded.size > 0 ? { excludeTools: [...excluded] } : {}),
            }).tools
          : tools.active().filter((tool) => !excluded.has(tool.name))
        return getRunToolFilter(ctx)?.filter({ sessionId: input.sessionId, tools: resolved }) ?? resolved
      }
      const readOnlyTool = (call: ToolCall): boolean => call.name === 'bash'
        ? isReadOnlyBashCommand(String(call.args.command ?? ''))
        : tools.isReadOnly?.(call.name) ?? isReadOnlyTool(call)
      const parallelSafeTool = (call: ToolCall): boolean => call.name === 'bash'
        ? isReadOnlyBashCommand(String(call.args.command ?? ''))
        : tools.isParallelSafe?.(call.name) ?? PARALLEL_READ_TOOLS.has(call.name)
      let consecutiveFailures = 0
      let checkpointNudge: string | undefined
      const addCheckpointNudge = (text: string): void => {
        checkpointNudge = checkpointNudge ? `${checkpointNudge}

${text}` : text
      }
      let readOnlyStreak = 0
      let totalToolCalls = 0
      const evidence: EvidencePressureState = {
        keys: new Set(),
        targetNoEvidenceCounts: new Map(),
        targetNextReminderAt: new Map(),
        recentNoEvidenceTargets: [],
        readOnlySinceEvidence: 0,
        nextGlobalReminderAt: EVIDENCE_REMINDER_STEP,
        researchClaimPending: false,
        researchCloseClaims: 0,
        researchCallsAfterClose: 0,
        researchNextActionCheckAt: 1,
        researchRefocused: false,
        nextExploreNudgeAt: EXPLORE_NUDGE_STEP,
      }
      let lastCheckpointToolCall = 0
      let deliveryCalls = 0
      let lastDeliveryToolCall = 0
      let stoppingNudged = false
      let providerAbortRetries = 0
      let firstTextAt: number | undefined
      let refocusState: { toolCalls: number; evidenceCount: number; artifactAt?: number; deliveryCalls: number } | undefined
      let finalizing: { reason: string } | undefined
      const startedAt = Date.now()
      const signatureCounts = new Map<string, number>()
      const readResults = new Map<string, ToolResult>()

      for (let turn = 0; ; turn++) {
        if (input.signal?.aborted) {
          session.append(input.sessionId, 'turn/ended', meta({ reason: 'aborted', ...abortDetails(input.signal) }))
          yield { type: 'done', reason: 'aborted' }
          return
        }

        const model = input.model ?? config.defaultModel ?? ''
        const toolCallsSinceDelivery = totalToolCalls - lastDeliveryToolCall
        // dsh 的循环只做步进；这里保留监督器，但只在“只读动作持续没有新增证据”时
        // 触发。连续读了很多不同源码并有新事实，不应该被当成异常。
        const readOnlyStall = evidence.readOnlySinceEvidence >= checkpointAfterReads && totalToolCalls - lastCheckpointToolCall >= checkpointAfterReads
        const deliveryStall = evidence.readOnlySinceEvidence >= checkpointAfterReads && totalToolCalls - lastCheckpointToolCall >= checkpointAfterReads
        const researchAfterClose = evidence.researchCloseClaims > 0 && evidence.firstArtifactAt === undefined
        const researchCheckpointDue = researchAfterClose &&
          evidence.researchCallsAfterClose >= 3 &&
          totalToolCalls >= (evidence.researchNextCheckpointAt ?? totalToolCalls)
        const shouldCheckpoint = turn > 0 && (
          turn % checkpointEvery === 0 ||
          readOnlyStall ||
          deliveryStall ||
          researchCheckpointDue ||
          turn >= hardStopSteps
        )
        if (shouldCheckpoint) {
          lastCheckpointToolCall = totalToolCalls
          const forced: ProgressVerdict | undefined = turn >= hardStopSteps
            ? {
                decision: 'stop' as const,
                reason: `达到灾难熔断 ${hardStopSteps} 步，已中止并保留现场`,
                source: 'guard' as const,
              }
            : undefined
          const stall = deliveryStallVerdict({
            deliveryCalls,
            toolCallsSinceDelivery,
            threshold: checkpointAfterReads,
          })
          const verdict = forced ?? await progressCheckpoint({
            llm,
            model,
            signal: input.signal,
            goal: input.text,
            summaries,
            tools: toolTrace,
            filesTouched: [...filesTouched],
            consecutiveFailures,
            readOnlyStreak,
            readOnlySinceEvidence: evidence.readOnlySinceEvidence,
            evidenceCount: evidence.keys.size,
            researchClaimPending: evidence.researchClaimPending,
            researchCloseClaims: evidence.researchCloseClaims,
            researchCallsAfterClose: evidence.researchCallsAfterClose,
            ...(evidence.firstArtifactAt === undefined ? {} : { firstArtifactAt: evidence.firstArtifactAt }),
            totalToolCalls,
            deliveryCalls,
            toolCallsSinceDelivery,
            elapsedMs: Date.now() - startedAt,
            ...(stall ? { stall } : {}),
          })
          session.append(input.sessionId, 'progress/checkpoint', meta({
            step: turn,
            decision: verdict.decision,
            reason: verdict.reason,
            source: verdict.source,
            ...(verdict.nextFocus ? { nextFocus: verdict.nextFocus } : {}),
          }))
          if (evidence.researchCloseClaims > 0 && evidence.firstArtifactAt === undefined) {
            if (verdict.decision === 'refocus') {
              evidence.researchRefocused = true
              evidence.researchNextCheckpointAt = totalToolCalls + 2
              evidence.researchNextActionCheckAt = Math.min(
                evidence.researchNextActionCheckAt,
                evidence.researchCallsAfterClose + 1,
              )
            } else if (verdict.decision === 'continue') {
              evidence.researchNextCheckpointAt = totalToolCalls + 4
            }
          }
          if (verdict.decision === 'stop') {
            finalizing = { reason: verdict.reason }
            addCheckpointNudge([
              '[Final closeout]',
              verdict.reason,
              'Do not call more tools. Answer from the evidence already collected, state any result that remains unverified, and finish this turn.',
            ].join('\n'))
          } else if (verdict.decision === 'refocus') {
            const progressedSinceRefocus = refocusState !== undefined && (
              evidence.keys.size > refocusState.evidenceCount ||
              deliveryCalls > refocusState.deliveryCalls ||
              evidence.firstArtifactAt !== refocusState.artifactAt
            )
            if (refocusState && !progressedSinceRefocus) {
              finalizing = { reason: verdict.reason }
              addCheckpointNudge([
                '[Final closeout]',
                `The supervisor asked for refocus again without new evidence: ${verdict.reason}`,
                'Stop searching. Use the evidence already gathered to answer the user, or clearly state the single fact or permission that blocks completion.',
                'Do not call more tools in this turn.',
              ].join('\n'))
              session.append(input.sessionId, 'progress/checkpoint', meta({
                step: turn,
                decision: 'refocus',
                reason: 'Refocus repeated without new evidence; switching to evidence-only closeout.',
                source: verdict.source,
                finalizing: true,
              }))
            } else {
              refocusState = {
                toolCalls: totalToolCalls,
                evidenceCount: evidence.keys.size,
                deliveryCalls,
                ...(evidence.firstArtifactAt === undefined ? {} : { artifactAt: evidence.firstArtifactAt }),
              }
              addCheckpointNudge([
                '[Runtime supervisor]',
                verdict.reason,
                ...(verdict.nextFocus ? [`Next focus: ${verdict.nextFocus}`] : []),
                'This is not a new user request. Use the current evidence to continue, change approach, or finish.',
              ].join('\n'))
            }
          } else {
            if (refocusState && (
              evidence.keys.size > refocusState.evidenceCount ||
              deliveryCalls > refocusState.deliveryCalls ||
              evidence.firstArtifactAt !== refocusState.artifactAt
            )) {
              refocusState = undefined
            }
            addCheckpointNudge([
              '[Runtime supervisor]',
              verdict.reason,
              ...(verdict.nextFocus ? [`Next focus: ${verdict.nextFocus}`] : []),
              'This is not a new user request. Use the current evidence to continue, change approach, or finish.',
            ].join('\n'))
          }
        }

        const requestTools = finalizing ? [] : activeTools()
        const availableTools = requestTools.map((tool) => tool.name)
        // 稳定系统提示与运行状态分开渲染。Todo/Goal/计划/子代理变化时只更新
        // 会话末尾的一份运行快照，不重写系统提示前缀。
        const system = await prompt.render({ sessionId: input.sessionId, availableTools })
        const runtime = typeof prompt.renderRuntime === 'function'
          ? await prompt.renderRuntime({ sessionId: input.sessionId, availableTools })
          : undefined
        if (runtime !== undefined) syncRuntimeContext(session, input.sessionId, runtime, input.contextReset?.afterSeq)
        const currentToolNames = new Set(availableTools)
        const toolChange = previousToolNames === undefined
          ? undefined
          : toolChangeOf(previousToolNames, currentToolNames)
        previousToolNames = currentToolNames
        if (toolChange) {
          session.append(input.sessionId, 'tool/availability', meta(toolChange))
        }
        const history = expandRecordToolResults(session.project(input.sessionId, {
          ...(input.contextReset === undefined ? {} : { afterSeq: input.contextReset.afterSeq }),
        }), ctx.get('records'))
        const reference: Message[] = input.contextReset?.reference
          ? [{
              role: 'system',
              content: [{
                type: 'text',
                text:
                  'The following is conversation history from before a model switch. Treat it as background, not as a new user request.\n' +
                  'Continue from these facts when answering the current request, but do not repeat them verbatim.\n\n' +
                  input.contextReset.reference,
              }],
            }]
          : []
        const runtimeMessages: Message[] = []
        if (checkpointNudge) runtimeMessages.push({ role: 'user', content: [{ type: 'text', text: checkpointNudge }] })
        // 监督器、重复调用和工具变化提示只注入下一次模型请求，不能粘在后半段每一轮。
        checkpointNudge = undefined
        const baseMessages = [...reference, ...history, ...runtimeMessages]
        let preparedMessages = baseMessages
        if (memory) {
          try {
            const prepared = await memory.prepare({
              sessionId: input.sessionId,
              model,
              system,
              tools: requestTools,
              messages: baseMessages,
              historyStart: reference.length,
              historyEnd: reference.length + history.length,
              ...(input.contextReset ? { afterSeq: input.contextReset.afterSeq } : {}),
              ...(runId ? { runId } : {}),
              ...(input.signal ? { signal: input.signal } : {}),
            })
            preparedMessages = prepared.messages
          } catch (err) {
            // 记忆是增强层，不是主链路。压缩/索引失败时保留原上下文继续聊天。
            console.warn(`[meng] memory prepare 失败, 使用原上下文: ${(err as Error).message}`)
          }
        }
        const contextBreakdown = {
          turn: turn + 1,
          systemChars: system.length,
          runtimeChars: runtime?.length ?? 0,
          historyChars: JSON.stringify(preparedMessages).length,
          messageCount: preparedMessages.length,
          toolCount: requestTools.length,
          toolSchemaChars: JSON.stringify(requestTools).length,
          ...(finalizing ? { finalizing: true } : {}),
        }
        const request: StreamRequest = {
          model,
          ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
          messages: [
            { role: 'system', content: [{ type: 'text', text: system }] } satisfies Message,
            ...preparedMessages,
          ],
          // 只给**启用的组**。全量进 prompt 会吃掉上下文, 也让模型更容易选错;
          // 分组开关在设置页里 (配置 tools.disabled); excludeTools 再裁掉从属运行
          // 不可递归调用的编排工具。
          tools: requestTools,
          signal: input.signal,
        }

        let text = ''
        let reasoning = ''
        const calls: ToolCall[] = []
        let failure: LlmFailure | undefined
        let usage: TokenUsage | undefined
        let actualModel = model
        let actualProvider: string | undefined

        const persistAborted = (): void => {
          if (text || reasoning || calls.length > 0 || usage) {
            session.append(input.sessionId, 'llm/completed', meta({
              text,
              ...(reasoning ? { reasoning } : {}),
              ...(usage ? { usage } : {}),
              ...(firstTextAt ? { firstTextAt } : {}),
              model: actualModel,
              ...(actualProvider ? { provider: actualProvider } : {}),
              toolCalls: calls.map((c) => ({ id: c.id, name: c.name, args: c.args })),
              partial: true,
              interrupted: true,
            }))
          }
          session.append(input.sessionId, 'turn/ended', meta({ reason: 'aborted', ...abortDetails(input.signal) }))
        }

        try {
          // 走 llm.stream() (组装后的流) 而不是 resolve().stream():
          // 块组装是中立层的活, provider 只吐 delta
          for await (const chunk of withStallTimeout(llm.stream(request), streamStallMs)) {
            if (chunk.type === 'route') {
              actualModel = chunk.model
              actualProvider = chunk.provider
              continue
            }
            if (chunk.type === 'text-delta') {
              if (firstTextAt === undefined && chunk.text) firstTextAt = Date.now()
              text += chunk.text
              yield { type: 'text', text: chunk.text }
            }
            // reasoning 作为独立通道上行；它不拼进正文，只给运行时间线看。
            // 完整的 reasoning 仍会落进 llm/completed，重放时才有真相。
            if (chunk.type === 'reasoning-delta') {
              reasoning += chunk.text
              yield { type: 'reasoning', text: chunk.text }
            }
            if (chunk.type === 'usage') {
              usage = chunk.usage
            }
            if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
              calls.push({
                id: chunk.block.id,
                name: chunk.block.name,
                args: parseArgs(chunk.block.arguments),
                sessionId: input.sessionId,
                runId,
              })
            }
            if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) {
              failure = chunk.reason.failure
            }
          }
        } catch (err) {
          if (input.signal?.aborted) {
            persistAborted()
            yield { type: 'done', reason: 'aborted' }
            return
          }
          if (err instanceof StreamStallError) {
            // 一个字都还没吐: 重试一次，代价远小于让用户干等。
            if (!text && calls.length === 0 && providerAbortRetries < 1) {
              providerAbortRetries++
              session.append(input.sessionId, 'progress/checkpoint', meta({
                decision: 'continue',
                reason: `上游 ${Math.round(streamStallMs / 1000)} 秒没有任何新内容，换一次连接重试。`,
                source: 'guard',
                retry: providerAbortRetries,
              }))
              continue
            }
            const stallMessage = `上游 ${Math.round(streamStallMs / 1000)} 秒没有返回新内容，已停止这一次请求。已输出的内容保留，可以点「继续」。`
            session.append(input.sessionId, 'turn/ended', meta({
              reason: 'error',
              error: stallMessage,
              code: 'STREAM_STALLED',
            }))
            yield { type: 'done', reason: 'error', error: stallMessage }
            return
          }
          const message = err instanceof Error ? err.message : String(err)
          const code = err instanceof Error && 'code' in err ? String(err.code) : 'UNKNOWN'
          session.append(input.sessionId, 'turn/ended', meta({ reason: 'error', error: message, code }))
          yield { type: 'done', reason: 'error', error: message }
          return
        }

        if (failure?.code === LLM_CODE.ABORTED && !input.signal?.aborted && !text && calls.length === 0 && providerAbortRetries < 1) {
          providerAbortRetries++
          session.append(input.sessionId, 'progress/checkpoint', meta({
            decision: 'continue',
            reason: 'The model stream reported aborted without a runtime cancellation. Retrying once instead of ending the task.',
            source: 'guard',
            retry: providerAbortRetries,
          }))
          continue
        }

        if (input.signal?.aborted) {
          persistAborted()
          yield { type: 'done', reason: 'aborted' }
          return
        }

        if (failure?.code === LLM_CODE.ABORTED && !input.signal?.aborted && !text && calls.length === 0) {
          const message = failure.message || 'The model stream was aborted without a runtime cancellation.'
          session.append(input.sessionId, 'turn/ended', meta({
            reason: 'error',
            error: message,
            code: LLM_CODE.ABORTED,
          }))
          yield { type: 'done', reason: 'error', error: message }
          return
        }

        if (input.signal?.aborted || failure?.code === LLM_CODE.ABORTED) {
          persistAborted()
          yield { type: 'done', reason: 'aborted' }
          return
        }

        // finish 里带错误也算失败: provider 把失败编进流里(而不是 throw)是合法的,
        // 不检查就会变成一个"没有文本也没有工具调用"的空轮, 静默结束
        if (failure) {
          session.append(input.sessionId, 'turn/ended', meta({ reason: 'error', error: failure.message, code: failure.code }))
          yield { type: 'done', reason: 'error', error: failure.message }
          return
        }

        // toolCalls 必须落库: 下一轮 project 要靠它还原 assistant 的"我要调这些工具",
        // 否则 provider 收到孤立的 tool 结果会 400
        session.append(input.sessionId, 'llm/completed', meta({
          text,
          ...(reasoning ? { reasoning } : {}),
          ...(usage ? { usage } : {}),
          ...(firstTextAt ? { firstTextAt } : {}),
          model: actualModel,
          ...(actualProvider ? { provider: actualProvider } : {}),
          toolCalls: calls.map((c) => ({ id: c.id, name: c.name, args: c.args })),
        }))
        session.append(input.sessionId, 'context/ledger', meta({
          ...contextBreakdown,
          ...(usage ? {
            inputTokens: usage.inputTokens,
            outputTokens: usage.outputTokens,
            ...(usage.cacheReadTokens === undefined ? {} : { cacheReadTokens: usage.cacheReadTokens }),
            ...(usage.cacheWriteTokens === undefined ? {} : { cacheWriteTokens: usage.cacheWriteTokens }),
            ...(usage.reasoningTokens === undefined ? {} : { reasoningTokens: usage.reasoningTokens }),
          } : {}),
          model: actualModel,
          ...(actualProvider ? { provider: actualProvider } : {}),
        }))

        summaries.push(
          `${turn + 1}. ${text.replace(/\s+/g, ' ').trim().slice(0, 280) || '(no text)'}` +
          `${calls.length ? ` | tools: ${calls.map((call) => call.name).join(', ')}` : ''}`,
        )

        if (calls.length > 0 && hasResearchCloseClaim(text)) {
          evidence.researchClaimPending = true
          evidence.researchCloseClaims++
          if (evidence.researchCloseClaims === 1) {
            evidence.researchCallsAfterClose = 0
            evidence.researchNextActionCheckAt = 1
            evidence.researchNextCheckpointAt = totalToolCalls + 3
          } else {
            evidence.researchNextActionCheckAt = Math.min(
              evidence.researchNextActionCheckAt,
              evidence.researchCallsAfterClose + 1,
            )
            evidence.researchNextCheckpointAt = Math.min(
              evidence.researchNextCheckpointAt ?? totalToolCalls + 3,
              totalToolCalls + 2,
            )
            addCheckpointNudge([
              '[Research closure]',
              `You have said research was complete ${evidence.researchCloseClaims} times, but the run still has no first artifact.`,
              'The next response should make the first concrete change or state the single missing user-owned fact that blocks it.',
              'Do not continue broad research without a new fact that changes the next action. This is advisory.',
            ].join('\n'))
          }
        }

        if (calls.length === 0) {
          const verdict = await ctx.waterfall<TurnStopVerdict>(
            'turn/stopping',
            [{ sessionId: input.sessionId, ...(runId ? { runId } : {}), text, reason: 'stop' }],
            () => ({ stop: true as const }),
          )
          if (!verdict.stop) {
            if (verdict.source === 'subagent') {
              // 子代理仍在运行时，先等待一次并回传状态；运行中的子代理不是失败。
              const subagent = ctx.get<{
                list(parentSessionId?: string): Array<{ wait(timeoutMs?: number): Promise<unknown>; snapshot(): { settled: boolean } }>
              }>('subagent')
              const activeChildren = subagent?.list(input.sessionId).filter((run) => !run.snapshot().settled) ?? []
              if (activeChildren.length > 0) {
                await Promise.all(activeChildren.map((run) => run.wait(15_000)))
                addCheckpointNudge([
                  '[Subagent status]',
                  verdict.message,
                  'Completed one automatic wait. If the child is still running, continue the main lane or check status again.',
                ].join('\n'))
                continue
              }
            }
            // 运行时提醒最多一次；模型仍可选择收尾，不再出现 COMPLETION_GATE 硬失败。
            if (!stoppingNudged) {
              stoppingNudged = true
              addCheckpointNudge([
                '[Runtime reminder]',
                verdict.message,
                'This is not a new user request. Use the current result to continue, change approach, or finish.',
              ].join('\n'))
              continue
            }
          }
          session.append(input.sessionId, 'turn/ended', meta({ reason: 'stop' }))
          yield { type: 'done', reason: 'stop' }
          return
        }

        type SettledCall = { call: ToolCall; result: Awaited<ReturnType<typeof tools.call>> }
        const pendingReads = new Map<string, Promise<Awaited<ReturnType<typeof tools.call>>>>()
        const cachedCall = (call: ToolCall, result: Awaited<ReturnType<typeof tools.call>>, text: string): SettledCall => {
          session.append(input.sessionId, 'tool/called', meta({
            tool: call.name,
            callId: call.id,
            args: call.args,
          }))
          session.append(input.sessionId, 'tool/completed', meta({
            tool: call.name,
            callId: call.id,
            result: text.slice(0, 2000),
            ok: result.ok,
            cached: true,
            ...(result.status ? { status: result.status } : {}),
            ...(result.target ? { target: result.target } : {}),
            ...(result.evidenceKey ? { evidenceKey: result.evidenceKey } : {}),
            ...(result.terminalForTarget === undefined ? {} : { terminalForTarget: result.terminalForTarget }),
            ...(result.nextOptions?.length ? { nextOptions: [...result.nextOptions] } : {}),
            bytes: Buffer.byteLength(text),
            truncated: text.length > 2000,
          }))
          return {
            call,
            result: { ...result, text, presentation: { ...(result.presentation ?? {}), cached: true } },
          }
        }
        const runCall = async (call: ToolCall, joinPendingRead = false): Promise<SettledCall> => {
          const signature = `${call.name}:${stableJson(call.args)}`
          const readOnly = readOnlyTool(call)
          const cached = readOnly ? readResults.get(signature) : undefined
          if (cached) {
            const recordId = typeof cached.presentation?.recordId === 'string' ? cached.presentation.recordId : undefined
            const text = `[Repeated read skipped: an identical result already exists in this run${recordId ? ` (record ${recordId})` : ''}. Reuse the earlier result.]`
            return cachedCall(call, cached, text)
          }

          const execute = () => tools.call({
            ...call,
            sessionId: input.sessionId,
            runId,
            signal: input.signal,
          })
          if (joinPendingRead && readOnly) {
            const pending = pendingReads.get(signature)
            if (pending) {
              const result = await pending
              const text = `[Repeated read joined the identical call already running in this batch: ${call.name}. Reuse that result.]`
              return cachedCall(call, result, text)
            }
            const promise = execute()
            pendingReads.set(signature, promise)
            return { call, result: await promise }
          }

          return { call, result: await execute() }
        }
        const parallel = calls.length > 1 && calls.every(parallelSafeTool)
        let settled: SettledCall[]
        if (parallel) {
          settled = await Promise.all(calls.map((call) => runCall(call, true)))
        } else {
          settled = []
          for (const call of calls) settled.push(await runCall(call))
        }
        // 即使工具并发完成，证据、计数和前端展示仍按模型给出的调用顺序提交。
        const pureResearchBatch = settled.length > 0 && settled.every(({ call }) =>
          readOnlyTool(call) && !COORDINATION_TOOLS.has(call.name))
        const batchProducedArtifact = settled.some(({ call, result }) => result.ok && ARTIFACT_TOOLS.has(call.name))
        for (const { call, result } of settled) {
          const signature = `${call.name}:${stableJson(call.args)}`
          const file = fileOfTool(call)
          const readOnly = readOnlyTool(call)
          const target = result.target ?? targetOfTool(call)
          const fingerprint = evidenceFingerprint(call, result)
          const newEvidence = Boolean(
            fingerprint && result.presentation?.cached !== true && !evidence.keys.has(fingerprint),
          )
          totalToolCalls++
          const signatureCount = (signatureCounts.get(signature) ?? 0) + 1
          signatureCounts.set(signature, signatureCount)
          const exactRepeatReminder = REPEAT_REMINDER_THRESHOLDS.has(signatureCount) && !isCoordinationSignature(signature)
          if (exactRepeatReminder) {
            addCheckpointNudge([
              '[Repeated tool call]',
              `The same tool and arguments have run ${signatureCount} times: ${call.name}`,
              'Read the previous result first. If work remains, change the approach, change arguments, or use the current evidence. This call still executed.',
            ].join('\n'))
          }

          const reminderTarget = target ?? call.name
          if (fingerprint && newEvidence) {
            evidence.keys.add(fingerprint)
            evidence.targetNoEvidenceCounts.delete(reminderTarget)
            evidence.targetNextReminderAt.delete(reminderTarget)
            evidence.readOnlySinceEvidence = 0
            evidence.recentNoEvidenceTargets = []
            evidence.nextGlobalReminderAt = EVIDENCE_REMINDER_STEP
          }

          const researchRead = readOnly && !COORDINATION_TOOLS.has(call.name) && !result.blocked
          if (researchRead && evidence.researchCloseClaims > 0 && evidence.firstArtifactAt === undefined) {
            evidence.researchCallsAfterClose++
          }
          if (researchRead && !newEvidence) {
            evidence.readOnlySinceEvidence++
            evidence.recentNoEvidenceTargets = [...new Set([
              ...evidence.recentNoEvidenceTargets,
              reminderTarget,
            ])].slice(-3)
            const targetCount = (evidence.targetNoEvidenceCounts.get(reminderTarget) ?? 0) + 1
            evidence.targetNoEvidenceCounts.set(reminderTarget, targetCount)
            const targetReminderAt = evidence.targetNextReminderAt.get(reminderTarget) ?? EVIDENCE_REMINDER_STEP
            let targetReminder = false
            if (targetCount >= targetReminderAt) {
              evidence.targetNextReminderAt.set(reminderTarget, targetCount + EVIDENCE_REMINDER_STEP)
              if (!exactRepeatReminder) {
                targetReminder = true
                addCheckpointNudge([
                  '[Evidence check]',
                  `The target ${reminderTarget} has been revisited ${targetCount} times without a new evidence key.`,
                  'Reuse the existing result or change the source, method, or arguments. State the one new fact you expect before another attempt. This is advisory; continue only if that fact is genuinely new.',
                ].join('\n'))
              }
            }
            if (!exactRepeatReminder && !targetReminder && evidence.readOnlySinceEvidence >= evidence.nextGlobalReminderAt) {
              addCheckpointNudge([
                '[Evidence check]',
                `${evidence.readOnlySinceEvidence} consecutive read-only calls produced no new evidence (${evidence.recentNoEvidenceTargets.join(', ')}).`,
                'Before another read or search, identify the concrete new fact you expect and how it changes the next action.',
                'If that fact is already available, reuse the prior result, change method, or start the first deliverable. This is advisory.',
              ].join('\n'))
              evidence.nextGlobalReminderAt = evidence.readOnlySinceEvidence + EVIDENCE_REMINDER_STEP
            } else if (exactRepeatReminder || targetReminder) {
              evidence.nextGlobalReminderAt = Math.max(
                evidence.nextGlobalReminderAt,
                evidence.readOnlySinceEvidence + EVIDENCE_REMINDER_STEP,
              )
            }
          } else if (!readOnly || newEvidence) {
            evidence.readOnlySinceEvidence = 0
            evidence.recentNoEvidenceTargets = []
            evidence.nextGlobalReminderAt = EVIDENCE_REMINDER_STEP
          }

          if (!result.blocked) readOnlyStreak = readOnly ? readOnlyStreak + 1 : 0
          // 每一轮 cat/sed/grep 都带来「新证据」, 所以上面的证据提醒永远不会响。
          // 这里只看「读了这么多却还没写任何东西」—— 探索该收口了。
          if (
            readOnlyStreak > 0 &&
            evidence.firstArtifactAt === undefined &&
            readOnlyStreak >= evidence.nextExploreNudgeAt
          ) {
            addCheckpointNudge([
              '[Exploration check]',
              `${readOnlyStreak} consecutive read-only calls, and no file has been created or changed yet.`,
              'For implementation work, act on the evidence now: write the smallest complete first version, then verify it.',
              'For design or research work, stop expanding once the requested decision is supportable.',
              'If a specific fact is genuinely missing, name that one fact and go straight to it. This is advisory; it does not restrict what you may do next.',
            ].join('\n'))
            evidence.nextExploreNudgeAt = readOnlyStreak + EXPLORE_NUDGE_STEP
          }
          if (result.ok && file) filesTouched.add(file)
          if (result.ok && DELIVERY_TOOLS.has(call.name)) {
            deliveryCalls++
            lastDeliveryToolCall = totalToolCalls
          }
          if (result.ok && ARTIFACT_TOOLS.has(call.name) && evidence.firstArtifactAt === undefined) {
            evidence.firstArtifactAt = totalToolCalls
          }
          if (readOnly && result.ok) {
            readResults.set(signature, result)
          } else if (!readOnly) {
            // 任何可能改状态的动作都会让本轮已读结果失效，避免拿旧证据继续。
            readResults.clear()
          }
          toolTrace.push({
            name: call.name,
            ok: result.ok,
            readOnly,
            signature,
            ...(result.status ? { status: result.status } : {}),
            ...(file ? { file } : {}),
            ...(target ? { target } : {}),
            ...(fingerprint ? { evidenceKey: fingerprint } : {}),
            ...(result.terminalForTarget === undefined ? {} : { terminalForTarget: result.terminalForTarget }),
            ...(result.nextOptions?.length ? { nextOptions: result.nextOptions } : {}),
            ...(result.ok ? {} : { error: result.error ?? result.text }),
            ...(result.blocked ? { blocked: true } : {}),
          })
          if (result.blocked) {
            consecutiveBlockedCalls++
            if (consecutiveBlockedCalls === 3) {
              addCheckpointNudge([
                '[Tool block reminder]',
                `${consecutiveBlockedCalls} consecutive tool calls were blocked by runtime policy.`,
                `Latest reason: ${result.error ?? result.text ?? 'no reason provided'}`,
                'Adjust the tool, permission, or arguments based on the reason. Do not keep probing the same denied call.',
              ].join('\n'))
            }
          } else {
            consecutiveBlockedCalls = 0
          }
          if (result.ok) consecutiveFailures = 0
          else if (!result.blocked) consecutiveFailures += 1
          yield { type: 'tool', call, result: result.ok ? result.text : (result.error ?? '') }
        }

        if (batchProducedArtifact) {
          evidence.researchClaimPending = false
          evidence.researchCloseClaims = 0
          evidence.researchCallsAfterClose = 0
          evidence.researchNextActionCheckAt = 1
          evidence.researchNextCheckpointAt = undefined
          evidence.researchRefocused = false
        } else if (evidence.researchCloseClaims > 0 && pureResearchBatch && evidence.firstArtifactAt === undefined) {
          if (evidence.researchCallsAfterClose >= evidence.researchNextActionCheckAt) {
            addCheckpointNudge([
              '[Action check]',
              `You declared research complete ${evidence.researchCloseClaims} time(s), but the run still has no first artifact and ${evidence.researchCallsAfterClose} additional read-only call(s) followed.`,
              'Make the first concrete change now, or state the one missing user-owned fact that blocks it and ask for it.',
              'More broad searches are not a substitute for acting. This is advisory.',
            ].join('\n'))
            evidence.researchClaimPending = false
            evidence.researchNextActionCheckAt = evidence.researchCallsAfterClose + (evidence.researchRefocused ? 2 : 3)
          }
        }
      }
    },
  }

  return provideLoop(ctx, service)
}

function toolChangeOf(previous: ReadonlySet<string>, current: ReadonlySet<string>): {
  added: string[]
  removed: string[]
  available: string[]
} | undefined {
  const added = [...current].filter((name) => !previous.has(name)).sort()
  const removed = [...previous].filter((name) => !current.has(name)).sort()
  if (added.length === 0 && removed.length === 0) return undefined
  return { added, removed, available: [...current].sort() }
}

const ARTIFACT_TOOLS = new Set(['edit', 'write', 'studio_create', 'studio_adapt'])

const DELIVERY_TOOLS = new Set([
  'edit', 'write',
  'studio_create', 'studio_adapt', 'studio_build', 'studio_pack', 'studio_validate',
  'studio_verify', 'studio_install', 'studio_finish',
])

const REPEAT_REMINDER_THRESHOLDS = new Set([3, 5, 8])

export interface ProgressTool {
  name: string
  ok: boolean
  readOnly: boolean
  signature: string
  status?: ToolResult['status']
  evidenceKey?: string
  terminalForTarget?: boolean
  nextOptions?: readonly string[]
  file?: string
  target?: string
  error?: string
  blocked?: boolean
}

export interface ProgressVerdict {
  decision: 'continue' | 'refocus' | 'stop'
  reason: string
  source: 'guard' | 'model'
  nextFocus?: string
}

export function deliveryStallVerdict(input: {
  deliveryCalls: number
  toolCallsSinceDelivery: number
  threshold?: number
}): ProgressVerdict | undefined {
  const threshold = Math.max(1, Math.floor(input.threshold ?? 8))
  if (input.deliveryCalls > 0 || input.toolCallsSinceDelivery < threshold) return undefined
  return {
    decision: 'continue',
    source: 'guard',
    reason: `${input.toolCallsSinceDelivery} tool calls have completed without a delivery action`,
    nextFocus: 'Check whether the existing evidence is sufficient. Start implementation if changes are needed; for research only, summarize and answer instead of broadening the search.',
  }
}

function researchClosureVerdict(claims: number, callsAfterClose: number): ProgressVerdict {
  return {
    decision: 'refocus',
    source: 'guard',
    reason: `Research was declared complete ${claims} time(s), but ${callsAfterClose} read-only calls followed with no first artifact.`,
    nextFocus: 'Make the first concrete change now, or answer from the evidence already gathered if this is a research-only task. Do not broaden the search without one new fact that changes the next action.',
  }
}

export async function progressCheckpoint(input: {
  llm: LLMService
  model: string
  signal?: AbortSignal
  goal: string
  summaries: string[]
  tools: ProgressTool[]
  filesTouched: string[]
  consecutiveFailures: number
  readOnlyStreak: number
  readOnlySinceEvidence?: number
  evidenceCount?: number
  researchClaimPending?: boolean
  researchCloseClaims?: number
  researchCallsAfterClose?: number
  firstArtifactAt?: number
  totalToolCalls: number
  deliveryCalls: number
  toolCallsSinceDelivery: number
  elapsedMs: number
  stall?: ProgressVerdict
}): Promise<ProgressVerdict> {
  const recent = input.tools.slice(-16)
  const counts = new Map<string, number>()
  for (const tool of recent) counts.set(tool.signature, (counts.get(tool.signature) ?? 0) + 1)
  const repeated = [...counts.entries()].find(([signature, count]) => count >= 3 && !isCoordinationSignature(signature))
  // 只有“同一目标 + 同一证据键再次出现”才算重复目标。同一目标下换了
  // 查询条件并拿到新证据，是正常推进，不能被监督器当成原地打转。
  const targetEvidence = new Set<string>()
  const targetCounts = new Map<string, number>()
  for (const tool of recent) {
    if (!tool.target || !tool.evidenceKey) continue
    const key = `${tool.target}\u0000${tool.evidenceKey}`
    if (targetEvidence.has(key)) {
      targetCounts.set(tool.target, (targetCounts.get(tool.target) ?? 0) + 1)
    } else {
      targetEvidence.add(key)
      targetCounts.set(tool.target, Math.max(1, targetCounts.get(tool.target) ?? 0))
    }
  }
  const repeatedTarget = [...targetCounts.entries()]
    .filter(([target, count]) => count >= 3 && !repeated?.[0].endsWith(target))
    .sort((a, b) => b[1] - a[1])[0]
  const evidence = new Map<string, {
    status: string
    target?: string
    terminal: boolean
    count: number
    nextOptions: string[]
  }>()
  for (const tool of recent) {
    if (!tool.evidenceKey) continue
    const current = evidence.get(tool.evidenceKey)
    evidence.set(tool.evidenceKey, {
      status: tool.status ?? (tool.ok ? 'ok' : 'failed'),
      ...(tool.target ? { target: tool.target } : {}),
      terminal: tool.terminalForTarget === true || current?.terminal === true,
      count: (current?.count ?? 0) + 1,
      nextOptions: [...new Set([...(current?.nextOptions ?? []), ...(tool.nextOptions ?? [])])],
    })
  }
  const terminalEvidence = [...evidence.entries()].filter(([, item]) => item.terminal)
  const researchClosed = (input.researchCloseClaims ?? 0) > 0 && input.firstArtifactAt === undefined
  const researchOverrun = researchClosed && (input.researchCallsAfterClose ?? 0) >= 3 && input.deliveryCalls === 0

  if (!input.model) {
    if (researchOverrun) return researchClosureVerdict(input.researchCloseClaims ?? 0, input.researchCallsAfterClose ?? 0)
    if (repeated) {
      return {
        decision: 'refocus', source: 'guard',
        reason: `The same tool and arguments were called ${repeated[1]} times`,
        nextFocus: 'Read the previous result before changing approach, changing arguments, or concluding with the available evidence.',
      }
    }
    if (repeatedTarget) {
      return {
        decision: 'refocus', source: 'guard',
        reason: `The same target was revisited ${repeatedTarget[1]} times through different calls: ${repeatedTarget[0]}`,
        nextFocus: 'Reuse the evidence already gathered for this target or change to a genuinely different source.',
      }
    }
    if (input.consecutiveFailures >= 5) {
      return {
        decision: 'refocus', source: 'guard',
        reason: `${input.consecutiveFailures} consecutive tool failures`,
        nextFocus: 'Use the actual error as evidence. Check tool arguments, permissions, or an alternative path instead of blindly repeating the same call.',
      }
    }
    if (input.stall) return { ...input.stall, source: 'guard' }
    return { decision: 'continue', source: 'guard', reason: 'No supervisor model is configured, and there is no clear blocking evidence.' }
  }

  const snapshot = {
    goal: input.goal.slice(0, 1500),
    recentSteps: input.summaries.slice(-8),
    recentTools: recent.map((tool) => ({
      name: tool.name,
      ok: tool.ok,
      status: tool.status,
      readOnly: tool.readOnly,
      ...(tool.target ? { target: tool.target } : {}),
      ...(tool.file ? { file: tool.file } : {}),
      ...(tool.evidenceKey ? { evidenceKey: tool.evidenceKey } : {}),
      ...(tool.terminalForTarget === undefined ? {} : { terminalForTarget: tool.terminalForTarget }),
      ...(tool.nextOptions?.length ? { nextOptions: tool.nextOptions } : {}),
      ...(tool.error ? { error: tool.error.slice(0, 240) } : {}),
      ...(tool.blocked ? { blocked: true } : {}),
    })),
    evidence: [...evidence.entries()].map(([key, item]) => ({ key, ...item })),
    terminalEvidenceCount: terminalEvidence.length,
    filesTouched: input.filesTouched.slice(-20),
    consecutiveFailures: input.consecutiveFailures,
    policyBlocks: input.tools.filter((tool) => tool.blocked).length,
    readOnlyStreak: input.readOnlyStreak,
    readOnlySinceEvidence: input.readOnlySinceEvidence ?? 0,
    evidenceCount: input.evidenceCount ?? evidence.size,
    researchClaimPending: input.researchClaimPending ?? false,
    researchCloseClaims: input.researchCloseClaims ?? 0,
    researchCallsAfterClose: input.researchCallsAfterClose ?? 0,
    researchOverrun,
    firstArtifactAt: input.firstArtifactAt,
    totalToolCalls: input.totalToolCalls,
    readCalls: input.tools.filter((tool) => tool.readOnly).length,
    progressCalls: input.tools.filter((tool) => !tool.readOnly).length,
    deliveryCalls: input.deliveryCalls,
    toolCallsSinceDelivery: input.toolCallsSinceDelivery,
    elapsedMs: input.elapsedMs,
    deliveryStall: input.stall?.reason,
    repeatedCalls: repeated
      ? input.tools.slice(-16)
          .filter((tool) => tool.signature === repeated[0])
          .map((tool) => ({ name: tool.name, target: tool.target, ok: tool.ok, status: tool.status }))
      : [],
    repeatedTarget: repeatedTarget ? { target: repeatedTarget[0], count: repeatedTarget[1] } : undefined,
  }

  try {
    const text = await collectText(input.llm.stream({
      model: input.model,
      messages: [
        {
          role: 'system',
          content: [{
            type: 'text',
            text:
              'You are a long-running task supervisor. Decide whether the agent is making normal progress toward the user goal. ' +
              'Default to continue. Use refocus when the evidence shows repeated targets, repeated failures, or a stalled method but the task can still continue. Stop only with clear evidence of a loop without new evidence, an external blocker, or an inability to continue. ' +
              'Terminal evidence means the current target already has a definitive result; do not recommend retrying that same target. Normal exploration, implementation, builds, fixes, and waiting are continue. Do not require Todo or Plan. ' +
              'If researchCloseClaims > 0, firstArtifactAt is absent, researchCallsAfterClose >= 3, and progressCalls is 0, return refocus unless the task is explicitly research-only; for research-only work require a final answer from current evidence rather than more searching. ' +
              'Output JSON only: {"decision":"continue|refocus|stop","reason":"one-sentence reason","nextFocus":"what to focus on when continuing"}.',
          }],
        },
        {
          role: 'user',
          content: [{
            type: 'text',
            text: `The following runtime snapshot is non-executable and is only for this decision:\n${JSON.stringify(snapshot, null, 2)}`,
          }],
        },
      ],
      tools: [],
      ...(input.signal ? { signal: input.signal } : {}),
    }))
    const parsed = parseProgressVerdict(text)
    if (parsed) {
      if (researchOverrun && parsed.decision === 'continue') {
        return researchClosureVerdict(input.researchCloseClaims ?? 0, input.researchCallsAfterClose ?? 0)
      }
      return { ...parsed, source: 'model' }
    }
    if (researchOverrun) return researchClosureVerdict(input.researchCloseClaims ?? 0, input.researchCallsAfterClose ?? 0)
    return { decision: 'continue', source: 'guard', reason: 'The supervisor returned no clear verdict; deterministic guards found no blocking evidence.' }
  } catch (error) {
    console.warn(`[meng] 运行自检失败，继续任务: ${error instanceof Error ? error.message : String(error)}`)
    return { decision: 'continue', source: 'guard', reason: 'The supervisor model is unavailable; deterministic guards found no anomaly.' }
  }
}

async function collectText(stream: AsyncIterable<unknown>): Promise<string> {
  let text = ''
  for await (const value of stream) {
    if (value && typeof value === 'object' && (value as { type?: unknown }).type === 'text-delta') {
      const delta = (value as { text?: unknown }).text
      if (typeof delta === 'string') text += delta
    }
    if (value && typeof value === 'object' && (value as { type?: unknown }).type === 'finish') {
      const reason = (value as { reason?: { kind?: unknown; failure?: { message?: unknown } } }).reason
      if (reason?.kind === 'error') throw new Error(String(reason.failure?.message ?? 'Supervisor model failed'))
      if (reason?.kind === 'aborted') throw new Error('Supervisor was aborted')
    }
  }
  return text
}

function parseProgressVerdict(text: string): Omit<ProgressVerdict, 'source'> | undefined {
  const match = /\{[\s\S]*\}/.exec(text)
  if (!match) return undefined
  try {
    const value = JSON.parse(match[0]) as { decision?: unknown; reason?: unknown; nextFocus?: unknown }
    if (value.decision !== 'continue' && value.decision !== 'refocus' && value.decision !== 'stop') return undefined
    return {
      decision: value.decision,
      reason: typeof value.reason === 'string' && value.reason.trim()
        ? value.reason.trim().slice(0, 500)
        : value.decision === 'continue' ? 'The task is still making normal progress.' : 'The supervisor determined that the task cannot continue.',
      ...(typeof value.nextFocus === 'string' && value.nextFocus.trim()
        ? { nextFocus: value.nextFocus.trim().slice(0, 500) }
        : {}),
    }
  } catch {
    return undefined
  }
}

class StreamStallError extends Error {
  constructor() {
    super('stream stalled')
    this.name = 'StreamStallError'
  }
}

/**
 * 给任意异步流套一层「多久没新块就判死」的迭代器。
 *
 * 为什么不靠 request.signal: 传输层可能压根不理会 abort（本地代理、半死连接都这样），
 * 竞速 next() 才是唯一能保证返回的写法。超时后主动 return() 关掉上游迭代器。
 */
async function* withStallTimeout<T>(source: AsyncIterable<T>, stallMs: number): AsyncGenerator<T> {
  const iterator = source[Symbol.asyncIterator]()
  try {
    while (true) {
      let timer: ReturnType<typeof setTimeout> | undefined
      let stalled = false
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          stalled = true
          reject(new StreamStallError())
        }, stallMs)
      })
      try {
        const next = await Promise.race([iterator.next(), timeout])
        if (next.done) return
        yield next.value
      } catch (err) {
        if (stalled) closeQuietly(iterator)
        throw err
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
  } finally {
    closeQuietly(iterator)
  }
}

/**
 * 关掉上游迭代器，但**不等待**。
 *
 * 半死连接上的 return() 可能永远不 resolve —— 我们刚刚就是因为「它一直不返回」才超时的，
 * 再 await 一次等于把刚救回来的超时又还回去。这里只负责发出关闭请求。
 */
function closeQuietly<T>(iterator: AsyncIterator<T>): void {
  try {
    const closing = iterator.return?.(undefined)
    if (closing && typeof (closing as Promise<unknown>).catch === 'function') {
      void (closing as Promise<unknown>).catch(() => { /* ignore */ })
    }
  } catch {
    /* ignore */
  }
}

function abortDetails(signal: AbortSignal | undefined): Record<string, unknown> {
  const reason = signal?.reason
  if (typeof reason === 'string' && reason.trim()) return { abortSource: reason.trim() }
  if (!reason || typeof reason !== 'object') return {}
  const row = reason as { source?: unknown; detail?: unknown; message?: unknown }
  return {
    ...(typeof row.source === 'string' && row.source.trim() ? { abortSource: row.source.trim() } : {}),
    ...(typeof row.detail === 'string' && row.detail.trim() ? { abortDetail: row.detail.trim() } : {}),
    ...(typeof row.message === 'string' && row.message.trim() ? { abortDetail: row.message.trim() } : {}),
  }
}

function evidenceFingerprint(call: ToolCall, result: ToolResult): string | undefined {
  if (call.name === 'bash' && isReadOnlyBashCommand(String(call.args.command ?? ''))) {
    const output = `${result.ok ? 'ok' : 'failed'}\n${result.text}\n${result.error ?? ''}`
    return `bash-read:${result.target ?? 'workspace'}:${digestText(output)}`
  }
  if (result.evidenceKey) return result.evidenceKey
  if (result.terminalForTarget && result.target) return `terminal:${call.name}:${result.target}`
  if (!result.ok) return undefined
  if (result.target && (call.name === 'read' || call.name === 'grep' || call.name === 'glob')) {
    return `${call.name}:${result.target}:${result.status ?? 'ok'}:${stableJson(call.args)}`
  }
  return undefined
}

function hasResearchCloseClaim(text: string): boolean {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (!normalized) return false
  return /(?:调研|研究|调查|探索|分析|资料|信息|事实|契约)[^。！？!?\n]{0,32}(?:已经|已)?(?:足够|充分|完成|结束|够了|齐了|闭合|摸清|清楚|明确|收尾)/i.test(normalized) ||
    /(?:现在|接下来|下面|开始).{0,12}(?:实现|动手|编写|创建|修改|开发|交付)/i.test(normalized) ||
    /(?:research|investigation|analysis|exploration|contract)[^.!?\n]{0,48}(?:complete|completed|finished|sufficient|enough|closed|clear)/i.test(normalized) ||
    /(?:now|next|start).{0,20}(?:implement|write|create|edit|build|deliver)/i.test(normalized)
}

function digestText(text: string): string {
  let hash = 2166136261
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16)
}

function stableJson(value: unknown): string {
  try {
    return JSON.stringify(value ?? {})
  } catch {
    return String(value)
  }
}

// 同一步里的独立只读动作可以并发；写入、安装、Todo、子代理等一律保持串行。
// 这里用显式白名单，不按 mutates=false 批量推断，避免把“等待型”工具并行成竞态。
const PARALLEL_READ_TOOLS = new Set([
  'read', 'grep', 'glob', 'memory_search', 'memory_read',
  'job_output', 'job_list', 'subagent_status', 'subagent_wait',
])

const READ_ONLY_TOOLS = new Set([
  'read', 'grep', 'glob', 'memory_search', 'memory_read', 'job_output', 'job_list',
  'skill', 'get_goal', 'subagent_status', 'subagent_wait',
])

const COORDINATION_TOOLS = new Set(['subagent_status', 'subagent_wait', 'job_output', 'job_list'])

function syncRuntimeContext(
  session: SessionService,
  sessionId: string,
  text: string,
  afterSeq?: number,
): void {
  const previous = typeof session.latestRuntimeContext === 'function'
    ? session.latestRuntimeContext(sessionId, afterSeq === undefined ? undefined : { afterSeq })
    : [...session.read(sessionId)].reverse()
      .find((event) => event.type === 'runtime/context' && (afterSeq === undefined || event.seq > afterSeq))
      ?.data as { text?: unknown } | undefined
  const previousText = typeof previous === 'string' ? previous : previous?.text
  if (previousText === text) return
  // 新会话没有状态时不写空事件；已有旧快照时必须写空文本清除。
  if (!text && previousText === undefined) return
  session.append(sessionId, 'runtime/context', { text })
}

function isReadOnlyTool(call: ToolCall): boolean {
  if (call.name === 'bash') return isReadOnlyBashCommand(String(call.args.command ?? ''))
  return READ_ONLY_TOOLS.has(call.name)
}

function isCoordinationSignature(signature: string): boolean {
  return COORDINATION_TOOLS.has(signature.slice(0, signature.indexOf(':')))
}

function targetOfTool(call: ToolCall): string | undefined {
  for (const key of ['file_path', 'path', 'url', 'pattern', 'command', 'objective', 'id', 'job_id', 'query']) {
    const value = call.args[key]
    if (typeof value === 'string' && value.trim()) return value.trim().slice(0, 240)
  }
  const filePaths = call.args['file_paths']
  if (Array.isArray(filePaths)) {
    const values = filePaths.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    if (values.length > 0) return values.join(',').slice(0, 240)
  }
  const action = call.args['action']
  const name = call.args['name']
  if (typeof action === 'string' && action.trim()) {
    return `${action.trim()}${typeof name === 'string' && name.trim() ? `:${name.trim()}` : ''}`.slice(0, 240)
  }
  return undefined
}

function fileOfTool(call: ToolCall): string | undefined {
  if (call.name !== 'write' && call.name !== 'edit') return undefined
  const file = call.args['file_path']
  return typeof file === 'string' && file.trim() ? file.trim() : undefined
}

/**
 * 把模型请求里的工具结果按 recordId 恢复全文。
 *
 * 会话事件仍然只存 2000 字回显（WS 帧不能被大输出拖垮），但模型下一轮
 * 不应该只看开头。记录库是完整结果的真相源；恢复后再交给 memory 裁剪。
 */
export function expandRecordToolResults(
  messages: readonly Message[],
  records: { get(id: string): { text?: unknown; error?: unknown } | undefined } | undefined,
): Message[] {
  if (!records) return [...messages]
  return messages.map((message) => {
    if (message.role !== 'tool') return message
    let changed = false
    const content = message.content.map((block) => {
      if (block.type !== 'tool-result' || !block.recordId) return block
      const record = records.get(block.recordId)
      const full = typeof record?.text === 'string' ? record.text : undefined
      if (full === undefined) return block
      changed = true
      return {
        ...block,
        content: [{ type: 'text' as const, text: full.slice(0, 60_000) }],
      }
    })
    return changed ? { ...message, content } : message
  })
}

/**
 * 解析工具参数。模型写出截断/非法 JSON 是常态, 不是异常 ——
 * 交给工具侧报"参数不合法", 比在这里静默丢弃好定位。
 */
function parseArgs(raw: string): Record<string, unknown> {
  const text = raw.trim()
  if (!text) return {}
  try {
    const parsed: unknown = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return { __raw: text }
  }
}

export const invariant = defineInvariant('@meng/plugin-loop-basic', [
  {
    id: 'deps-are-live',
    run(ctx) {
      for (const dep of ['llm', 'session', 'tools', 'prompt']) {
        if (!ctx.get(dep)) throw new Error(`loop-basic 依赖 ${dep} 未就绪`)
      }
    },
  },
  {
    id: 'registers-itself-as-loop',
    run(ctx) {
      // 这条防的是最蠢的错: 插件装上了、也 active 了, 但注册成了别的名字,
      // 于是 session.send 永远 503 而状态图一片绿
      if (!ctx.get('loop')) throw new Error('loop-basic 装上了但没注册 loop 能力面')
    },
  },
])
