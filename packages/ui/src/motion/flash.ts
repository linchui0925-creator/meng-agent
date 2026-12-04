/**
 * 告警闪段 —— 纯函数。
 *
 * 两条规矩都是从踩坑里来的:
 *   1. 闪的是 **CSS @keyframes**, 不是 element.animate()。WebKit 不会释放跑过
 *      脚本动画的元素, 每来一条告警就永久多占一块内存 (agent-hud issue 47)。
 *   2. 闪只盖住「发送方那一段」, 两端羽化, 不是整圈一起闪 —— 整圈闪等于没告诉
 *      用户是谁出的事。
 */

export interface GlowAlert {
  id: string
  /** 告警等级: 决定闪几次与颜色令牌。 */
  level: 'calm' | 'warning'
  /** 发送方在整条轮廓上的占比与羽化宽度; null = 整条闪。 */
  span: { from: number; to: number; feather: number } | null
}

/** 第 index 个发送方 (共 count 个) 在轮廓上占的那一段。 */
export function alertSpan(index: number, count: number): GlowAlert['span'] {
  if (index < 0 || count <= 0) return null
  return {
    from: index / count,
    to: (index + 1) / count,
    feather: 0.15 / count,
  }
}

/** 一次闪的 opacity 曲线: 告警闪两下, 普通消息闪一下, 减动效下只留极淡的一下。 */
export function pulseFrames(warning: boolean, reduced: boolean): Keyframe[] {
  if (reduced) return [{ opacity: 0 }, { opacity: 0.12, offset: 0.3 }, { opacity: 0 }]
  return warning
    ? [
        { opacity: 0 },
        { opacity: 0.22, offset: 0.2 },
        { opacity: 0.05, offset: 0.45 },
        { opacity: 0.22, offset: 0.65 },
        { opacity: 0 },
      ]
    : [
        { opacity: 0 },
        { opacity: 0.22, offset: 0.25 },
        { opacity: 0.15, offset: 0.65 },
        { opacity: 0 },
      ]
}

const flashName = (warning: boolean, reduced: boolean): string =>
  reduced ? 'meng-glow-flash-reduced' : warning ? 'meng-glow-flash-warning' : 'meng-glow-flash'

/** pulseFrames 写成 @keyframes, 三条规则一次注入页面。 */
export function flashKeyframes(): string {
  return ([[false, false], [true, false], [false, true]] as const)
    .map(([warning, reduced]) => {
      const frames = pulseFrames(warning, reduced)
      const stops = frames.map((frame, index) => {
        const at = frame.offset ?? (index === 0 ? 0 : 1)
        return `${Math.round(at * 1000) / 10}% { opacity: ${frame.opacity}; }`
      })
      return `@keyframes ${flashName(warning, reduced)} { ${stops.join(' ')} }`
    })
    .join('\n')
}

/** 闪的 CSS animation 简写: 1800ms, 线性, 结束停在 opacity 0。 */
export function flashAnimation(warning: boolean, reduced: boolean): string {
  return `${flashName(warning, reduced)} 1800ms linear forwards`
}

/** 一条闪完之后还剩什么: 除非更新的告警已经顶上来, 否则清空。 */
export function afterFlash(current: GlowAlert | null, endedId: string): GlowAlert | null {
  return current?.id === endedId ? null : current
}

/**
 * 把闪限制在发送方那一段的 mask。width 是轮廓宽, padding 是轮廓两侧留白,
 * box/offset 是画布比轮廓宽时画布的宽与轮廓在画布里的起点。
 */
export function flashMask(
  span: GlowAlert['span'],
  width: number,
  padding: number,
  box = width,
  offset = 0,
): string | undefined {
  if (!span) return undefined
  const total = box + padding * 2
  const at = (fraction: number): string =>
    `${+(((offset + padding + fraction * width) / total) * 100).toFixed(4)}%`
  const { from, to, feather } = span
  return `linear-gradient(to right, transparent ${at(Math.max(0, from - feather))}, black ${at(from + feather)}, black ${at(to - feather)}, transparent ${at(Math.min(1, to + feather))})`
}
