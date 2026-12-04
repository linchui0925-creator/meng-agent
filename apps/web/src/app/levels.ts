/**
 * 等级色与读数格式 —— 状态岛、输入框上下文环、上下文面板共用同一套口径。
 *
 * 为什么要有「等级」这一层: 一个百分比本身不带情绪, 用户要的是「现在要不要管它」。
 * 三档够了: ok 不用管 / warning 该看一眼 / critical 已经顶到阈值。
 *
 * 硬规矩: 等级色**只表达等级**。
 *   · 「可点」是 accent, 「正在动」是 live —— 三件事混在一个色里用户就得靠猜。
 *   · 细线 (环 / 条 / 点) 用 -fill, 文字用 -text, 画在玻璃面上用 -on-glass。
 *
 * 阈值 70 / 90 是刻意选的: 自动压缩阈值通常在 80~90% 之间, 70% 开始提醒
 * 正好留出「手动整理」的时间窗; 到 90% 再不处理就只能等自动压缩了。
 */

export type Level = 'ok' | 'warning' | 'critical'

export function levelOf(percent: number): Level {
  if (!Number.isFinite(percent)) return 'ok'
  if (percent >= 90) return 'critical'
  if (percent >= 70) return 'warning'
  return 'ok'
}

/** 环 / 条 / 点这类细线。 */
export function levelFill(level: Level): string {
  return `var(--meng-alias-level-${level}-fill)`
}

/** 文字。 */
export function levelText(level: Level): string {
  return `var(--meng-alias-level-${level}-text)`
}

/** 画在玻璃面上 (岛、面板、输入框)。 */
export function levelOnGlass(level: Level): string {
  return `var(--meng-alias-level-${level}-on-glass)`
}

export const LEVEL_LABEL: Record<Level, string> = {
  ok: '正常',
  warning: '偏高',
  critical: '已到阈值',
}

/** `12345` → `12K`。1024 进制, 和设置页 / 上下文面板同一个口径。 */
export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0'
  if (value >= 1_000_000) return `${Math.round((value / 1_000_000) * 10) / 10}M`
  if (value >= 1000) return `${Math.round(value / 1024)}K`
  return String(Math.round(value))
}
