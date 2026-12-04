/**
 * CPU 兜底: 没有 WebGPU 时画**同一条轮廓、同一条衰减**的静止图。
 *
 * 为什么必须同形: 兜底和 GPU 版来回切换时, 如果形状或衰减不一样, 用户会看到
 * 光晕「跳了一下」—— 那比没有光晕更糟。所以轮廓和衰减都写成纯函数, 两边共用
 * 同一套公式。
 *
 * 这里不画流动效果: 流动要逐帧重画, CPU 画不动; 呼吸那层 opacity 动画照旧能跑
 * (它由合成器执行, 不需要 GPU)。
 */

/** 到圆角矩形轮廓的有符号距离: 负数在内部, 正数在外部。 */
export function contour(
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): number {
  const r = Math.min(radius, width / 2, height / 2)
  const qx = Math.abs(x - width / 2) - width / 2 + r
  const qy = Math.abs(y - height / 2) - height / 2 + r
  return Math.hypot(Math.max(0, qx), Math.max(0, qy)) + Math.min(Math.max(qx, qy), 0) - r
}

/**
 * 距离 → 亮度。range 是光晕向外铺多远; outwardOnly=true 时只往外发光,
 * 轮廓内侧不亮 (状态岛内部要保持文字对比度)。
 */
export function rimAlpha(distance: number, range: number, outwardOnly: boolean): number {
  if (!(range > 0)) return 0
  if (distance < 0 && outwardOnly) return 0
  const d = Math.abs(distance) / range
  if (d >= 1) return 0
  // 二次衰减: 贴着轮廓最亮, 往外平滑归零, 没有硬边。
  return (1 - d) * (1 - d)
}

export interface StaticRimOptions {
  width: number
  height: number
  radius: number
  /** 光晕向外铺的距离 (CSS px)。 */
  range: number
  /** CSS 颜色; 亮度由 rimAlpha 决定。 */
  color: string
  outwardOnly?: boolean
  /**
   * 轮廓在画布里的起点 (CSS px)。画布比轮廓大一圈 (给向外铺的光留位置) 时用;
   * 默认 0 = 画布本身就是轮廓。GPU 版用的是同一组数, 两边必须同形。
   */
  offsetX?: number
  offsetY?: number
}

/** 在 2D canvas 上画一帧静止光晕。canvas 尺寸由调用方按 devicePixelRatio 设好。 */
export function paintStaticRim(canvas: HTMLCanvasElement, options: StaticRimOptions): void {
  const context = canvas.getContext('2d')
  if (!context) return
  const { width, height, radius, range, color, outwardOnly = true, offsetX = 0, offsetY = 0 } = options
  /*
    画布像素 → 轮廓坐标的换算必须把「画布比轮廓大一圈」算进去: 画布宽 = (width + 2*offsetX) * dpr。
    以前这里除的是 width, 于是只要传了 offset, 整张光晕就会被横向/纵向压扁并错位 ——
    轮廓跑出画布, 衰减到不了 0, 看上去就是一块硬边色块。
  */
  const scaleX = canvas.width / Math.max(1, width + offsetX * 2)
  const scaleY = canvas.height / Math.max(1, height + offsetY * 2)
  const image = context.createImageData(canvas.width, canvas.height)
  const probe = document.createElement('canvas')
  probe.width = probe.height = 1
  const probeContext = probe.getContext('2d', { willReadFrequently: true })
  if (!probeContext) return
  probeContext.fillStyle = color
  probeContext.fillRect(0, 0, 1, 1)
  const channels = probeContext.getImageData(0, 0, 1, 1).data
  const r = channels[0] ?? 0
  const g = channels[1] ?? 0
  const b = channels[2] ?? 0
  const a = channels[3] ?? 255
  for (let py = 0; py < canvas.height; py++) {
    for (let px = 0; px < canvas.width; px++) {
      const distance = contour(px / scaleX - offsetX, py / scaleY - offsetY, width, height, radius)
      const alpha = rimAlpha(distance, range, outwardOnly) * (a / 255)
      if (alpha <= 0) continue
      const at = (py * canvas.width + px) * 4
      image.data[at] = r
      image.data[at + 1] = g
      image.data[at + 2] = b
      image.data[at + 3] = Math.round(alpha * 255)
    }
  }
  context.putImageData(image, 0, 0)
}
