import type { Ctx, Disposer } from '@meng/core'
import type { PromptService } from '@meng/prompt'
import { hasValidationAfterLastWrite, snapshotCurrentRun } from '@meng/run-state'
import type { SessionEvent, SessionService } from '@meng/session'

export const name = 'meng-plugin-completion-gate'
export const inject = ['session', 'prompt']

/**
 * 完成状态只作为提醒进入上下文，不拦截工具、不重试模型，也不制造硬失败。
 */
export function renderCompletionAdvisory(events: readonly SessionEvent[]): string {
  const snapshot = snapshotCurrentRun(events)
  if (!snapshot || snapshot.modifiedFiles.length === 0 || hasValidationAfterLastWrite(snapshot)) return ''
  return [
    '<completion-advisory>',
    `changed_without_validation: ${snapshot.modifiedFiles.join(', ')}`,
    'If you report completion, run a relevant check or state which result remains unverified.',
    '</completion-advisory>',
  ].join('\n')
}

export function apply(ctx: Ctx): Disposer {
  const session = ctx.get<SessionService>('session')
  const prompt = ctx.get<PromptService>('prompt')
  if (!session || !prompt) throw new Error('completion-gate 需要 session / prompt')
  // memory 统一投影 <runtime-state>；本插件只作为未装 memory 时的兼容回退。
  if (ctx.get('memory')) return () => {}
  return prompt.runtimeSection({
    id: 'task/completion-advisory',
    order: 146,
    render: (renderCtx, input) => renderCtx.get('memory') || !input?.sessionId
      ? ''
      : renderCompletionAdvisory(session.read(input.sessionId)),
  })
}
