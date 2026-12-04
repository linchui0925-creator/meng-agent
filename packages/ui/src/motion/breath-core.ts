/**
 * 呼吸发光的曲线 —— 纯函数。
 *
 * 关键点: 呼吸只改 **opacity**, 不改颜色也不改形状。opacity 由合成器执行,
 * 主线程和 GPU 都不参与逐帧计算, 所以它可以在页面很忙的时候照样流畅;
 * 着色器只需要画一帧静止图。
 */

/** 峰谷关键帧: 保持着色器画出的亮度, 谷底压到 1 - amplitude。 */
export function breathFrames(amplitude: number): Keyframe[] {
  const depth = Math.min(1, Math.max(0, amplitude))
  return [{ opacity: 1 }, { opacity: 1 - depth }]
}

/** 半个周期一去一回, 无限循环, ease-in-out。 */
export function breathTiming(periodSeconds: number): KeyframeAnimationOptions {
  return {
    duration: halfBreath(periodSeconds),
    direction: 'alternate',
    iterations: Infinity,
    easing: 'ease-in-out',
  }
}

/** 峰到谷的毫秒数。周期低于 0.5s 时按 0.5s 算 —— 再快就成闪烁了。 */
export function halfBreath(periodSeconds: number): number {
  return Math.max(0.5, periodSeconds) * 500
}

/**
 * 周期变化时, 正在跑的呼吸该从哪继续。
 * 按「同一个峰谷峰周期的同一个位置」换算, 所以改周期只改快慢, 不改当前亮度 ——
 * 否则会话一开始/结束, 光晕会突然跳一下。
 */
export function retimedBreath(currentTime: number, fromHalf: number, toHalf: number): number {
  if (!(fromHalf > 0) || !Number.isFinite(currentTime)) return 0
  const cycle = 2 * fromHalf
  const into = ((currentTime % cycle) + cycle) % cycle
  return (into / fromHalf) * toHalf
}
