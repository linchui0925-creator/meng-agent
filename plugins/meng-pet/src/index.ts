/**
 * meng-pet 的后端入口。
 *
 * 它做两件事:
 *   1. 注册 `meng-pet_say` 工具 —— 让模型能叫小梦说一句话。
 *   2. 注册一段 prompt —— 让模型知道「桌宠存在」这件事, 以及什么时候该让她说话。
 *
 * **为什么工具的结果就是台词本身**: 前端订阅 `tool/completed`, 取 `result` 当气泡文字。
 * 工具结果会进对话历史, 所以台词同时也会被模型看见 —— 这正好,
 * 「小梦说了什么」本身就是对话的一部分, 不该是模型看不见的旁白。
 *
 * 刻意**不做**的事: 不注册自定义下行事件类型。下行事件是闭集 (docs/06 §2),
 * 插件发明新 type 的话前端会直接丢弃, 那样插件自己发的事件永远是静默失效。
 */

import { readFileSync } from 'node:fs'

import { defineInvariant, type Ctx } from '@meng/core'

export const name = 'meng-pet'
export const inject = ['tools']

/** 工具名。前端认这个名字过滤事件 —— 两边必须一致, 所以定义在一处, 前端照抄。 */
export const TOOL_NAME = 'meng-pet_say'

/**
 * 工具能力面。
 *
 * **刻意只声明用到的那几个方法** —— 后端插件不该 import 宿主包的类型,
 * 那是把「结构兼容」变成「版本耦合」(宿主自己的 @meng/tools 也是这么做的:
 * 审批能力面那边写的是结构类型, 不 import @meng/questions)。
 */
interface Tools {
  register(def: {
    name: string
    group?: string
    description: string
    parameters: Record<string, unknown>
    mutates?: boolean
    scope?: {
      target: 'workspace' | 'file' | 'external' | 'process' | 'plugin' | 'memory' | 'skill' | 'state'
      access: Array<'read' | 'write' | 'execute' | 'network'>
      effect: 'none' | 'local' | 'remote' | 'profile'
      resultKind:
        | 'answer' | 'evidence' | 'file' | 'build' | 'install' | 'state' | 'process' | 'plugin'
      useFor: string[]
      notFor?: string[]
    }
    handler(args: Record<string, unknown>): { ok: boolean; text: string }
  }): () => void
  /**
   * 列出**已注册**的工具。
   *
   * 注意与 `active()` 的区别: active 会按设置页里「关掉的工具组」过滤,
   * list 不会。所以自检要用 list —— 用户关掉 `meng-pet` 组时, 工具仍然注册着,
   * 那不是插件坏了。
   *
   * 也正因为 `active()` 会被过滤, **不要用 active 做自检**。
   */
  list(): Array<{ name: string }>
}

/**
 * prompt 能力面。
 *
 * 只声明用到的 `section` —— 段注册返回撤销函数, 卸载时随 ctx 一起回收。
 */
interface PromptService {
  section(section: {
    id: string
    order: number
    render(ctx: Ctx, input?: unknown): string | Promise<string>
  }): () => void
}

/**
 * 台词长度上限。
 *
 * 气泡是要给人读的, 不是给模型看的存储位。上限 120 字, 超出就截。
 */
const MAX_TEXT = 120

/**
 * 收一收台词。
 *
 * 换行压成空格 —— 气泡是单行块, 换行会把排版撑乱。
 */
export function normalizeLine(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT)
}

