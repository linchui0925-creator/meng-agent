import { toolTitle, type RunPart, type RunStep, type ToolCall } from './conversation.ts'

export interface RunActivity {
  /** 动作本身，例如「编辑文件」。 */
  label: string
  /** 动作对象，例如 `panel.tsx`；没有可靠对象时为空。 */
  detail: string
}

const TOOL_LABELS: Readonly<Record<string, string>> = {
  read: '读取文件',
  write: '写入文件',
  edit: '编辑文件',
  bash: '运行命令',
  fetch: '访问网页',
  search: '搜索内容',
  ask: '请求确认',
}

const DETAIL_KEYS = [
  'file_path',
  'path',
  'description',
  'command',
  'query',
  'url',
  'pattern',
  'question',
] as const

function lastStep(parts: readonly RunPart[]): RunStep | undefined {
  for (let index = parts.length - 1; index >= 0; index--) {
    const part = parts[index]
    if (part?.kind === 'step') return part
  }
  return undefined
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts.at(-1) ?? path
}

function toolDetail(tool: ToolCall): string {
  const args = tool.args && typeof tool.args === 'object'
    ? tool.args as Record<string, unknown>
    : {}
  for (const key of DETAIL_KEYS) {
    const value = args[key]
    if (typeof value !== 'string' || value.trim() === '') continue
    const raw = value.trim()
    if (key === 'file_path' || key === 'path') return basename(raw)
    if (raw.length > 64) return `${raw.slice(0, 63)}…`
    return raw
  }
  const title = toolTitle(tool)
  return title.length > 64 ? `${title.slice(0, 63)}…` : title
}

function stepTools(parts: readonly RunPart[]): ToolCall[] {
  return parts.flatMap((part) => part.kind === 'step' ? part.tools : [])
}

/** 运行条的当前动作。只报已经发生的事实，不猜模型内部意图。 */
export function latestRunActivity(parts: readonly RunPart[]): RunActivity {
  const step = lastStep(parts)
  if (step === undefined) return { label: '准备任务', detail: '' }
  const running = [...step.tools].reverse().find((tool) => tool.status === 'running')
  const tool = running ?? step.tools.at(-1)
  if (tool !== undefined) {
    return { label: TOOL_LABELS[tool.tool] ?? toolTitle(tool), detail: toolDetail(tool) }
  }
  return { label: '整理下一步', detail: '' }
}

/** 完成态只聚合动作类型，不在标题里重放每一步或工具数量。 */
export function completedRunSummary(parts: readonly RunPart[]): string {
  const labels = [...new Set(stepTools(parts).map((tool) => TOOL_LABELS[tool.tool] ?? toolTitle(tool)))]
  if (labels.length === 0) return '生成回复'
  const shown = labels.slice(0, 3)
  return `${shown.join(' · ')}${labels.length > 3 ? ` · 等 ${labels.length} 项` : ''}`
}

export interface FollowScrollInput {
  currentTop: number
  scrollHeight: number
  clientHeight: number
  previousHeight: number
  following: boolean
}

/**
 * 贴底跟随只补「这次增长的高度差」，不反复把 scrollTop 写成 scrollHeight。
 * 这样浏览器锚定、流式重排和手动滚动不会互相抢位置。
 */
export function nextFollowScrollTop(input: FollowScrollInput): number {
  const { currentTop, scrollHeight, clientHeight, previousHeight, following } = input
  if (!following || clientHeight <= 0) return currentTop
  const bottom = Math.max(0, scrollHeight - clientHeight)
  if (previousHeight <= 0) return bottom
  const growth = scrollHeight - previousHeight
  if (growth > 0) return Math.min(bottom, currentTop + growth)
  if (scrollHeight - currentTop - clientHeight <= 2) return bottom
  return currentTop
}
