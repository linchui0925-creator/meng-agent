/**
 * 环形几何 —— 纯函数, 输入数字输出数字/SVG path, 不碰 DOM。
 *
 * 两种画法:
 *   rings     同心环 (年轮): 每个条目一圈, 从外往里排。
 *   segments  分段环: 一圈切成 N 段, 每段一个条目。
 * 角度一律「12 点方向为 0, 顺时针为正」。
 */

export type RingStyle = 'rings' | 'segments'

/** 一圈最多画几个条目; 多的进列表, 不挤在环上。 */
export const MAX_RING_ITEMS = 4

/** 一条弧: 半径、线宽、起止角度。 */
export interface RingArc {
  radius: number
  width: number
  start: number
  end: number
}

/** 环的盒子: 外径、最粗线宽、中间留空直径、段与段之间的净空。 */
export interface RingSpec {
  size: number
  width: number
  hole: number
  gap: number
}

/** 2/3/4 段的切法: 两段上下对半, 三段一个在正上, 四段四等分; 第一段在最上。 */
const SPANS: Record<number, [number, number][]> = {
  2: [
    [-90, 90],
    [90, 270],
  ],
  3: [
    [-60, 60],
    [60, 180],
    [180, 300],
  ],
  4: [
    [-90, 0],
    [0, 90],
    [90, 180],
    [180, 270],
  ],
}

const round = (n: number): number => Math.round(n * 1000) / 1000

/**
 * count 个条目在 style 下各占哪条弧。
 * rings: 从外往里, 线宽自动收窄以塞进 hole 之外的环带, 环与环之间留半条线。
 * segments: 共用一圈, 段间留 gap, 两端是圆头。
 */
export function ringArcs(style: RingStyle, count: number, spec: RingSpec): RingArc[] {
  const n = Math.max(0, Math.min(MAX_RING_ITEMS, Math.floor(count)))
  if (!n) return []
  const half = spec.size / 2
  if (style === 'rings') {
    const band = Math.max(0, (spec.size - spec.hole) / 2)
    const width = Math.min(spec.width, band / (n + (n - 1) * 0.5))
    return Array.from({ length: n }, (_, k) => ({
      radius: half - width / 2 - k * width * 1.5,
      width,
      start: 0,
      end: 360,
    }))
  }
  const width = spec.width
  const radius = half - width / 2
  if (n === 1) return [{ radius, width, start: 0, end: 360 }]
  const spans = SPANS[n]
  if (!spans) return []
  const inset = ((spec.gap + width) / 2 / radius) * (180 / Math.PI)
  return spans.map(([start, end]) => ({ radius, width, start: start + inset, end: end - inset }))
}

/** 弧的 SVG path; 整圈会自己闭合; 短到画不出来的弧返回空串。 */
export function arcPath(center: number, arc: Pick<RingArc, 'radius'>, start: number, end: number): string {
  const span = end - start
  const r = arc.radius
  if (span < 0.05 || r <= 0) return ''
  const at = (degrees: number): string => {
    const t = (degrees * Math.PI) / 180
    return `${round(center + r * Math.sin(t))} ${round(center - r * Math.cos(t))}`
  }
  if (span >= 359.95) {
    return `M${at(start)}A${round(r)} ${round(r)} 0 1 1 ${at(start + 180)}A${round(r)} ${round(r)} 0 1 1 ${at(start)}Z`
  }
  return `M${at(start)}A${round(r)} ${round(r)} 0 ${span > 180 ? 1 : 0} 1 ${at(end)}`
}

/** 整圈 (不需要圆头端点)。 */
export function isWholeRing(arc: Pick<RingArc, 'start' | 'end'>): boolean {
  return arc.end - arc.start >= 359.9
}

/**
 * 一个「图标 + 环」标记的环盒。环永远不宽于标记的五分之一,
 * 所以小标记还留得住中间那个图标; 20pt 以上任何线宽都装得下。
 */
export function simpleRingSpec(size: number, width: number): RingSpec {
  return {
    size,
    width: Math.min(width, size / 5),
    hole: size * 0.55,
    gap: Math.max(1, size * 0.068),
  }
}

/** 环里面那个图标能占多大: 标记的 55%, 最内圈挤进来时再收, 四周留 1/22。 */
export function simpleLogoSize(size: number, arcs: RingArc[]): number {
  const inner = arcs.at(-1)
  if (!inner) return size * 0.55
  return Math.min(size * 0.55, 2 * (inner.radius - inner.width / 2 - size / 22))
}
