/**
 * 流动层的帧率上限。
 *
 * 公式来自 agent-hud 的 GlowAnimator: 周期越长画得越慢, 但永远夹在 8~24 帧之间。
 * 为什么不干脆跟显示器刷新率跑满: 这类光晕是氛围层, 60 帧和 12 帧肉眼看不出差别,
 * 功耗却差五倍; 而低于 8 帧会被看成「卡住了」而不是「慢」。
 */
export function glowFrameRate(periodSeconds: number): number {
  return Math.floor(Math.min(24, Math.max(8, 72 / Math.max(0.5, periodSeconds))))
}
