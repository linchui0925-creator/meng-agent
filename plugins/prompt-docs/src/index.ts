/**
 * prompt-docs —— 三份可编辑提示文档的唯一注入层。
 *
 * 分工刻意固定：
 *   · system.md  梦的默认工作方式，始终注入
 *   · user.md    用户身份和长期偏好，开关控制
 *   · agent.md   当前项目规范，开关控制；兼容 AGENTS.md
 *
 * 插件包本身不会整包进入提示。这里只读取三份明确声明的文档，
 * 并且每次渲染时现读，保存后下一轮立即生效。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import * as z from 'zod'
import { defineInvariant, type Ctx, type Disposer } from '@meng/core'
import type { ConfigService } from '@meng/config'
import type { PromptService } from '@meng/prompt'
import type { SessionEvent, SessionService } from '@meng/session'
import { HttpError, type WebService } from '@meng/web'

export const name = 'meng-plugin-prompt-docs'
export const inject = ['config', 'prompt', 'session']

export const PROMPT_SCOPE = 'prompt-docs'
export const DOC_IDS = ['system', 'user', 'agent'] as const
export type DocId = (typeof DOC_IDS)[number]

const LABELS: Record<DocId, string> = {
  system: '系统提示词',
  user: '身份与偏好',
  agent: '项目规范',
}

export interface Config {
  dir?: string
  maxBytes?: number
}

export interface PromptDoc {
  id: DocId
  label: string
  filename: string
  path: string
  sourcePath: string
  content: string
  enabled: boolean
  switchable: boolean
  source: 'default' | 'file' | 'legacy'
  bytes: number
}

export const DEFAULT_SYSTEM_DOC = `You are Dream, a coding agent working in the user's workspace. Deliver verifiable results.

Operating principles:
- Establish the requested outcome, constraints, and completion criteria. Inspect facts that can be discovered from the workspace; ask only for user-owned decisions.
- Answer simple requests directly. Use plans, todos, goals, or subagents when the task requires them.
- Read the relevant code before changing it. Keep changes within the task scope.
- Use file tools for files, search tools for discovery, and command execution for commands, tests, builds, and Git.
- For investigations, define the question, inspect the repository structure, narrow the search with keywords, and read only relevant ranges. Stop when the evidence is sufficient.
- Reuse successful results while they remain current. Use concrete tool errors to choose the next action.
- Run relevant verification before reporting completion. State clearly which checks were not run.
- During long work, make each progress update add a new fact, action, or result; let phase changes appear through concrete progress.`

export function renderPromptDoc(doc: PromptDoc): string {
  const content = doc.content.trim()
  if (!content) return ''
  const tag = doc.id === 'system'
    ? 'system-document'
    : doc.id === 'user'
      ? 'user-document'
      : 'project-document'
  const safe = content.replace(new RegExp(`</${tag}>`, 'gi'), `<\\/${tag}>`)
  return [
    `<${tag} source="${escapeAttr(doc.sourcePath)}" filename="${escapeAttr(doc.filename)}">`,
    safe,
    `</${tag}>`,
  ].join('\n')
}

export function apply(ctx: Ctx, config: Config = {}): Disposer {
  const prompt = ctx.get<PromptService>('prompt')
  const session = ctx.get<SessionService>('session')
  const configService = ctx.get<ConfigService>('config')
  if (!prompt || !session || !configService) throw new Error('prompt-docs 需要 config / prompt / session')

  const dataDir = resolve(config.dir ?? process.env['MENG_DATA_DIR'] ?? '.meng')
  const promptsDir = join(dataDir, 'prompts')
  const maxBytes = Math.max(1024, Math.floor(config.maxBytes ?? 64 * 1024))
  const scope = configService.scope(PROMPT_SCOPE)
  const offConfig = scope.declare({
    userEnabled: z.boolean().default(false).meta({
      description: '把 user.md 注入系统提示；关闭后只保留文件，不注入。',
    }),
    agentEnabled: z.boolean().default(false).meta({
      description: '把当前项目的 agent.md（兼容 AGENTS.md）注入系统提示。',
    }),
  })

  ensureInitialDocs(promptsDir)

  const enabledOf = (id: DocId): boolean => {
    if (id === 'system') return true
    return scope.get<boolean>(id === 'user' ? 'userEnabled' : 'agentEnabled') === true
  }

  const defaultWorkspace = (): string => {
    const root = configService.scope('sandbox').get<string>('root')
    return resolve(root?.trim() || process.cwd())
  }

  const docOf = (id: DocId, workspace = defaultWorkspace()): PromptDoc => {
    const target = targetOf(id, promptsDir, workspace)
    const raw = readText(target.readPath, maxBytes)
    const fallback = id === 'system' && raw === undefined ? DEFAULT_SYSTEM_DOC : ''
    const content = raw ?? fallback
    return {
      id,
      label: LABELS[id],
      filename: basename(target.path),
      path: target.path,
      sourcePath: target.readPath,
      content,
      enabled: enabledOf(id),
      switchable: id !== 'system',
      source: raw === undefined ? (id === 'system' ? 'default' : target.source) : target.source,
      bytes: Buffer.byteLength(content, 'utf8'),
    }
  }

  const saveDoc = (id: DocId, content: string): PromptDoc => {
    if (Buffer.byteLength(content, 'utf8') > maxBytes) {
      throw new HttpError('bad-request', `${id}.md 超过 ${maxBytes} 字节上限`)
    }
    const target = targetOf(id, promptsDir, defaultWorkspace())
    writeAtomic(target.path, content)
    return docOf(id, defaultWorkspace())
  }

  const offSystem = prompt.section({
    id: 'docs/system',
    order: 110,
    render: () => renderPromptDoc(docOf('system')),
  })
  const offUser = prompt.section({
    id: 'docs/user',
    order: 111,
    render: () => enabledOf('user') ? renderPromptDoc(docOf('user')) : '',
  })
  const offAgent = prompt.runtimeSection({
    id: 'docs/agent',
    order: 112,
    render: (_ctx, input) => {
      if (!enabledOf('agent') || !input?.sessionId) return ''
      const workspace = session.workspaceOf(input.sessionId)
      return workspace ? renderPromptDoc(docOf('agent', workspace)) : ''
    },
  })

  const webOffs: Disposer[] = []
  let boundWeb: WebService | undefined
  const bindWeb = (web: WebService): void => {
    if (boundWeb === web) return
    boundWeb = web
    webOffs.push(web.op('prompt.docs.list', () => {
      const workspace = defaultWorkspace()
      return {
        maxBytes,
        workspace,
        docs: DOC_IDS.map((id) => docOf(id, workspace)),
      }
    }))
    webOffs.push(web.op('prompt.docs.save', (payload) => {
      const id = docIdOf(payload.id)
      return saveDoc(id, String(payload.content ?? ''))
    }))
    webOffs.push(web.op('prompt.docs.toggle', async (payload) => {
      const id = docIdOf(payload.id)
      if (id === 'system') throw new HttpError('bad-request', 'system.md 始终注入，不能关闭')
      const enabled = payload.enabled === true
      await configService.set(PROMPT_SCOPE, id === 'user' ? 'userEnabled' : 'agentEnabled', enabled)
      return docOf(id)
    }))
  }

  const existingWeb = ctx.get<WebService>('web')
  if (existingWeb) bindWeb(existingWeb)
  const offWebRegistered = ctx.on('capability/registered', (capability: string, value: unknown) => {
    if (capability === 'web') bindWeb(value as WebService)
  })
  const offWebUnregistered = ctx.on('capability/unregistered', (capability: string) => {
    if (capability !== 'web') return
    for (const off of webOffs.splice(0).reverse()) off()
    boundWeb = undefined
  })

  return () => {
    offWebUnregistered()
    offWebRegistered()
    for (const off of webOffs.splice(0).reverse()) off()
    offAgent()
    offUser()
    offSystem()
    offConfig()
  }
}


export const invariant = defineInvariant('@meng/plugin-prompt-docs', [{
  id: 'prompt-capability-ready',
  run(ctx) {
    if (!ctx.get('prompt')) throw new Error('prompt 能力面缺失')
    if (!ctx.get('config')) throw new Error('config 能力面缺失')
  },
}])

function ensureInitialDocs(promptsDir: string): void {
  ensureFile(join(promptsDir, 'system.md'), `${DEFAULT_SYSTEM_DOC}\n`)
  ensureFile(join(promptsDir, 'user.md'), '')
}

function ensureFile(file: string, content: string): void {
  if (existsSync(file)) return
  try {
    writeAtomic(file, content)
  } catch (error) {
    console.warn(`[meng] prompt-docs 初始化失败 (${file}): ${error instanceof Error ? error.message : String(error)}`)
  }
}

function targetOf(id: DocId, promptsDir: string, workspace: string): { path: string; readPath: string; source: 'file' | 'legacy' } {
  if (id === 'system') {
    const path = join(promptsDir, 'system.md')
    return { path, readPath: path, source: 'file' }
  }
  if (id === 'user') {
    const path = join(promptsDir, 'user.md')
    return { path, readPath: path, source: 'file' }
  }
  const preferred = join(workspace, 'agent.md')
  if (existsSync(preferred)) return { path: preferred, readPath: preferred, source: 'file' }
  const legacy = join(workspace, 'AGENTS.md')
  if (existsSync(legacy)) return { path: preferred, readPath: legacy, source: 'legacy' }
  return { path: preferred, readPath: preferred, source: 'file' }
}

function readText(file: string, maxBytes: number): string | undefined {
  try {
    if (!existsSync(file) || !statSync(file).isFile()) return undefined
    const bytes = readFileSync(file)
    if (bytes.length <= maxBytes) return bytes.toString('utf8')
    return `${bytes.subarray(0, maxBytes).toString('utf8')}\n\n[文档已截断到 ${maxBytes} 字节]`
  } catch (error) {
    console.warn(`[meng] prompt-docs 读取失败 (${file}): ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

function writeAtomic(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, file)
}

function docIdOf(value: unknown): DocId {
  if (value === 'system' || value === 'user' || value === 'agent') return value
  throw new HttpError('bad-request', 'id 只能是 system / user / agent')
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
