/**
 * 插件侧栏三件套 (PanelShell / PanelGroup / PanelRow)。
 *
 * 为什么放在 @meng/ui 而不是宿主内部:
 *   规范 (docs/14) 只约束"长什么样", 而"长什么样"要能自动复用, 就必须**有代码**。
 *   宿主内置面板与插件自己做的侧栏面板共用这三个组件 —— 插件 import 一次就自动合规,
 *   不用抄 CSS, 也不会出现"插件长成后台管理页"。
 *
 * 共同的视觉契约 (docs/14 §1):
 *   - 不画外框。容器层级靠对齐与留白, 不靠盒子套盒子。
 *   - 行与行之间靠留白分隔, hover 才出现一层极淡底色。
 *   - 状态用**点**表示, 不写文字状态标签 —— 文字只在详情里出现。
 *   - 颜色只引用 --meng-alias-*, 结构只引用 --meng-specific-*。
 */

import { clsx } from 'clsx'
import type { ReactNode } from 'react'

import { ScrollArea } from './ScrollArea.tsx'
import styles from './Panel.module.css'

/**
 * 状态语义。**与 tokens.css 对齐, 不许新增第五种含义**。
 *
 *   live    = 在跑 (active) 或正在装载 (loading)。「在跑」不是「成功」。
 *   warning = 等依赖 (pending)。这是最容易画错的一格 —— 它不是错误。
 *   danger  = 装载失败 (failed)。
 *   idle    = 不在场上 (discovered / disabled / disposed)。
 */
export type PanelStatus = 'live' | 'warning' | 'danger' | 'idle'

/* ────────────────────────── PanelShell ────────────────────────── */

export interface PanelShellProps {
  /** 面板标题。可读名, 不要用技术 id。 */
  title?: ReactNode
  /** 标题右侧的摘要, 例如 "18/20"。 */
  summary?: ReactNode
  /** 摘要的语气。默认中性。 */
  tone?: 'neutral' | 'warning' | 'danger'
  /** 标题行右侧的动作区。 */
  actions?: ReactNode
  /** 底部一行, 例如「更新于 12:04」。 */
  footer?: ReactNode
  /** 主体内容。通常是若干个 PanelGroup。 */
  children: ReactNode
  className?: string
  /** 无障碍名。装了多个面板时必须给, 否则读屏分不清。 */
  ariaLabel?: string
}

/**
 * 侧栏面板外壳。
 *
 * 刻意**不画边框**: 右栏本身就是一条实心轨道 (外层已有左侧分隔线),
 * 里面再套一个盒子就是「后台管理页」的签名形状。面板之间靠一条发丝线分隔,
 * 不靠各自的边框。
 */
export function PanelShell({
  title,
  summary,
  tone = 'neutral',
  actions,
  footer,
  children,
  className,
  ariaLabel,
}: PanelShellProps) {
  return (
    <section className={clsx(styles.shell, className)} aria-label={ariaLabel} data-panel-shell="">
      {(title !== undefined || actions !== undefined || summary !== undefined) && (
        <header className={styles.head}>
          {title !== undefined && <h2 className={styles.title}>{title}</h2>}
          {summary !== undefined && (
            <span className={clsx(styles.summary, tone !== 'neutral' && styles[`tone-${tone}`])}>
              {summary}
            </span>
          )}
          {actions !== undefined && <span className={styles.headActions}>{actions}</span>}
        </header>
      )}

      <ScrollArea className={styles.body}>{children}</ScrollArea>

      {footer !== undefined && <div className={styles.foot}>{footer}</div>}
    </section>
  )
}

/* ────────────────────────── PanelGroup ────────────────────────── */

export interface PanelGroupProps {
  /** 组标题。例如「需要处理」/「运行中」。 */
  label: ReactNode
  /** 组内条数。显示成弱化的数字, 不做徽章。 */
  count?: number
  children: ReactNode
  className?: string
}

/**
 * 状态分组。
 *
 * 这是「不像后台管理页」的关键: N 行同构列表 = 一张状态表 = 后台。
 * 分组之后, 界面回答的是「有没有问题」, 而不是「一共有多少行」。
 */
export function PanelGroup({ label, count, children, className }: PanelGroupProps) {
  return (
    <section
      className={clsx(styles.group, className)}
      aria-label={typeof label === 'string' ? label : undefined}
      data-panel-group=""
    >
      <div className={styles.groupHead}>
        <span className={styles.groupLabel}>{label}</span>
        {count !== undefined && <span className={styles.groupCount}>{count}</span>}
      </div>
      <div className={styles.groupBody}>{children}</div>
    </section>
  )
}

/* ────────────────────────── PanelRow ────────────────────────── */

export interface PanelRowProps {
  /** 状态点。省略 = 不画点。 */
  status?: PanelStatus
  /** 状态点是否脉冲。只给「真的在动」的用 (loading)。 */
  pulse?: boolean
  /** 主标题。**给人读的名字**, 不要放技术 id。 */
  label: ReactNode
  /** 次级信息。技术 id、平台、来源等 —— 更小更淡, 可省略。 */
  secondary?: ReactNode
  /** 右侧附加位。 */
  meta?: ReactNode
  /** 可点时传。点击语义是「展开细节」。 */
  onClick?: () => void
  /** 展开态。影响 aria-expanded。 */
  expanded?: boolean
  /** 展开后的详情。 */
  children?: ReactNode
  className?: string
}

/**
 * 一行。
 *
 * 结构刻意只有两层信息:
 *   第一行 = 状态点 + 可读名
 *   第二行 = 技术 id (更小更淡)
 *
 * 技术 id **降级**而不是删掉 —— 排障时它是有用的, 只是不该当标题。
 */
export function PanelRow({
  status,
  pulse,
  label,
  secondary,
  meta,
  onClick,
  expanded,
  children,
  className,
}: PanelRowProps) {
  const body = (
    <>
      {status !== undefined && (
        <span
          className={clsx(styles.dot, styles[`dot-${status}`])}
          data-pulse={pulse ? '' : undefined}
          aria-hidden="true"
        />
      )}
      <span className={styles.rowText}>
        <span className={styles.rowLabel}>{label}</span>
        {secondary !== undefined && <span className={styles.rowSecondary}>{secondary}</span>}
      </span>
      {meta !== undefined && <span className={styles.rowMeta}>{meta}</span>}
    </>
  )

  return (
    <div className={clsx(styles.row, className)} data-expanded={expanded ? '' : undefined} data-panel-row="">
      {onClick !== undefined ? (
        <button
          type="button"
          className={styles.rowMain}
          aria-expanded={expanded}
          onClick={onClick}
        >
          {body}
        </button>
      ) : (
        <div className={styles.rowMain}>{body}</div>
      )}
      {children !== undefined && <div className={styles.rowDetail}>{children}</div>}
    </div>
  )
}
