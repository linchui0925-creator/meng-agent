/**
 * 呼吸发光: 在返回的 ref 指向的元素上跑一条只改 opacity 的动画。
 *
 * 交给合成器执行, 页面主线程再忙它也不掉帧; 着色器/兜底只画一帧静止图。
 * 改周期时保持当前亮度 (见 retimedBreath), 改幅度只重设关键帧, 都不重启动画。
 */
import { useEffect, useRef } from 'react'

import { breathFrames, breathTiming, halfBreath, retimedBreath } from './breath-core.ts'

export function useGlowBreath(pulse: boolean, drawn: boolean, amplitude: number, cycle: number) {
  const breath = useRef<HTMLDivElement | null>(null)
  const breathing = useRef<{ animation: Animation; amplitude: number } | null>(null)
  useEffect(() => {
    const element = breath.current
    if (!pulse || !element) return
    const animation = element.animate(breathFrames(amplitude), breathTiming(cycle))
    breathing.current = { animation, amplitude }
    return () => {
      breathing.current = null
      animation.cancel()
    }
    // drawn 只作为「重画过一帧」的信号: 重画后重新起一次动画。
  }, [pulse, drawn])
  useEffect(() => {
    const running = breathing.current
    if (!running || running.amplitude === amplitude) return
    running.amplitude = amplitude
    const effect = running.animation.effect
    if (effect instanceof KeyframeEffect) effect.setKeyframes(breathFrames(amplitude))
  }, [amplitude])
  useEffect(() => {
    const animation = breathing.current?.animation
    const timing = animation?.effect
    if (!animation || !timing) return
    const from = Number(timing.getTiming().duration)
    const to = halfBreath(cycle)
    if (from === to) return
    const time = Number(animation.currentTime ?? 0)
    timing.updateTiming({ duration: to })
    animation.currentTime = retimedBreath(time, from, to)
  }, [cycle])
  return breath
}
