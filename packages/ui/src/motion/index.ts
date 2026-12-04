/**
 * 动效内核 (P0)。
 *
 * 八个可迁移内核, 全部来自 agent-hud-open 的做法, 按「纯函数 / React 封装 / GPU」分层:
 *
 *   纯函数 (能在 node 里直接测):
 *     hover-core    悬停开合状态机 (可打断的开关延迟)
 *     breath-core   呼吸曲线 (只改 opacity, 交给合成器)
 *     frame-rate    流动层帧率上限 (8~24 帧)
 *     flash         告警闪段 (CSS keyframes + 只闪发送方那一段)
 *     arcs          环形几何 (同心环 / 分段环 / SVG path)
 *     static-rim    CPU 兜底的轮廓与衰减 (与 GPU 版同形)
 *
 *   React 封装:
 *     useHoverMachine / useGlowBreath / useFlight / useReducedMotion
 *
 *   GPU:
 *     gpu-device    全页共享 device + pipeline 缓存 + canvas 回收池
 *     gpu-paint     脏值重绘 (值没变一帧都不画)
 *
 * 一条总规矩: **只有 transform / opacity 参与逐帧动画**。任何改 layout 或 paint 的
 * 动画都会在主线程忙的时候掉帧, 而 agent 界面的主线程经常在忙。
 */
export {
  HOVER_TIMING,
  isHoverOpen,
  reduceHover,
  type HoverEvent,
  type HoverState,
  type HoverTiming,
} from './hover-core.ts'
export { useHoverMachine } from './useHoverMachine.ts'
export { breathFrames, breathTiming, halfBreath, retimedBreath } from './breath-core.ts'
export { useGlowBreath } from './useGlowBreath.ts'
export { glowFrameRate } from './frame-rate.ts'
export {
  afterFlash,
  alertSpan,
  flashAnimation,
  flashKeyframes,
  flashMask,
  pulseFrames,
  type GlowAlert,
} from './flash.ts'
export {
  MAX_RING_ITEMS,
  arcPath,
  isWholeRing,
  ringArcs,
  simpleLogoSize,
  simpleRingSpec,
  type RingArc,
  type RingSpec,
  type RingStyle,
} from './arcs.ts'
export { contour, paintStaticRim, rimAlpha, type StaticRimOptions } from './static-rim.ts'
export {
  device as sharedGpuDevice,
  giveBack as giveBackCanvas,
  gpuApi,
  pipeline as gpuPipeline,
  takeCanvas,
  type SharedDevice,
} from './gpu-device.ts'
export { cssChannels, startGpuPaint, type GpuPaint, type GpuPaintOptions, type PaintValues } from './gpu-paint.ts'
export { prefersReducedMotion, useReducedMotion } from './reduced-motion.ts'
export { useFlight, type FlightPlan } from './useFlight.ts'
