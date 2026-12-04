import { join, resolve } from 'node:path'

import { defineInvariant, type Ctx } from '@meng/core'

import {
  DEFAULT_DAYS,
  DEFAULT_SEARCH_RESULTS,
  MAX_SEARCH_RESULTS,
  PLUGIN_ID,
  assertWritable,
  createStore,
  type Note,
  type Store,
} from './store.ts'

export const name = 'scratchpad'
export const inject = ['tools', 'web']

interface ToolResultLike {
  ok: boolean
  text: string
  error?: string
  value?: unknown
}

interface Tools {
  register(def: {
    name: string
    group?: string
    description: string
    parameters: Record<string, unknown>
    mutates?: boolean
    parallelSafe?: boolean
    handler(args: Record<string, unknown>): Promise<ToolResultLike> | ToolResultLike
  }): () => void
  list(): Array<{ name: string }>
}

interface Web {
  op(name: string, handler: (payload: Record<string, unknown>) => unknown): () => void
  ops(): string[]
}

interface Config {
  /** 数据根目录，缺省用 MENG_DATA_DIR。 */
  dir?: string
}

const GROUP = 'scratchpad'
const TOOL_NAMES = ['scratchpad_search', 'scratchpad_read'] as const
const OP_NAMES = ['scratchpad.list', 'scratchpad.add', 'scratchpad.search', 'scratchpad.remove'] as const

/** apply 里解析出来的目录，留给 invariant 用（invariant 只拿得到 ctx）。 */
let activeDir: string | undefined

function message(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

function fail(reason: unknown): { ok: false; error: string } {
  return { ok: false, error: message(reason) }
}

function numberOr(raw: unknown, fallback: number): number {
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback
}

/** 续行缩进两格，模型读起来仍然是"一条一行"。 */
function renderNotes(notes: Note[], withDate: boolean): string {
  return notes
    .map((note) => {
      const head = withDate ? `${note.date} ${note.time}` : note.time
      return `- ${head} ${note.text.split('\n').join('\n  ')}`
    })
    .join('\n')
}

async function searchTool(store: Store, args: Record<string, unknown>): Promise<ToolResultLike> {
  try {
    const query = String(args.query ?? '').trim()
    const notes = await store.search(args.query, numberOr(args.limit, DEFAULT_SEARCH_RESULTS))
    const text = notes.length === 0
      ? `没有找到包含「${query}」的随手记。`
      : `「${query}」找到 ${notes.length} 条随手记（最新在前）：\n${renderNotes(notes, true)}`
    return { ok: true, text, value: { notes } }
  } catch (reason) {
    return { ok: false, text: '', error: message(reason) }
  }
}

async function readTool(store: Store, args: Record<string, unknown>): Promise<ToolResultLike> {
  try {
    const date = typeof args.date === 'string' && args.date.trim() !== '' ? args.date.trim() : undefined
    const day = await store.read(date)
    if (!day) return { ok: true, text: `还没有任何随手记（目录：${store.dir}）。`, value: { date: null, notes: [] } }
    if (day.notes.length > 0) {
      return {
        ok: true,
        text: `${day.date} 共 ${day.notes.length} 条随手记（按时间正序）：\n${renderNotes(day.notes, false)}`,
        value: { date: day.date, notes: day.notes },
      }
    }
    const others = (await store.dates()).slice(0, 10)
    const hint = others.length > 0 ? `有随手记的日期：${others.join('、')}` : '目前一篇都没有。'
    return { ok: true, text: `${day.date} 没有随手记。${hint}`, value: { date: day.date, notes: [] } }
  } catch (reason) {
    return { ok: false, text: '', error: message(reason) }
  }
}

export function apply(ctx: Ctx, config: Config = {}): void {
  const tools = ctx.get<Tools>('tools')
  const web = ctx.get<Web>('web')
  if (!tools) throw new Error('scratchpad 需要 tools 能力面')
  if (!web) throw new Error('scratchpad 需要 web 能力面')

  const store = createStore(config.dir ?? process.env['MENG_DATA_DIR'] ?? '.meng')
  activeDir = store.dir

  // ── 给模型的两个只读工具：页面上的读写走下面的网页 op ──
  ctx.effect(() => tools.register({
    name: 'scratchpad_search',
    group: GROUP,
    description: '搜索用户在「随手记」里记下的内容（按日期存的灵感、待办、片段）。用户说"我之前记过…""上次那个想法""翻翻我的随手记"时用它。只读，不修改任何东西。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要搜的关键词，忽略大小写' },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SEARCH_RESULTS,
          description: `最多返回几条，默认 ${DEFAULT_SEARCH_RESULTS}`,
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    parallelSafe: true,
    handler: (args) => searchTool(store, args),
  }))

  ctx.effect(() => tools.register({
    name: 'scratchpad_read',
    group: GROUP,
    description: '读取用户某一天的全部随手记（按时间正序）。不给日期就取最近有笔记的一天；想找具体内容先用 scratchpad_search。只读。',
    parameters: {
      type: 'object',
      properties: {
        date: { type: 'string', description: '日期，YYYY-MM-DD；省略则取最近有笔记的一天' },
      },
      additionalProperties: false,
    },
    parallelSafe: true,
    handler: (args) => readTool(store, args),
  }))

  // ── 页面用的网页 op ──
  ctx.effect(() => web.op('scratchpad.list', async (payload) => {
    try {
      return { ok: true, notes: await store.list(numberOr(payload.days, DEFAULT_DAYS)) }
    } catch (reason) {
      return fail(reason)
    }
  }))

  ctx.effect(() => web.op('scratchpad.add', async (payload) => {
    try {
      return { ok: true, note: await store.add(payload.text) }
    } catch (reason) {
      return fail(reason)
    }
  }))

  ctx.effect(() => web.op('scratchpad.search', async (payload) => {
    try {
      return { ok: true, notes: await store.search(payload.query, numberOr(payload.limit, DEFAULT_SEARCH_RESULTS)) }
    } catch (reason) {
      return fail(reason)
    }
  }))

  ctx.effect(() => web.op('scratchpad.remove', async (payload) => {
    try {
      const id = String(payload.id ?? '')
      const expect = typeof payload.text === 'string' ? payload.text : undefined
      return { ok: true, removed: await store.remove(id, expect) }
    } catch (reason) {
      return fail(reason)
    }
  }))
}

export const invariant = defineInvariant('@meng/plugin-scratchpad', [
  {
    id: 'tools-ready',
    run(ctx) {
      const names = ctx.get<Tools>('tools')?.list().map((tool) => tool.name) ?? []
      for (const expected of TOOL_NAMES) {
        if (!names.includes(expected)) throw new Error(`工具 ${expected} 未注册`)
      }
    },
  },
  {
    id: 'ops-ready',
    run(ctx) {
      const ops = ctx.get<Web>('web')?.ops() ?? []
      for (const expected of OP_NAMES) {
        if (!ops.includes(expected)) throw new Error(`网页操作 ${expected} 未注册`)
      }
    },
  },
  {
    id: 'data-dir-writable',
    async run() {
      const dir = activeDir ?? join(resolve(process.env['MENG_DATA_DIR'] ?? '.meng'), PLUGIN_ID)
      await assertWritable(dir)
    },
  },
])
