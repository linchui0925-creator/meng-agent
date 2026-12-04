/**
 * 飞行消息: 一个元素从「出发地」滑到「落点」, 全程只动 transform 与 opacity。
 *
 * 三个要点:
 *   1. 元素先按落点摆好, 再用 transform 把它推回出发地 —— 不需要测量落点布局两次。
 *   2. 中间关键帧往内偏一点, 轨迹是一条弧而不是直线。
 *   3. 结束走 animation.finished, **不走 onfinish** —— WebKit 里 onfinish 会让
 *      元素连同它的 canvas 一直留着 (agent-hud issue 47)。
 */
import { useLayoutEffect, useRef } from 'react'

export interface FlightPlan {
  /** 出发地与落点的中心点 (视口坐标)。 */
  from: { x: number; y: number }
  to: { x: number; y: number }
  /** 往哪个方向鼓出去 (px), 决定弧线的朝向。 */
  bow?: { x: number; y: number }
  durationMs?: number
  onLand?: () => void
}

export function useFlight(plan: FlightPlan | null) {
  const ref = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const element = ref.current
    if (!plan || !element?.animate) {
      plan?.onLand?.()
      return
    }
    const dx = plan.from.x - plan.to.x
    const dy = plan.from.y - plan.to.y
    const bow = plan.bow ?? { x: 0, y: 0 }
    const animation = element.animate(
      [
        { transform: `translate(${dx}px, ${dy}px) scale(0.6)`, opacity: 0 },
        { transform: `translate(${dx / 2 + bow.x}px, ${dy / 2 + bow.y}px) scale(0.8)`, opacity: 1, offset: 0.45 },
        { transform: 'translate(0px, 0px) scale(1)', opacity: 0.85 },
      ],
      {
        duration: plan.durationMs ?? 620,
        easing: 'cubic-bezier(0.45, 0, 0.2, 1)',
        fill: 'forwards',
      },
    )
    animation.finished.then(
      () => plan.onLand?.(),
      () => {},
    )
    return () => animation.cancel()
    // 只认 plan 的身份: 同一个 plan 对象重渲不该重飞一次。
  }, [plan])
  return ref
}
