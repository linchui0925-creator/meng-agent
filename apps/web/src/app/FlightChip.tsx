/**
 * 飞行片 —— 一个 22px 的小圆点从出发地滑到落点。
 *
 * 为什么是「片」而不是让目标元素自己飞:
 *   · 让整行消息自己飞, 起点是发送键、落点是一整行宽的 DOM —— 宽元素缩放 + 平移看起来像界面在抽搐;
 *   · 目标元素本来就已经在那儿了 (消息是立刻出现的), 用户要的是「它从哪儿来」这一下,
 *     不是让已经排好的版再动一遍。
 *
 * 全程只动 transform 与 opacity (见 packages/ui/src/motion/useFlight.ts):
 * 主线程在流式输出 / 工具事件里经常忙, 改 layout 的动画会掉帧。
 *
 * 结束走 `animation.finished`, **不走 onfinish** —— WebKit 里 onfinish 会让元素连同它的
 * canvas 一直留着 (agent-hud issue 47)。
 */

import { createPortal } from 'react-dom'

import { useFlight } from '@meng/ui'

import styles from './FlightChip.module.css'

export type FlightVariant = 'message' | 'job'

export interface FlightChipPlan {
  /** 出发地与落点的中心点 (视口坐标)。 */
  from: { x: number; y: number }
  to: { x: number; y: number }
  /** 往哪个方向鼓出去 (px), 决定弧线朝向。 */
  bow?: { x: number; y: number }
  durationMs?: number
  variant: FlightVariant
  /** 落地后调用: 宿主在这里清 plan, 并给落点元素一个 `data-flight-land`。 */
  onLand?: () => void
}

const SIZE = 22

export function FlightChip({ plan }: { plan: FlightChipPlan | null }) {
  const ref = useFlight(plan)
  if (plan === null || typeof document === 'undefined') return null
  return createPortal(
    <div
      ref={ref}
      className={`${styles.chip} ${plan.variant === 'job' ? styles.job : styles.message}`}
      data-flight-chip={plan.variant}
      aria-hidden="true"
      /* 元素先按落点摆好, useFlight 再用 transform 把它推回出发地 —— 不需要量两次布局。 */
      style={{ left: `${plan.to.x - SIZE / 2}px`, top: `${plan.to.y - SIZE / 2}px` }}
    />,
    document.body,
  )
}
