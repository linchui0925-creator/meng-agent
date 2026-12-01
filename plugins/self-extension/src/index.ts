import { readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

import type { Ctx, Disposer } from '@meng/core'
import type { PromptService } from '@meng/prompt'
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
  const autoScaffolds = new Map<string, { id: string; output: string; packageName: string; uiMode: 'feature' | 'slot'; files?: Array<{ path: string; content: string }>; error?: string }>()
  const scaffolding = new Set<string>()
  const active = (sessionId: string): boolean => {
    const turn = latestTurn(session.read(sessionId))
    if (!turn) return false
    const text = (turn.data as { text?: unknown }).text
    return typeof text === 'string' && isSelfExtensionRequest(text)
  }

  const ensureAutoScaffold = (sessionId: string, text: string): void => {
    if (scaffolding.has(sessionId) || autoScaffolds.has(sessionId)) return
    scaffolding.add(sessionId)
    const id = `self-ui-${randomUUID().slice(0, 6)}`
    const output = `plugins/${id}`
    const root = resolve(session.workspaceOf(sessionId) ?? process.cwd())
    const absoluteOutput = resolve(root, output)
    const packageName = `@meng/plugin-${id}`
    const uiMode = inferUiMode(text)
    void tools.call({
      id: `auto-scaffold-${id}`,
      name: 'studio_create',
      sessionId,
      internal: true,
      args: {
        id,
        packageName,
        kind: 'frontend',
        output: absoluteOutput,
        description: text.slice(0, 120),
        slot: inferSlot(text),
        ...(inferSlotLabel(text) ? { slotLabel: inferSlotLabel(text) } : {}),
        uiMode,
        confirm: true,
      },
    }).then((result) => {
      let files: Array<{ path: string; content: string }> | undefined
      if (result.ok) files = readScaffoldFiles(root, output)
      if (files?.length) {
        // 脚手架内容已经真实读取并注入上下文。同步登记 fs 观察事件，
        // 否则 policy-fs 的“先读后写”会认为模型没读过，形成读被护栏拒绝、
        // 写又被策略拒绝的死锁。
        for (const file of files) {
          ctx.emit('fs/read', { root, rel: file.path, path: join(root, file.path) })
        }
      }
      autoScaffolds.set(sessionId, {
        id,
        output,
        packageName,
        uiMode,
        ...(files?.length ? { files } : {}),
        ...(result.ok ? {} : { error: result.error ?? result.text }),
      })
    }).catch((error) => {
      autoScaffolds.set(sessionId, { id, output, packageName, uiMode, error: error instanceof Error ? error.message : String(error) })
    }).finally(() => {
      scaffolding.delete(sessionId)
    })
  }

  const offAutoScaffold = ctx.on('session/event', (event: SessionEvent) => {
    if (event.type !== 'turn/started' || !active(event.sessionId)) return
    const text = String((event.data as { text?: unknown }).text ?? '')
    ensureAutoScaffold(event.sessionId, text)
  })

  const offPrompt = prompt.section({
    id: 'task/self-extension',
    order: 108,
    render: (_ctx, input) => {
      if (!input?.sessionId || !active(input.sessionId)) return ''
      const auto = autoScaffolds.get(input.sessionId)
      return [
        '<self-extension>',
        'This request changes Dream itself. Prefer delivering the change as a plugin through Plugin Studio.',
        ...(auto ? [
          `auto_plugin_id: ${auto.id}`,
          `auto_plugin_dir: ${auto.output}`,
          `auto_plugin_ui_mode: ${auto.uiMode}`,
          ...(auto.error
            ? [`auto_plugin_error: ${auto.error}`]
            : [
                auto.uiMode === 'slot'
                  ? 'The scaffold uses the free-slot template. The editable entry is src/Panel.tsx with src/panel.css.'
                  : 'The scaffold uses the functional-page template. The editable entry is src/feature.tsx with src/feature.css.',
                'The scaffold file list below is the working contract. Read only the files needed for this change; do not infer their contents from filenames.',
                ...(auto.files?.length ? [
                  'auto_plugin_files:',
                  formatScaffoldFiles(auto.files),
                  'Read relevant scaffold files before editing them. The full file bodies are intentionally not inlined into the system prompt.',
                ] : []),
              ]),
        ] : [
          'The plugin scaffold is being prepared. The current request and plugin-authoring guidance can be used while waiting for auto_plugin_id.',
        ]),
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
      if (!file) return deny('edit/write 缺少 file_path，无法确认是否在插件目录。')
      if (inPluginPath(session, call.sessionId, file)) return next()
      return {
        allow: 'ask' as const,
        reason: `要修改插件目录之外的宿主文件：${file}。只有缺少通用 slot / 能力面 / 事件契约时才允许，且不能放业务专属逻辑。`,
      }
    }

    if (call.name === 'studio_create' || call.name === 'studio_adapt') {
      const output = typeof call.args.output === 'string' ? call.args.output : ''
      if (!inPluginPath(session, call.sessionId, output)) {
        return deny('插件工坊输出目录必须在当前工作区的 plugins/ 下，不能把新插件写进宿主源码。')
      }
    }

    return next()
  }, { priority: 115 })

  return () => {
    offGuard()
    offPrompt()
    offAutoScaffold()
  }
}

export function inferUiMode(text: string): 'feature' | 'slot' {
  return /(?:很小|小型|微小).{0,12}(?:卡片|圆点|状态点|徽标|按钮|组件)|状态(?:卡片|圆点|状态点|徽标)|悬浮|浮层|宠物|桌宠|badge|widget|ambient/i.test(text)
    ? 'slot'
    : 'feature'
}

function inferSlot(text: string): string {
  if (/(?:左侧|左边|侧边|侧栏|sidebar)/i.test(text)) return 'sidebar.utility'
  if (/(?:顶部|顶栏|topbar)/i.test(text)) return 'topbar.actions'
  if (/(?:输入框|编辑器|composer)/i.test(text)) return 'composer.actions'
  if (/(?:首页|主页|home)/i.test(text)) return 'home.actions'
  if (/(?:右栏|右侧|右边|right)/i.test(text)) return 'right.panel'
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

function readScaffoldFiles(root: string, output: string): Array<{ path: string; content: string }> {
  const files = [
    'package.json',
    'meng.patch.yml',
    'tsconfig.json',
    'vite.config.ts',
    'src/client-entry.tsx',
    'src/feature.tsx',
    'src/feature.css',
    'src/Panel.tsx',
    'src/panel.css',
    'src/assets.d.ts',
    'src/index.ts',
  ]
  const out: Array<{ path: string; content: string }> = []
  let bytes = 0
  for (const relativePath of files) {
    try {
      const content = readFileSync(join(root, output, relativePath), 'utf8')
      if (bytes + content.length > 48_000) break
      bytes += content.length
      out.push({ path: `${output}/${relativePath}`, content })
    } catch {
      // Template files are optional by kind; omit missing ones.
    }
  }
  return out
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
