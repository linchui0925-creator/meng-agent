/**
 * 悬停开合状态机 —— 纯函数, 不碰 DOM, 所以能在 node 里直接测。
 *
 * 为什么不用 CSS :hover 直接开面板: 鼠标从触发区滑到面板的中间有段空隙,
 * :hover 会在那一瞬间判定为「移出」, 面板闪一下又收回去。这里给「开」和「关」
 * 各一个可被打断的延迟: 移出后还在宽限期内再移回来, 面板保持不动。
 *
 * 时间一律用单调时钟 (performance.now), 不用 Date.now —— 后者会被系统改时间拨动。
 */

export type HoverState =
  | { phase: 'collapsed' | 'open' }
  | { phase: 'opening' | 'closing'; deadline: number }

export type HoverEvent =
  | { type: 'enter' | 'leave' | 'timer'; now: number }
  | { type: 'force-open' | 'force-collapse' }

export interface HoverTiming {
  /** 移入多久才开。太短会误触发 (鼠标路过), 太长会显得迟钝。 */
  hoverDelayMs: number
  /** 移出多久才收。这个值要大于「从触发区滑到面板」的时间。 */
  collapseDelayMs: number
}

export const HOVER_TIMING: HoverTiming = { hoverDelayMs: 300, collapseDelayMs: 180 }

/** 状态迁移表。返回新状态; 不该变就原样返回 (引用相等, React 不会重渲)。 */
export function reduceHover(
  state: HoverState,
  event: HoverEvent,
  config: HoverTiming,
): HoverState {
  if (event.type === 'force-open') return { phase: 'open' }
  if (event.type === 'force-collapse') return { phase: 'collapsed' }
  if (state.phase === 'collapsed' && event.type === 'enter') {
    return { phase: 'opening', deadline: event.now + config.hoverDelayMs }
  }
  if (state.phase === 'opening' && event.type === 'leave') return { phase: 'collapsed' }
  if (state.phase === 'opening' && event.type === 'timer' && event.now >= state.deadline) {
    return { phase: 'open' }
  }
  if (state.phase === 'open' && event.type === 'leave') {
    return { phase: 'closing', deadline: event.now + config.collapseDelayMs }
  }
  // 宽限期内又移回来: 直接回到 open, 不重新走一遍打开动画。
  if (state.phase === 'closing' && event.type === 'enter') return { phase: 'open' }
  if (state.phase === 'closing' && event.type === 'timer' && event.now >= state.deadline) {
    return { phase: 'collapsed' }
  }
  return state
}

/** 面板此刻该不该被渲染/可交互。closing 期间仍然算开着 —— 否则宽限期就白设了。 */
export function isHoverOpen(state: HoverState): boolean {
  return state.phase === 'open' || state.phase === 'closing'
}
