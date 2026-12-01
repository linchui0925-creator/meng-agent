import css from './prompt-docs.css?inline'
import { PromptDocsPanel } from './PromptDocsPanel.tsx'

declare const __MENG_LOADER__: {
  load(spec: { id: string; factory: () => unknown }): void
}

interface SlotRegistry {
  register(
    pluginId: string,
    reg: { name: string; component: unknown; order?: number; meta?: unknown },
  ): () => void
}

interface ClientContext {
  get(name: string): unknown
}

const ID = 'prompt-docs'

__MENG_LOADER__.load({
  id: ID,
  factory: () => ({
    inject: ['slots'],
    apply(ctx: ClientContext): () => void {
      const slots = ctx.get('slots') as SlotRegistry | undefined
      if (!slots) throw new Error(`${ID} 需要 slots 能力面`)

      const style = document.createElement('style')
      style.setAttribute('data-plugin', ID)
      style.textContent = css
      document.head.appendChild(style)

      const off = slots.register(ID, {
        name: 'settings.section',
        component: PromptDocsPanel,
        order: 58,
        meta: { label: '提示词文档', group: '内核', origin: 'kernel' },
      })

      return () => {
        off()
        style.remove()
      }
    },
  }),
})
