import { defineInvariant, type Ctx } from '@meng/core'
import { createJsonStore, dataDir } from './store.ts'

export const name = '{{id}}'
export const inject = ['tools', 'web']

interface Tools {
  register(def: {
    name: string
    group?: string
    description: string
    parameters: Record<string, unknown>
    handler(args: Record<string, unknown>): { ok: boolean; text: string }
  }): () => void
  list(): Array<{ name: string }>
}

interface Web {
  op(name: string, handler: (payload: Record<string, unknown>) => unknown): () => void
}

/** 业务状态。换成你自己的结构; 不需要持久化就删掉 store 相关代码。 */
interface State {
  items: string[]
}

export function apply(ctx: Ctx, config: Record<string, unknown>): void {
  const tools = ctx.get<Tools>('tools')
  const web = ctx.get<Web>('web')
  if (!tools) throw new Error('需要 tools 能力面')
  if (!web) throw new Error('需要 web 能力面')

  const store = createJsonStore<State>(dataDir(config), 'state.json', () => ({ items: [] }))

  ctx.effect(() => tools.register({
    name: '{{toolName}}',
    group: '{{id}}',
    description: {{descriptionJson}},
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    handler: (args) => ({ ok: true, text: String(args.text) }),
  }))

  // UI-facing operations live here. AI tools above and browser calls below can share
  // the same service functions without importing host source.
  ctx.effect(() => web.op('{{id}}.echo', (payload) => ({
    ok: true,
    text: String(payload.text ?? ''),
  })))

  // 持久化示例: 页面读列表 / 追加一条。
  // 预期内的失败返回 { ok: false, error }, 不要 throw —— throw 会变成 HTTP 500。
  ctx.effect(() => web.op('{{id}}.list', () => ({ ok: true, items: store.read().items })))
  ctx.effect(() => web.op('{{id}}.add', (payload) => {
    const text = String(payload.text ?? '').trim()
    if (!text) return { ok: false, error: 'text is required' }
    return { ok: true, items: store.update((state) => ({ items: [...state.items, text] })).items }
  }))
}

export const invariant = defineInvariant('{{packageName}}', [{
  id: 'tool-ready',
  run(ctx) {
    const tools = ctx.get<Tools>('tools')
    if (!tools?.list().some((tool) => tool.name === '{{toolName}}')) throw new Error('示例工具未注册')
  },
}])
