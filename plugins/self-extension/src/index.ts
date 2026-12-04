import { relative, resolve } from 'node:path'

import type { Ctx, Disposer } from '@meng/core'
import { hasAvailableTool, type PromptService } from '@meng/prompt'
import type { SessionEvent, SessionService } from '@meng/session'
import type { PreDecision, ToolCall, ToolDef } from '@meng/tools'

export const name = 'meng-plugin-self-extension'
export const inject = ['session', 'tools', 'prompt']

const SELF_MODIFY_RES = [
  /(?:改造|定制|美化|重做|调整|修改|升级|增加|添加|删除|去掉).{0,18}(?:梦|你自己|你的(?:界面|侧栏|侧边栏|左侧栏|右侧栏|导航|输入框|首页|设置页|主题)|梦的(?:界面|侧栏|侧边栏|左侧栏|右侧栏|导航|输入框|首页|设置页|主题))/i,
  /(?<!交)(?:给|为)\s*(?:梦|你(?:自己)?)(?:的)?/i,
  /(?:你|梦).{0,10}(?:自己|给自己).{0,8}(?:加|做|改|换|实现)/i,
]
export function isSelfExtensionRequest(text: string): boolean {
  return SELF_MODIFY_RES.some((pattern) => pattern.test(text.trim()))
}

export function apply(ctx: Ctx): Disposer {
  const session = ctx.get<SessionService>('session')
  const prompt = ctx.get<PromptService>('prompt')
  const tools = ctx.get<{ call(input: any): Promise<{ ok: boolean; text: string; error?: string; value?: unknown }> }>('tools')
  if (!session || !prompt || !tools) throw new Error('self-extension 需要 session / tools / prompt')
  const active = (sessionId: string): boolean => {
    const turn = latestTurn(session.read(sessionId))
    if (!turn) return false
    const text = (turn.data as { text?: unknown }).text
    return typeof text === 'string' && isSelfExtensionRequest(text)
  }

  const offPrompt = prompt.runtimeSection({
    id: 'task/self-extension',
    order: 108,
    render: (_ctx, input) => {
      if (!input?.sessionId || !active(input.sessionId) || !hasAvailableTool(input, ['studio_create'])) return ''
      return [
        '<self-extension>',
        'This request changes Dream itself. Deliver the change as a plugin through Plugin Studio.',
        'No plugin scaffold is created automatically. Call studio_create explicitly with the intended id, kind, output directory, UI mode, and slot.',
        'For a fullstack sidebar feature, use kind=fullstack, slot=sidebar.panellist, and uiMode=feature; the generated template already wires UI routing, browser invoke(), the backend web op, and the AI tool.',
        'Use the plugin toolchain for validation, packaging and installation. Its results are the evidence for what was actually installed.',
        'Host frontend or backend source is outside plugin scope. If a general slot, capability, or event contract is missing, ask for approval before changing host core.',
        'Studio workflow steps are implementation details; they do not need to be copied into the task Todo.',
        'Frontend changes may hot-inject. Backend or profile changes may require a Dream restart; report the runtime status returned by the installation result.',
        '</self-extension>',
      ].join('\n')
    },
  })

  const offGuard = ctx.on('tools/pre-execute', (call: ToolCall, _def: ToolDef, next: () => Promise<PreDecision>): Promise<PreDecision> | PreDecision => {
    if (!call.sessionId || !active(call.sessionId)) return next()

    // 只保留真正的安全边界：允许模型自由读/搜/运行，但把宿主源码写入改成一次性确认。
    if (call.name === 'edit' || call.name === 'write') {
      const file = typeof call.args.file_path === 'string' ? call.args.file_path : ''
      if (!file) return deny('edit/write is missing file_path, so the plugin directory cannot be verified.')
      if (inPluginPath(session, call.sessionId, file)) return next()
      return {
        allow: 'ask' as const,
        reason: `This changes a host file outside the plugin directory: ${file}. Allow it only when a general slot, capability, or event contract is missing; do not put feature-specific logic in host core.`,
      }
    }

    if (call.name === 'studio_create' || call.name === 'studio_adapt') {
      const output = typeof call.args.output === 'string' ? call.args.output : ''
      if (!inPluginPath(session, call.sessionId, output)) {
        return deny('Plugin Studio output must be under the current workspace plugins/ directory. Do not write a new plugin into host source.')
      }
    }

    return next()
  }, { priority: 115 })

  return () => {
    offGuard()
    offPrompt()
  }
}

export function inferUiMode(text: string): 'feature' | 'slot' {
  return /(?:很小|小型|微小).{0,12}(?:卡片|圆点|状态点|徽标|按钮|组件)|状态(?:卡片|圆点|状态点|徽标)|悬浮|浮层|宠物|桌宠|badge|widget|ambient/i.test(text)
    ? 'slot'
    : 'feature'
}

function inferSlot(text: string): string {
  if (/(?:左侧|左边|侧边|侧栏|sidebar|panellist)/i.test(text)) return 'sidebar.panellist'
  if (/(?:顶部|顶栏|topbar)/i.test(text)) return 'topbar.actions'
  if (/(?:输入框|编辑器|composer)/i.test(text)) return 'composer.actions'
  if (/(?:首页|主页|home)/i.test(text)) return 'home.actions'
  if (/(?:宠物|悬浮|浮层|桌宠|overlay|pet)/i.test(text)) return 'shell.overlay'
  if (/(?:主面板|主区|main|整页)/i.test(text)) return 'main'
  if (/(?:对话.*装饰|背景装饰|conversation)/i.test(text)) return 'conversation.decorations'
  if (/(?:右栏|右侧|右边|right|标签页|tab)/i.test(text)) return 'sidebar.right.pane.tab'
  return 'settings.section'
}

function inferSlotLabel(text: string): string | undefined {
  const match = /[“"]([^”"\n]{1,24})[”"]/.exec(text)
  const label = match?.[1]?.trim()
  return label || undefined
}

function latestTurn(events: readonly SessionEvent[]): SessionEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'turn/started') return events[i]
  }
  return undefined
}

export function formatScaffoldFiles(files: Array<{ path: string; content: string }>): string {
  return files
    .map((file) => `- ${file.path} · ${Buffer.byteLength(file.content, 'utf8')} B`)
    .join('\n')
}

function inPluginPath(session: SessionService, sessionId: string, value: string): boolean {
  if (!value.trim()) return false
  const root = resolve(session.workspaceOf(sessionId) ?? process.cwd())
  const target = resolve(root, value)
  const rel = relative(root, target).split('\\').join('/')
  return rel !== '..' && !rel.startsWith('../') && rel.startsWith('plugins/')
}

function deny(reason: string): PreDecision {
  return { allow: false, reason }
}
