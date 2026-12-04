import type { Ctx, Disposer } from '@meng/core'
import { getSubagent, type SubagentSnapshot } from '@meng/subagent'
import type { ToolService } from '@meng/tools'
import { hasAvailableTool, type PromptService } from '@meng/prompt'

export const name = 'meng-plugin-tool-subagent'
export const inject = ['tools', 'subagent', 'prompt']

export function apply(ctx: Ctx): Disposer {
  const tools = ctx.get<ToolService>('tools')
  const subagent = getSubagent(ctx)
  const prompt = ctx.get<PromptService>('prompt')
  if (!tools || !subagent) throw new Error('tool-subagent 需要 tools / subagent')
  const offs: Disposer[] = []

  offs.push(tools.register({
    name: 'subagent',
    group: 'subagent',
    description:
      'Start a child agent for a task with an independent scope and non-overlapping write range. Returns a subagent id immediately. ' +
      'The parent executes main_lane while the child runs. Use subagent_status for progress and subagent_wait when the result is required. ' +
      'explorer and reviewer are read-only; worker requires write_scope.',
    parameters: {
      type: 'object',
      properties: {
        objective: { type: 'string', description: 'Complete objective, constraints, and acceptance criteria.' },
        main_lane: { type: 'string', description: 'Non-overlapping work the parent performs while the child runs. Use "wait and verify the result" when there is no independent work.' },
        title: { type: 'string', description: 'Short user-facing title.' },
        role: { type: 'string', enum: ['explorer', 'reviewer', 'worker'], description: 'Defaults to explorer. explorer and reviewer are read-only; worker may write within write_scope.' },
        write_scope: { type: 'array', items: { type: 'string' }, description: 'Paths the worker may modify. Scopes must not overlap.' },
        model: { type: 'string', description: 'Optional model override. Defaults to the parent session model.' },
      },
      required: ['objective', 'main_lane'],
      additionalProperties: false,
    },
    mutates: true,
    timeoutMs: 30_000,
    handler(args, _ctx, call) {
      const parentSessionId = call?.sessionId
      if (!parentSessionId) return { ok: false, text: '', error: 'subagent 需要父会话' }
      const objective = String(args.objective ?? '').trim()
      if (!objective) return { ok: false, text: '', error: 'objective 不能为空' }
      const mainLane = String(args.main_lane ?? '').trim()
      if (!mainLane) return { ok: false, text: '', error: 'main_lane 不能为空：父代理必须说明子代理运行时自己做什么，不能重复子任务' }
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
          mainLane,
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
        text: `子代理已启动：${run.id} (${run.sessionId})。父代理继续 main_lane：${mainLane}。不要重复子代理目标或修改其 write_scope；用 subagent_status 查看进度。`,
        value: {
          id: run.id,
          sessionId: run.sessionId,
          status: 'running',
          role,
          mainLane,
          ...(writeScope.length ? { writeScope } : {}),
        },
      }
    },
  }))

  offs.push(tools.register({
    name: 'subagent_status',
    group: 'subagent',
    description: 'Return status for one child agent or all child agents without waiting. running means the child is still active.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Optional child agent id. Omit to list all child agents for the parent session.' },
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
    description: 'Wait for a child agent up to a timeout. A timeout returns status=running.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Child agent id returned by subagent.' },
        timeout_ms: { type: 'number', description: 'Maximum wait in milliseconds. Defaults to 30000; maximum 300000.' },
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

  if (prompt) {
    offs.push(prompt.section({
      id: 'tool/subagent',
      order: 128,
      render: (_ctx, input) => hasAvailableTool(input, ['subagent', 'subagent_status', 'subagent_wait'])
        ? [
            'subagent: run an independent side task with a non-overlapping write scope.',
            'The parent executes main_lane while the child runs and uses the child result when it completes.',
            'A running child is active, not failed; use status or wait when its result is needed.',
          ].join('\n')
        : '',
    }))
    if (!ctx.get('memory')) {
      offs.push(prompt.runtimeSection({
        id: 'runtime/subagents',
        order: 128,
        render: (renderCtx, input) => {
          if (renderCtx.get('memory')) return ''
          const active = input?.sessionId
            ? subagent.list(input.sessionId).map((run) => run.snapshot()).filter((run) => !run.settled)
            : []
          if (active.length === 0) return ''
          return [
            '<active-subagents>',
            ...active.map((run) =>
              `- ${run.id} role=${run.role ?? 'explorer'} main_lane=${(run.mainLane ?? '').replace(/\s+/g, ' ').slice(0, 160)} objective=${(run.objective ?? '').replace(/\s+/g, ' ').slice(0, 180)}`),
            'The parent is executing main_lane while these children run.',
            '</active-subagents>',
          ].join('\n')
        },
      }))
    }
  }

  return () => {
    for (const off of offs.reverse()) off()
  }
}


function formatSnapshot(snapshot: SubagentSnapshot): string {
  const target = snapshot.writeScope?.length ? ` scope=${snapshot.writeScope.join(',')}` : ''
  const lane = snapshot.mainLane ? ` mainLane=${snapshot.mainLane}` : ''
  const last = snapshot.lastTool ? ` lastTool=${snapshot.lastTool}` : ''
  const summary = snapshot.summary ? `\n${snapshot.summary}` : ''
  const error = snapshot.error ? ` error=${snapshot.error}` : ''
  return `subagent ${snapshot.id} status=${snapshot.status} settled=${snapshot.settled} toolCalls=${snapshot.toolCalls}${target}${lane}${last}${error}${summary}`
}
