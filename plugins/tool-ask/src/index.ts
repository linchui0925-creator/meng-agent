/**
 * @meng/plugin-tool-ask —— ask_user_question, 对位 dsh-tool-ask-user。
 *
 * 模型中途需要人给信息时用它: 问一句, 挂起等回答, 回答作为工具结果回到上下文。
 * 真活在 @meng/questions seam 里 —— 这里只是薄壳:
 * schema + 把 call.sessionId 透传给 seam (事件归属, 靠 handler 第三参)。
 *
 * 为什么这个工具格外重要: 没有 it, agent 遇到"信息不足只能猜"的场景
 * 只能瞎编。Python 版的"追问"是前端拦截用户输入硬做的, 和工具循环完全脱节;
 * 这里追问就是一次普通的工具调用, 重放/审计/压缩全都免费获得。
 */

import { defineInvariant, type Ctx, type Disposer } from '@meng/core'
import type { QuestionChoice, QuestionsService } from '@meng/questions'
import type { ToolDef, ToolResult, ToolService } from '@meng/tools'

export const name = 'meng-plugin-tool-ask'
export const inject = ['tools', 'questions']

export function apply(ctx: Ctx): Disposer {
  const tools = ctx.get<ToolService>('tools')
  if (!tools) throw new Error('能力面 tools 未装载')
  const questions = ctx.get<QuestionsService>('questions')
  if (!questions) throw new Error('能力面 questions 未装载')

  const def: ToolDef = {
    name: 'ask_user_question',
    scope: {
      target: 'state',
      access: ['read'],
      effect: 'none',
      resultKind: 'answer',
      useFor: ['Ask the user for a decision or information that only the user can provide.'],
      notFor: ['Do not ask when the workspace or tools can answer the question directly.'],
    },
    description:
      'Ask the user a question and wait for the answer. Use it when the decision belongs to the user or missing information blocks progress. Provide choices when there is a small set of valid options.',
    parameters: {
      type: 'object',
      properties: {
        question: { type: 'string', description: 'A specific question about one decision.' },
        choices: {
          type: 'array',
          description: 'Optional choices, usually 2-4. Omit to allow free-form input.',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string', description: 'Stable choice id returned in the answer.' },
              label: { type: 'string', description: 'User-facing choice label.' },
              description: { type: 'string', description: 'Optional explanation of the choice.' },
            },
            required: ['key', 'label'],
          },
        },
      },
      required: ['question'],
    },

    async handler(args, _ctx, call) {
      const question = String(args.question ?? '').trim()
      if (!question) {
        return { ok: false, text: '', error: '缺参数 question', status: 'needs-user', target: 'question' }
      }

      const rawChoices = Array.isArray(args.choices) ? args.choices : []
      const choices: QuestionChoice[] = []
      for (const item of rawChoices) {
        if (!item || typeof item !== 'object') continue
        const c = item as { key?: unknown; label?: unknown; description?: unknown }
        const key = String(c.key ?? '').trim()
        const label = String(c.label ?? '').trim()
        if (key && label) {
          choices.push({ key, label, ...(c.description ? { description: String(c.description) } : {}) })
        }
      }

      const resolution = await questions.ask({
        kind: 'info',
        title: question,
        ...(choices.length ? { choices } : {}),
        toolName: 'ask_user_question',
        callId: call?.id,
        sessionId: call?.sessionId,
        runId: call?.runId,
        signal: call?.signal,
      })

      if (resolution.outcome === 'timeout') {
        return {
          ok: false, text: '', error: '提问超时, 用户没有回答 —— 按自己的最佳判断继续, 并说明这是未确认的',
          status: 'needs-user', target: question,
          nextOptions: ['Continue with the best available assumption and state that it is unconfirmed.'],
        }
      }
      if (resolution.outcome === 'aborted') {
        return { ok: false, text: '', error: '轮次已被用户中止', status: 'failed', target: question, terminalForTarget: true }
      }
      if (resolution.outcome === 'failed') {
        // 失败不是用户答案。用 JSON 把原因直接交给模型，方便它重问或降级处理。
        return {
          ok: false,
          text: '',
          error: JSON.stringify({ ok: false, error: resolution.error ?? '用户回答提交失败' }),
          status: 'failed', target: question,
          nextOptions: ['Retry the question or continue with a clearly stated assumption.'],
        }
      }
      if (resolution.answer === undefined) {
        return {
          ok: false, text: '', error: `用户未给出回答 (${resolution.outcome})`,
          status: 'needs-user', target: question,
        }
      }
      // 把 key 翻译回 label, 模型看到的回答和用户看到的选择是同一份语言
      const picked = choices.find((c) => c.key === resolution.answer)
      const text = picked
        ? `用户选择了: ${picked.label}${picked.description ? ` (${picked.description})` : ''}`
        : `用户回答: ${resolution.answer}`
      return { ok: true, text: resolution.note ? `${text}\n附注: ${resolution.note}` : text }
    },
  }

  const off = ctx.effect(() => tools.register(def))
  return () => {
    off()
  }
}

export const invariant = defineInvariant('@meng/plugin-tool-ask', [
  {
    id: 'tool-registered',
    run(ctx) {
      const tools = ctx.get<ToolService>('tools')
      if (!tools) throw new Error('能力面 tools 未装载')
      if (!tools.list().some((t) => t.name === 'ask_user_question')) {
        throw new Error('ask_user_question 工具未注册')
      }
    },
  },
])
