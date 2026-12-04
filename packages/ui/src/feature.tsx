import type { ComponentType, ReactNode } from 'react'

import { Button } from './Button.tsx'
import { IconButton } from './IconButton.tsx'
import { ScrollArea } from './ScrollArea.tsx'
import styles from './FeaturePage.module.css'

interface SlotsLike {
  register(
    pluginId: string,
    registration: {
      name: string
      component: unknown
      order?: number
      priority?: number
      meta?: Record<string, unknown>
      select?: (owner: any) => unknown
    },
  ): () => void
}

interface ClientContextLike {
  get(name: string): unknown
}

interface TransportLike {
  invoke<T = unknown>(op: string, payload?: Record<string, unknown>): Promise<T>
}

export type SidebarFeatureInvoke = <T = unknown>(op: string, payload?: Record<string, unknown>) => Promise<T>

export interface SidebarFeatureViewProps {
  pluginId: string
  route: string
  close: () => void
  invoke: SidebarFeatureInvoke
}

export interface SidebarFeature {
  title: string
  icon?: ReactNode
  /** 同一插件以后要多路由时再填；第一版默认插件 id。 */
  route?: string
  order?: number
  view: ComponentType<SidebarFeatureViewProps>
}

export interface MountSidebarFeatureInput {
  id: string
  feature: SidebarFeature
  styles?: string
}

/** 只负责声明并返回原对象，方便插件作者获得类型提示。 */
export function defineSidebarFeature(feature: SidebarFeature): SidebarFeature {
  return feature
}

/**
 * 功能型侧栏插件的一行式装配：
 * - 在 sidebar.panellist 注册入口；
 * - 在 main 注册对应主面板路由；
 * - 注入局部样式并返回统一 disposer。
 *
 * 这里不做业务 UI。业务组件由 feature.view 提供，只负责页面正文。
 */
export function mountSidebarFeature(ctx: ClientContextLike, input: MountSidebarFeatureInput): () => void {
  const slots = ctx.get('slots') as SlotsLike | undefined
  if (!slots) throw new Error(`${input.id} 需要 slots 能力面`)
  const route = input.feature.route?.trim() || input.id
  const transport = ctx.get('transport') as TransportLike | undefined
  const invoke: SidebarFeatureInvoke = transport?.invoke
    ? (op, payload) => transport.invoke(op, payload)
    : async () => { throw new Error(`${input.id} needs the transport capability`) }

  const style = document.createElement('style')
  style.dataset.plugin = input.id
  style.textContent = input.styles ?? ''
  document.head.appendChild(style)

  const SidebarEntry = (props: Record<string, unknown>) => {
    const activeRoute = typeof props.activePluginRoute === 'string' ? props.activePluginRoute : undefined
    const open = typeof props.openPluginRoute === 'function'
      ? props.openPluginRoute as (next: string) => void
      : (next: string) => { globalThis.location.hash = `#/plugins/${encodeURIComponent(next)}` }
    return (
      <button
        type="button"
        className={styles.navItem}
        data-active={activeRoute === route ? '' : undefined}
        aria-current={activeRoute === route ? 'page' : undefined}
        onClick={() => open(route)}
      >
        {input.feature.icon ? <span className={styles.navIcon} aria-hidden="true">{input.feature.icon}</span> : null}
        <span className={styles.navLabel}>{input.feature.title}</span>
      </button>
    )
  }

  const FeaturePage = (props: Record<string, unknown>) => {
    const close = typeof props.close === 'function' ? props.close as () => void : () => { globalThis.location.hash = '' }
    const View = input.feature.view
    return (
      <section className={styles.view} aria-label={input.feature.title} data-plugin-view={input.id}>
        <header className={styles.header}>
          <IconButton aria-label="返回对话" size="sm" onClick={close}>
            <svg viewBox="0 0 16 16" aria-hidden="true" width="16" height="16">
              <path d="m10 3-5 5 5 5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </IconButton>
          <div className={styles.titleGroup}>
            <h1 className={styles.title}>{input.feature.title}</h1>
            <span className={styles.route}>/plugins/{route}</span>
          </div>
          <span className={styles.headerSpacer} />
          <Button variant="secondary" size="sm" onClick={close}>关闭</Button>
        </header>
        <ScrollArea className={styles.content}>
          <div className={styles.inner}>
            <View pluginId={input.id} route={route} close={close} invoke={invoke} />
          </div>
        </ScrollArea>
      </section>
    )
  }

  const offSidebar = slots.register(input.id, {
    name: 'sidebar.panellist',
    component: SidebarEntry,
    order: input.feature.order ?? 900,
    meta: { label: input.feature.title, route, origin: 'external' },
  })
  const offView = slots.register(input.id, {
    name: 'main',
    component: FeaturePage,
    priority: input.feature.order ?? 0,
    select: (owner: Record<string, unknown>) => owner.route === route ? { route } : null,
    meta: { label: input.feature.title, route, origin: 'external' },
  })

  return () => {
    offView()
    offSidebar()
    style.remove()
  }
}
