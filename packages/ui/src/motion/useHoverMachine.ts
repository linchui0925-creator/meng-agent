/**
 * 悬停开合的 React 封装。状态机本身在 hover-core.ts (纯函数, 可单测)。
 *
 * 用法: 触发区和面板都绑 enter/leave。面板被钉住时调 forceOpen,
 * 需要立刻收起时调 collapse。
 */
import { useCallback, useEffect, useRef, useState } from 'react'

import { HOVER_TIMING, isHoverOpen, reduceHover, type HoverEvent, type HoverState, type HoverTiming } from './hover-core.ts'

export function useHoverMachine(config: HoverTiming = HOVER_TIMING) {
  const [state, setState] = useState<HoverState>({ phase: 'collapsed' })
  const inside = useRef(false)
  const send = useCallback(
    (event: HoverEvent) => setState((current) => reduceHover(current, event, config)),
    [config.hoverDelayMs, config.collapseDelayMs],
  )
  useEffect(() => {
    if (state.phase !== 'opening' && state.phase !== 'closing') return
    const deadline = state.deadline
    // 定时器的延迟被截成整毫秒, 可能比 deadline 早一丁点; 它本来就是为 deadline
    // 设的, 所以到点就算到了。
    const timer = setTimeout(
      () => send({ type: 'timer', now: Math.max(performance.now(), deadline) }),
      Math.max(1, Math.ceil(deadline - performance.now())),
    )
    return () => clearTimeout(timer)
  }, [state, send])
  const enter = useCallback(() => {
    if (inside.current) return
    inside.current = true
    send({ type: 'enter', now: performance.now() })
  }, [send])
  const leave = useCallback(() => {
    if (!inside.current) return
    inside.current = false
    send({ type: 'leave', now: performance.now() })
  }, [send])
  const forceOpen = useCallback(() => send({ type: 'force-open' }), [send])
  const collapse = useCallback(() => {
    inside.current = false
    send({ type: 'force-collapse' })
  }, [send])
  /** 面板开着但指针不在上面时, 按收起延迟走; 指针在面板上就保持。 */
  const settle = useCallback(() => {
    if (!inside.current) send({ type: 'leave', now: performance.now() })
  }, [send])
  return { state, open: isHoverOpen(state), enter, leave, forceOpen, collapse, settle, inside }
}
