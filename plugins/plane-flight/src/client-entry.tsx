import css from './panel.css?inline'
import { Panel } from './Panel.tsx'

declare const __MENG_LOADER__: {
  load(spec: { id: string; factory: () => unknown }): void
}

__MENG_LOADER__.load({
  id: 'plane-flight',
  factory: () => ({
    inject: ['slots'],
    apply(ctx: { get(name: string): unknown }) {
      const slots = ctx.get('slots') as {
        register(id: string, value: Record<string, unknown>): () => void
      } | undefined
      if (!slots) throw new Error('需要 slots 能力面')
      const style = document.createElement('style')
      style.dataset.plugin = 'plane-flight'
      style.textContent = css
      document.head.appendChild(style)
      const off = slots.register('plane-flight', {
        name: 'shell.overlay',
        component: Panel,
        order: 900,
        meta: { label: "飞机动画", group: '插件', origin: 'external' },
      })
      return () => {
        off()
        style.remove()
      }
    },
  }),
})
