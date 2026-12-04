/**
 * meng-pet 的 bundle 入口 —— 执行后**只**注册 factory, 不跑任何副作用。
 *
 * 「执行 ≠ 装载」(docs/08 §1): 上面这行代码执行时, CSS 没注入、slot 没注册、
 * transport 没订阅。全部锁在 factory 闭包里, 等 shell 调用 apply 才发生。
 *
 * ── 这个插件做了什么 ──
 *
 * 一只住在屏幕角落的小梦。她随呼吸起伏、偶尔眨眼, 被拖到哪就待在哪。
 * 她会说话, 而且**说话有两个来源**:
 *
 *   1. AI 叫她说 —— 后端注册了 `meng-pet_say` 工具, 模型调它就会把台词
 *      写进本轮的工具结果里。前端订阅 `tool/completed`, 只认自己那个工具,
 *      于是模型的话直接变成她嘴边的气泡。
 *   2. 你戳她一下 —— 本地回一句闲话, 不惊动模型, 离线也有效。
 *
 * **为什么走 `tool/completed` 而不是自定义事件**: 下行事件类型是**闭集**
 * (docs/06 §2), 插件不能发明新 type —— 前端会对未知 type 直接丢弃,
 * 那样做的话插件自己发的事件在别处永远是静默失效。`tool/completed` 已经在闭集里,
 * 语义也正好: 「某个工具做完了, 结果在这里」。
 *
 * ── 坐哪个位 ──
 *
 * `shell.overlay` —— 规范明写: 宠物、悬浮球和全局浮层用它
 * (plugins/plugin-studio/PLUGIN_SPEC.md §自由 UI 插件)。
 * 不是 `conversation.decorations`: 那个位子的位置**写死在会话区上方**,
 * 跟着内容流走, 是个装饰层, 不是宠物该待的地方。
 */

import { useCallback, useEffect, useState } from 'react'

import css from './pet.css?inline'
import { Pet, idleLine, type Speech } from './Pet.tsx'

declare const __MENG_LOADER__: {
  load(spec: { id: string; factory: () => unknown }): void
}

interface SlotRegistry {
  register(
    pluginId: string,
    reg: { name: string; component: unknown; order?: number; meta?: unknown },
  ): () => void
}

/**
 * 前端看到的 transport。
 *
 * 只需要 subscribe —— 桌宠不发命令, 只收事件。
 */
interface ClientTransport {
  subscribe(fn: (event: { type: string; payload?: unknown }) => void): () => void
}

const ID = 'meng-pet'
const TOOL = 'meng-pet_say'

/** 台词序号。同一句话连说两次也要能区分开 —— 否则第二句会被当成重复而顶掉第一句。 */
let speechSeq = 0

function nextSpeech(text: string): Speech {
  speechSeq += 1
  return { id: speechSeq, text }
}

/**
 * 桌宠的宿主组件。
 *
 * 订阅与状态都在这里 —— slot 渲染器每次渲染都新建 props, 靠 props 传状态会丢,
 * 所以状态自己攥着。
 */
function PetOverlay({ transport }: { transport?: ClientTransport }) {
  const [speech, setSpeech] = useState<Speech | null>(null)

  /** 收 AI 的台词。 */
  useEffect(() => {
    if (!transport) return
    return transport.subscribe((event) => {
      if (event.type !== 'tool/completed') return
      const payload = event.payload as { tool?: unknown; result?: unknown } | undefined
      if (payload?.tool !== TOOL) return
      const text = typeof payload.result === 'string' ? payload.result.trim() : ''
      if (text === '') return
      setSpeech(nextSpeech(text))
    })
  }, [transport])

  /** 话说过一阵就收回去, 别一直杵在脸上。 */
  useEffect(() => {
    if (!speech) return
    const timer = window.setTimeout(() => setSpeech(null), 7000)
    return () => window.clearTimeout(timer)
  }, [speech])

  const dismiss = useCallback(() => setSpeech(null), [])
  const poke = useCallback(() => setSpeech(nextSpeech(idleLine())), [])

  return <Pet speech={speech} onDismiss={dismiss} onPoke={poke} />
}

__MENG_LOADER__.load({
  id: ID,
  factory: () => ({
    /**
     * `slots` 与 `transport` 都由 web shell 提供, 三端 (web/desktop/mobile) 都有。
     *
     * 少声明一个能力面, shell 就会判 pending —— 插件永远挂着而不是失败,
     * 报错还指向「等待能力面」这种看不懂的地方。所以只声明真正用到的两个。
     */
    inject: ['slots', 'transport'],

    apply(ctx: { get(name: string): unknown }): () => void {
      const slots = ctx.get('slots') as SlotRegistry | undefined
      if (!slots) throw new Error(`${ID} 需要 slots 能力面`)
      const transport = ctx.get('transport') as ClientTransport | undefined

      /* ── 副作用 1 · 样式 ──────────────────────────────────────────── */
      // 打标是硬要求: 宿主 invalidate 时只回收带自己标记的 style (docs/08 §6)。
      // 不打标 = 卸载后样式永久残留, 而且宿主不敢替你回收 (怕抢了别人的)。
      const style = document.createElement('style')
      style.setAttribute('data-plugin', ID)
      style.textContent = css
      document.head.appendChild(style)

      /* ── 副作用 2 · 占位 ─────────────────────────────────────────── */
      const off = slots.register(ID, {
        name: 'shell.overlay',
        component: () => <PetOverlay transport={transport} />,
        order: 500,
        meta: { label: '桌宠', group: '插件', origin: 'external' },
      })

      /* ── 卸载 ────────────────────────────────────────────────────── */
      return () => {
        off()
        style.remove()
      }
    },
  }),
})
