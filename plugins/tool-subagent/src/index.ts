import type { Ctx, Disposer } from '@meng/core'
import { getSubagent, type SubagentSnapshot } from '@meng/subagent'
import type { ToolService } from '@meng/tools'

export const name = 'meng-plugin-tool-subagent'
export const inject = ['tools', 'subagent']

export function apply(ctx: Ctx): Disposer {
  const tools = ctx.get<ToolService>('tools')
  const subagent = getSubagent(ctx)
  if (!tools || !subagent) throw new Error('tool-subagent 需要 tools / subagent')
  const offs: Disposer[] = []

  offs.push(tools.register({
    name: 'subagent',
    group: 'subagent',
    description:
      'Start a bounded side task in a separate child session. Return immediately with a subagent id; continue the main critical path. Use subagent_status to poll and subagent_wait only when you need to join. Explorer/Reviewer are read-only; Worker must declare write_scope.',
    parameters: {
      type: 'object',
      properties: {
        objective: { type: 'string', description: '完整目标、约束和验收标准' },
        title: { type: 'string', description: '给用户看的短标题' },
        role: { type: 'string', enum: ['explorer', 'reviewer', 'worker'], description: '缺省 explorer。explorer/reviewer 只读；worker 可写但必须给 write_scope' },
        write_scope: { type: 'array', items: { type: 'string' }, description: 'worker 可修改的路径范围，必须互不重叠' },
        model: { type: 'string', description: '可选模型；缺省沿用父会话最近模型' },
      },
      required: ['objective'],
      additionalProperties: false,
    },
    mutates: true,
    timeoutMs: 30_000,
    handler(args, _ctx, call) {
      const parentSessionId = call?.sessionId
      if (!parentSessionId) return { ok: false, text: '', error: 'subagent 需要父会话' }
      const objective = String(args.objective ?? '').trim()
      if (!objective) return { ok: false, text: '', error: 'objective 不能为空' }
      const role = args.role === 'reviewer' || args.role === 'worker' ? args.role : 'explorer'
      const writeScope = Array.isArray(args.write_scope)
        ? args.write_scope.filter((item): item is string => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
        : []
      if (role === 'worker' && writeScope.length === 0) {
        return { ok: false, text: '', error: 'worker 必须提供 write_scope，写范围不能为空' }
      }
      let run
      try {
        run = subagent.start({
          parentSessionId,
          objective,
          ...(typeof args.title === 'string' && args.title.trim() ? { title: args.title.trim() } : {}),
          role,
          ...(writeScope.length ? { writeScope } : {}),
          ...(typeof args.model === 'string' && args.model.trim() ? { model: args.model.trim() } : {}),
          ...(call?.runId ? { runId: call.runId } : {}),
          ...(call?.signal ? { signal: call.signal } : {}),
        })
      } catch (error) {
        return { ok: false, text: '', error: error instanceof Error ? error.message : String(error) }
      }
      return {
        ok: true,
        text: `Subagent started: ${run.id} (${run.sessionId}). Continue the main critical path; use subagent_status to check progress.`,
        value: {
          id: run.id,
          sessionId: run.sessionId,
          status: 'running',
          role,
          ...(writeScope.length ? { writeScope } : {}),
        },
      }
    },
  }))

  offs.push(tools.register({
    name: 'subagent_status',
    group: 'subagent',
    description: 'Check one child session or all child sessions without waiting. running is not a failure.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional subagent id. Omit to list children of the current parent session.' },
      },
      additionalProperties: false,
    },
    mutates: false,
    handler(args, _ctx, call) {
      const parentSessionId = call?.sessionId
      if (!parentSessionId) return { ok: false, text: '', error: 'subagent_status 需要父会话' }
      const id = typeof args.id === 'string' ? args.id.trim() : ''
      if (id) {
        const snapshot = subagent.status(id)
        if (!snapshot) return { ok: false, text: '', error: `子智能体不存在: ${id}` }
        return { ok: true, text: formatSnapshot(snapshot), value: snapshot }
      }
      const snapshots = subagent.list(parentSessionId).map((run) => run.snapshot())
      return {
        ok: true,
        text: snapshots.length ? snapshots.map(formatSnapshot).join('\n') : 'No child sessions.',
        value: { runs: snapshots },
      }
    },
  }))

  offs.push(tools.register({
    name: 'subagent_wait',
    group: 'subagent',
    description: 'Wait for a child session up to the given deadline. A deadline is not failure; running is returned as running.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Subagent id returned by subagent.' },
        timeout_ms: { type: 'number', description: 'Maximum wait in milliseconds; default 30000, maximum 300000.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    mutates: false,
    async handler(args, _ctx, call) {
      if (!call?.sessionId) return { ok: false, text: '', error: 'subagent_wait 需要父会话' }
      const id = String(args.id ?? '').trim()
      if (!id) return { ok: false, text: '', error: 'subagent_wait 需要 id' }
      const timeout = Number(args.timeout_ms ?? 30_000)
      if (!Number.isFinite(timeout) || timeout <= 0) return { ok: false, text: '', error: 'timeout_ms 必须是正数' }
      const snapshot = await subagent.wait(id, Math.min(Math.floor(timeout), 300_000))
      if (!snapshot) return { ok: false, text: '', error: `子智能体不存在: ${id}` }
      const text = snapshot.status === 'running'
        ? `Subagent ${id} is still running after ${Math.min(Math.floor(timeout), 300_000)}ms. Continue the main path or poll again.`
        : formatSnapshot(snapshot)
      return { ok: true, text, value: snapshot }
    },
  }))

  offs.push(ctx.get<{ section(section: { id: string; order: number; render: () => string }): Disposer }>('prompt')?.section({
    id: 'tool/subagent',
    order: 128,
    render: () => [
      'Start a child only for a bounded side task with a non-overlapping write scope.',
      'After starting, continue the main critical path immediately. Do not wait for the child by default.',
      'Poll with subagent_status at phase boundaries. Use subagent_wait only when you need to merge the result.',
      'A running child is not a failure. Only repeated calls, no progress, an explicit error, or cancellation should trigger intervention.',
      'A child completion is delivered as a parent-session notification. Do not repeat work the child completed.',
    ].join('\n'),
  }) ?? (() => undefined))

  return () => {
    for (const off of offs.reverse()) off()
  }
}


function formatSnapshot(snapshot: SubagentSnapshot): string {
  const target = snapshot.writeScope?.length ? ` scope=${snapshot.writeScope.join(',')}` : ''
  const last = snapshot.lastTool ? ` lastTool=${snapshot.lastTool}` : ''
  const summary = snapshot.summary ? `\n${snapshot.summary}` : ''
  const error = snapshot.error ? ` error=${snapshot.error}` : ''
  return `subagent ${snapshot.id} status=${snapshot.status} settled=${snapshot.settled} toolCalls=${snapshot.toolCalls}${target}${last}${error}${summary}`
}
