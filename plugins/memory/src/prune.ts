/**
 * 无模型的工具结果头尾剪枝。
 *
 * 生产路径先执行这一层；如果剪完已低于上下文压力阈值，就完全不调用摘要模型。
 * 原始工具事件仍留在 append-only 会话日志里，这里只改变模型当前看到的表层。
 */
import type { ContentBlock, Message } from '@meng/llm'

export interface PruneOptions {
  thresholdChars: number
  headChars: number
  tailChars: number
}

export interface ToolResultReplacement {
  callId?: string
  originalChars: number
  summary: string
}

export interface PruneResult {
  messages: Message[]
  pruned: number
  beforeChars: number
  afterChars: number
  replacements: ToolResultReplacement[]
}

export const DEFAULT_PRUNE: PruneOptions = {
  thresholdChars: 8192,
  headChars: 4096,
  tailChars: 1024,
}

export function pruneToolResults(
  messages: readonly Message[],
  options: PruneOptions = DEFAULT_PRUNE,
): PruneResult {
  let pruned = 0
  let beforeChars = 0
  let afterChars = 0
  const replacements: ToolResultReplacement[] = []
  const next = messages.map((message) => {
    let changed = false
    const content = message.content.map((block) => {
      if (block.type !== 'tool-result') {
        const size = blockChars(block)
        beforeChars += size
        afterChars += size
        return block
      }
      const text = block.content.map(blockText).join('')
      beforeChars += text.length
      const clipped = clip(text, options)
      if (clipped === text) {
        afterChars += text.length
        return block
      }
      changed = true
      pruned++
      afterChars += clipped.length
      const nonText = block.content.filter((item) => item.type !== 'text')
      replacements.push({
        ...(block.toolCallId ? { callId: block.toolCallId } : {}),
        originalChars: text.length,
        summary: clipped,
      })
      return {
        ...block,
        content: [{ type: 'text', text: clipped } as ContentBlock, ...nonText],
        truncated: true,
        bytes: text.length,
      }
    })
    return changed ? { ...message, content } : message
  })
  return { messages: next, pruned, beforeChars, afterChars, replacements }
}

function clip(text: string, options: PruneOptions): string {
  if (text.length <= options.thresholdChars) return text
  const marker = '\n\n[... tool result middle pruned ...]\n\n'
  return text.slice(0, options.headChars) + marker + text.slice(-options.tailChars)
}

function blockText(block: ContentBlock): string {
  return block.type === 'text' ? block.text : ''
}

function blockChars(block: ContentBlock): number {
  if (block.type === 'text' || block.type === 'reasoning') return block.text.length
  if (block.type === 'tool-call') return block.arguments.length
  if (block.type === 'tool-result') return block.content.map(blockText).join('').length
  if (block.type === 'image') return 4_000
  return 0
}
