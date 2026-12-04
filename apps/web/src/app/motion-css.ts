/**
 * 动效相关的「页面级一次性注入」。
 *
 * 告警闪段用的是 CSS @keyframes 而不是 element.animate() —— WebKit 不会释放跑过
 * 脚本动画的元素, 每来一条告警就永久多占一块内存。所以 keyframes 由
 * `flashKeyframes()` 生成 (纯函数, 能在 node 里测), 这里只负责**注入一次**。
 *
 * 为什么不用一个 .css 文件: 那三条 keyframes 的曲线是算出来的 (pulseFrames),
 * 写死在 css 里就等于把「闪几下、闪多亮」从可测的纯函数变成两处各写一遍。
 */

import { flashKeyframes } from '@meng/ui'

const ID = 'meng-motion-keyframes'

/** 幂等: 重复调用 (热更新、多个组件各自调用) 只注入一次。 */
export function ensureMotionKeyframes(): void {
  if (typeof document === 'undefined') return
  if (document.getElementById(ID) !== null) return
  const style = document.createElement('style')
  style.id = ID
  style.textContent = flashKeyframes()
  document.head.append(style)
}
