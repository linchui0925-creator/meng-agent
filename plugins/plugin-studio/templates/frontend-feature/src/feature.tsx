import { type SidebarFeatureViewProps, defineSidebarFeature } from '@meng/ui'

function StarterView(_props: SidebarFeatureViewProps) {
  return (
    <section className="feature-starter" aria-label={{slotLabelJson}}>
      <div className="feature-starter__empty">
        <strong>{ {{slotLabelJson}} }</strong>
        <span>在 feature.tsx 中实现业务界面。</span>
      </div>
    </section>
  )
}

export default defineSidebarFeature({
  title: {{slotLabelJson}},
  icon: (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3 3.5h10v7H7l-3 2.5v-2.5H3z" />
    </svg>
  ),
  view: StarterView,
})
