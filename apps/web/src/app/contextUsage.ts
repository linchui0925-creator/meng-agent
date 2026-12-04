import type { ContextTokenUsage } from './layout.ts'
import { formatTokens } from './levels.ts'

/**
 * 缓存读数。
 *
 * `inputTokens` 是未命中缓存的输入，`cacheReadTokens` 是命中量；
 * 所以命中率 = 命中 / (命中 + 新输入)。没有缓存字段时不编造 0。
 */
export function cacheUsageText(usage: ContextTokenUsage | undefined): string | undefined {
  if (usage === undefined) return undefined
  const read = usage.cacheReadTokens
  const input = usage.inputTokens
  const write = usage.cacheWriteTokens
  if (read === undefined && write === undefined) return undefined
  const parts: string[] = []
  if (read !== undefined) {
    parts.push(`命中 ${formatTokens(read)}`)
    const total = read + (input ?? 0)
    if (total > 0) parts.push(`命中率 ${Math.round((read / total) * 100)}%`)
  }
  if (write !== undefined && write > 0) parts.push(`写入 ${formatTokens(write)}`)
  return parts.join(' · ')
}
