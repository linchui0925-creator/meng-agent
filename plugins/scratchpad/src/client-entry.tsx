import feature from './feature.tsx'
import css from './feature.css?inline'
import { mountSidebarFeature } from '@meng/ui'

declare const __MENG_LOADER__: {
  load(spec: { id: string; factory: () => unknown }): void
}

const ID = 'scratchpad'

__MENG_LOADER__.load({
  id: ID,
  factory: () => ({
    inject: ['slots'],
    apply(ctx: { get(name: string): unknown }): () => void {
      return mountSidebarFeature(ctx, { id: ID, feature, styles: css })
    },
  }),
})