export function apply(ctx: Ctx): void {
  const tools = ctx.get<Tools>('tools')
  if (!tools) throw new Error('需要 tools 能力面')

  ctx.effect(() =>
    tools.register({
      name: TOOL_NAME,
      group: 'meng-pet',
      description:
        '让桌宠小梦说一句话。台词会显示在她嘴边的气泡里, 同时进入对话历史。' +
        '适合在收尾、汇报结果、或需要一句提醒时使用。',
      parameters: {
        type: 'object',
        properties: {
          text: {
            type: 'string',
            description: `要说的话, 最多 ${MAX_TEXT} 字。写成一句自然的短句, 不要加引号。`,
          },
        },
        required: ['text'],
        additionalProperties: false,
      },
      // 只说话, 不改任何状态 —— 声明 mutates: false, 于是它不进审批队列。
      mutates: false,
      /**
       * 显式 scope。
       *
       * 不写的话会落到按组名推断的默认分支 (target=workspace, resultKind=evidence) ——
       * 那是「读工作区」的意思, 和「说一句话」不是一回事。
       * 路由据此选起始能力面, 审批据此判副作用, 界面据此分组, 所以这里得写准:
       * 它动的是界面状态 (state), 只读不写, 产出是一条给用户看的回答。
       */
      scope: {
        target: 'state',
        access: ['read'],
        effect: 'none',
        resultKind: 'answer',
        useFor: ['Show a short line of dialogue in the desktop pet bubble.'],
        notFor: ['Do not use this tool to perform work; it only makes the pet speak.'],
      },
      handler: (args) => {
        const text = normalizeLine(args.text)
        if (text === '') {
          return { ok: false, text: '台词是空的, 换个说法吧。' }
        }
        return { ok: true, text }
      },
    }),
  )

  /**
   * prompt 段: 让模型知道桌宠的存在。
   *
   * **懒挂载, 不写进 `inject`** —— `inject` 里的能力面缺了就判 pending,
   * 插件永远挂着而不是失败, 报错还指向「等待能力面」这种看不懂的地方。
   * 而 `prompt` 在不同部署里不一定都装 (CLI 一次性对话就没有它),
   * 所以这里等它自己出现: 出现了就挂上, 永远不出现就当没有这一段。
   *
   * 插件是装在**共享的父上下文**上的 (见 @meng/core/loader 的 mountOne),
   * 所以父级 ctx.set('prompt') 发的 `capability/registered` 能被这里收到。
   */
  /**
   * 当前挂着的那一段。
   *
   * **记的是「服务 + 撤销函数」这一对, 不是光记服务** —— 因为 prompt 能力面
   * 换了新实例时, 旧段还留在旧服务的表里, 而新服务是空表, 直接再挂一段不会撞;
   * 真正会撞的是**同一个服务**被重复通知。所以这里按服务身份判重,
   * 并且换服务时先把旧段撤掉 —— 留着两份同一个 id, 宿主会当场抛
   * 「section meng-pet/presence 重复注册」, 整个插件 apply 失败。
   */
  let attached: { service: PromptService; off: () => void } | null = null

  const attachPrompt = (prompt: PromptService): void => {
    if (attached?.service === prompt) return
    attached?.off()

    /**
     * 段注册要进 ctx 的 disposer 栈 —— 插件卸载时这一段得跟着消失,
     * 否则它还挂在 prompt 服务的表里, 下次装载时同一个 id 会撞
     * 「重复注册」, 整个插件 apply 失败。
     */
    ctx.effect(() => {
      const off = prompt.section({
        id: 'meng-pet/presence',
        // 插件段用 100+ (0-99 是内核保留区间)
        order: 120,
        render: (_ctx, input) => {
          /**
           * **工具不可用时不提这件事。**
           *
           * 用户可以在设置页关掉 `meng-pet` 这一组工具 —— 那时模型看不到
           * `meng-pet_say`, 而这段提示还在喊「去调用 meng-pet_say」,
           * 模型就会反复尝试一个不存在的工具, 变成一轮轮的无效报错。
           *
           * availableTools 是宿主给的**本轮可见性**; 没传就说明渲染方
           * 没提供可见性信息, 那就照常提示 (与宿主 hasAvailableTool 的判据一致)。
           */
          const available = (input as { availableTools?: readonly string[] } | undefined)?.availableTools
          if (available !== undefined && !available.includes(TOOL_NAME)) return ''

          return [
            '界面上有一只叫小梦的桌宠。她住在屏幕角落, 会呼吸、会眨眼, 平时不说话。',
            `她说话的唯一方式是你调用 ${TOOL_NAME} 工具 —— 台词会出现在她嘴边的气泡里, 并进入对话历史。`,
            '什么时候用: 一轮工作做完、给出一句结论, 或想提醒用户某件事时, 让她说一句。',
            '什么时候不用: 闲聊中每轮都说话、或者只是需要一句回答 —— 那直接回复用户就好, 别用工具。',
          ].join('\n')
        },
      })
      attached = { service: prompt, off }
      return () => {
        if (attached?.off === off) attached = null
        off()
      }
    })
  }

  const existing = ctx.get<PromptService>('prompt')
  if (existing) attachPrompt(existing)
  ctx.effect(() =>
    ctx.on('capability/registered', (capability: string, value: unknown) => {
      if (capability !== 'prompt') return
      attachPrompt(value as PromptService)
    }),
  )
}

export const invariant = defineInvariant('@meng/plugin-meng-pet', [
  {
    id: 'manifest-ready',
    run() {
      const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
      if (pkg.meng?.plugin?.id !== 'meng-pet') throw new Error('插件清单不匹配')
    },
  },
  {
    id: 'say-tool-ready',
    run(ctx: Ctx) {
      const tools = ctx.get<Tools>('tools')
      if (!tools) throw new Error('能力面 tools 未注册')
      /**
       * 用 `list()` 而不是 `active()` —— active 会按设置页里「关掉的工具组」过滤,
       * 用户关掉 `meng-pet` 组时它就不在里面了, 那样自检会误判插件坏了。
       * list 报的是**注册事实**, 关不关都在。
       *
       * 也别用 `groups()`: 那是宿主内部按组归类的视图, 自检用不上,
       * 而且打包校验阶段的能力面是精简版, 没有这个方法 (会直接抛
       * "tools.groups is not a function", 把好插件判成坏的)。
       */
      if (!tools.list().some((tool) => tool.name === TOOL_NAME)) {
        throw new Error(`工具 ${TOOL_NAME} 未注册`)
      }
    },
  },
])
