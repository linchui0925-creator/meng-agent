/**
 * @meng/prompt — 系统提示与运行快照的分区装配。
 *
 * 稳定段（身份、规则、能力边界）进系统提示；Todo、Goal、计划、子代理等
 * 会变化的段单独装配成一份运行快照。两者分开后，状态更新不再改写系统提示前缀。
 */

import { defineInvariant, overridesOf, replaceKey, type Ctx, type Disposer } from '@meng/core'

export const name = 'meng-prompt'
export const inject: string[] = []

export interface PromptRenderInput {
  /** 当前会话号。插件可据此做“本会话不注入”等按会话判断 */
  sessionId?: string
  /** 本轮实际提供给模型的工具名。未传表示渲染方未提供可见性信息。 */
  availableTools?: readonly string[]
}

export function hasAvailableTool(input: PromptRenderInput | undefined, names: readonly string[]): boolean {
  if (input?.availableTools === undefined) return true
  return names.some((name) => input.availableTools?.includes(name) === true)
}

export interface Section {
  id: string
  /** 越小越靠前。系统段 0-99 保留给内核, 插件请用 100+ */
  order: number
  /**
   * 第一个参数仍是宿主能力面 Ctx（保持旧插件兼容），
   * 第二个参数是本次请求上下文。
   */
  render(ctx: Ctx, input?: PromptRenderInput): string | Promise<string>
  /** Optional hard cap for this section in the runtime snapshot. */
  maxChars?: number
}

export interface PromptService {
  /** 注册稳定系统段。 */
  section(section: Section): Disposer
  /** 注册动态运行状态段；只进入 runtime snapshot，不进入系统提示。 */
  runtimeSection(section: Section): Disposer
  /** 渲染稳定系统提示。 */
  render(input?: PromptRenderInput): Promise<string>
  /** 渲染紧凑运行快照；始终包含当前时间，再合并插件运行段。 */
  renderRuntime(input?: PromptRenderInput): Promise<string>
}

export const RUNTIME_SNAPSHOT_PREAMBLE =
  'Current runtime state. This is not a new user request. It supersedes earlier runtime snapshots.'

function escapeClosingRuntimeTag(text: string): string {
  return text.replace(/<\/runtime-snapshot\s*>/gi, '<\\/runtime-snapshot>')
}

export function currentTimeText(now = new Date()): string {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'
  const formatted = new Intl.DateTimeFormat('en-CA', {
    dateStyle: 'full',
    timeStyle: 'long',
    timeZone,
  }).format(now)
  return `<current-time timezone="${timeZone}">${formatted}</current-time>`
}

function truncate(text: string, maxChars: number): string {
  const max = Math.max(0, Math.floor(maxChars))
  if (max === 0) return ''
  if (text.length <= max) return text
  const suffix = `\n[runtime section truncated: ${text.length - max} chars omitted]`
  if (suffix.length >= max) return text.slice(0, max)
  return `${text.slice(0, max - suffix.length)}${suffix}`
}

export function apply(ctx: Ctx, config: { persona?: string; runtimeMaxChars?: number }): Disposer {
  const sections = new Map<string, Section>()
  const runtimeSections = new Map<string, Section>()
  const runtimeMaxChars = Math.max(0, Math.floor(config.runtimeMaxChars ?? 12_000))

  const register = (target: Map<string, Section>, section: Section): Disposer => {
    // 单一所有者资源: 默认后注册者直接失败。只有"声明了 + 用户批准过"的那一行能顶替。
    const registry = overridesOf(ctx)
    const by = registry?.current()
    const key = replaceKey('prompt-section', section.id)
    // 原主可能住在系统段, 也可能住在运行段 —— 顶替后卸载必须还回**原来那张表**,
    // 否则一个运行段会凭空跑到系统提示里 (或反过来)。
    const previousHome = sections.has(section.id)
      ? sections
      : runtimeSections.has(section.id)
        ? runtimeSections
        : undefined
    const previous = previousHome?.get(section.id)
    const previousOwner = registry?.providerOf(key)
    if (previous && !registry?.isApprovedFor(key, by)) {
      throw new Error(`section ${section.id} 重复注册`)
    }
    if (previous && previousHome) {
      registry?.recordShadow({ key, kind: 'prompt-section', target: section.id, by: by ?? 'unknown' })
      previousHome.delete(section.id)
    }
    target.set(section.id, section)
    registry?.recordProvide(key, by)
    return () => {
      if (target.get(section.id) !== section) return
      target.delete(section.id)
      if (previous && previousHome) {
        // 顶替方卸载 = 把位置还给原主, 不是把这个分区删掉
        previousHome.set(section.id, previous)
        registry?.restoreProvide(key, previousOwner)
        return
      }
      registry?.dropProvide(key)
    }
  }

  const renderSections = async (target: Map<string, Section>, input: PromptRenderInput): Promise<string> => {
    const ordered = [...target.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    const parts: string[] = []
    for (const section of ordered) {
      const text = (await section.render(ctx, input)).trim()
      if (!text) continue
      parts.push(section.maxChars === undefined ? text : truncate(text, section.maxChars))
    }
    return parts.filter(Boolean).join('\n\n')
  }

  const service: PromptService = {
    section(section) {
      if (section.order < 100) {
        console.warn(`[meng] section ${section.id} 使用了内核保留区间 order=${section.order}`)
      }
      return register(sections, section)
    },

    runtimeSection(section) {
      return register(runtimeSections, section)
    },

    render(input = {}) {
      return renderSections(sections, input)
    },

    async renderRuntime(input = {}) {
      if (runtimeMaxChars === 0) return ''
      const body = [currentTimeText(), await renderSections(runtimeSections, input)].filter(Boolean).join('\n\n')
      if (!body) return ''
      const prefix = ['<runtime-snapshot>', RUNTIME_SNAPSHOT_PREAMBLE, '', ''].join('\n')
      const suffix = '\n</runtime-snapshot>'
      const bodyBudget = Math.max(0, runtimeMaxChars - prefix.length - suffix.length)
      if (bodyBudget === 0) return ''
      return `${prefix}${escapeClosingRuntimeTag(truncate(body, bodyBudget))}${suffix}`
    },
  }

  if (config.persona) {
    ctx.effect(() =>
      service.section({ id: 'core/persona', order: 10, render: () => config.persona ?? '' }),
    )
  }

  ctx.set('prompt', service)
  return () => {
    sections.clear()
    runtimeSections.clear()
  }
}

export const invariant = defineInvariant('@meng/prompt', [
  {
    id: 'renders',
    run: async (ctx) => {
      const prompt = ctx.get<PromptService>('prompt')
      if (!prompt) throw new Error('能力面 prompt 未注册')
      const text = await prompt.render()
      if (typeof text !== 'string') throw new Error('render() 必须返回字符串')
      const runtime = await prompt.renderRuntime()
      if (typeof runtime !== 'string') throw new Error('renderRuntime() 必须返回字符串')
    },
  },
])
