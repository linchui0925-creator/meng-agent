/**
 * @meng/plugin-tool-fs —— read / write / edit, 对齐 dsh-tool-fs。
 *
 * 薄壳纪律: 本文件**不许 import node:fs**。真活在 ctx.fs (seam) 里,
 * 这里只做三件事: 工具名 + JSON Schema + 上限与渲染。
 * 参数一律 snake_case (file_path / old_string / replace_all) ——
 * 模型见过这些 schema (dsh 与 Claude Code 同款), 迁移成本为零。
 *
 * 上限抄 dsh 默认值, 不自创:
 *   readLimit          2000 行   一次 read 的默认与最大行数
 *   readMaxLineLength  2000 字符 单行截断 (带说明后缀)
 *   readMaxBytes       51200     50KB 字节上限, 溢出 → footer 提示用 offset 继续
 *   readMaxChars       16000     本次返回总字符上限, 含行号和续读 footer
 * 旧项目 P95 慢的根因就是工具回显太大 (旧 maxReadBytes 是这里的 4 倍)。
 * 不实现 spill: 超了就明确告诉模型"已截断", 模型要看全量就分段读。
 */

import { defineInvariant, type Ctx, type Disposer } from '@meng/core'
import { FsError, type FsCallOptions, type FsService, type ReadResult } from '@meng/fs'
import { hasAvailableTool, type PromptService } from '@meng/prompt'
import type { SessionService } from '@meng/session'
import type { ToolCall, ToolDef, ToolResult, ToolService } from '@meng/tools'

export const name = 'meng-plugin-tool-fs'
export const inject = ['tools', 'fs', 'prompt']

export interface Config {
  readLimit?: number
  readMaxLineLength?: number
  readMaxBytes?: number
  readMaxChars?: number
}

const ok = (text: string, meta: Omit<ToolResult, 'ok' | 'text'> = {}): ToolResult => ({ ok: true, text, ...meta })
const fail = (error: string, meta: Omit<ToolResult, 'ok' | 'text' | 'error'> = {}): ToolResult => ({ ok: false, text: '', error, ...meta })

/**
 * 把"本次调用已获批准越界"这件事从 call 上取出来交给 seam。
 *
 * 这一行是审批能真正生效的**唯一**通路: 用户在工具执行前点了"允许",
 * 凭据挂在 call 上; 围栏在 seam 里, 它只看得到 opts。少了这一行,
 * 界面会说"已允许", 而工具照样报越界。
 */
const optionsOf = (call: ToolCall | undefined, session: SessionService | undefined): FsCallOptions | undefined => {
  const workspace = call?.sessionId ? session?.workspaceOf(call.sessionId) : undefined
  const g = call?.grants
  const out: FsCallOptions = {
    ...(workspace ? { root: workspace } : {}),
    ...(g?.outside === true ? { outside: true } : {}),
    ...(g?.sensitive === true ? { sensitive: true } : {}),
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function errText(err: unknown): string {
  if (err instanceof FsError) return `${err.code}: ${err.message}`
  if (err instanceof Error) return err.message
  return String(err)
}

function failureOf(operation: string, err: unknown, target: string): ToolResult {
  const nodeCode = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : ''
  const code = err instanceof FsError ? err.code : nodeCode
  const status = code === 'FS_OUT_OF_ROOT' || code === 'EACCES' || code === 'EPERM'
    ? 'denied'
    : code === 'FS_NOT_FOUND' || code === 'ENOENT'
      ? 'missing'
      : code === 'FS_NO_MATCH' || code === 'FS_AMBIGUOUS'
        ? 'needs-user'
        : 'failed'
  return fail(`${operation} 失败: ${errText(err)}`, {
    status,
    target,
    evidenceKey: `file:${target}:${code || status}`,
    ...(status === 'missing' || status === 'denied' ? { terminalForTarget: true } : {}),
    ...(status === 'denied'
      ? { nextOptions: ['Request access or choose a path inside the current workspace.'] }
      : status === 'missing'
        ? { nextOptions: ['Verify the path or choose an existing file.'] }
        : status === 'needs-user'
          ? { nextOptions: ['Read the target and provide a unique literal match, or set replace_all deliberately.'] }
          : { nextOptions: ['Use the error text to correct the path, arguments, or file state before retrying.'] }),
  })
}

function toInt(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : undefined
}

export function apply(ctx: Ctx, config: Config = {}): Disposer {
  const tools = ctx.get<ToolService>('tools')
  if (!tools) throw new Error('能力面 tools 未装载')
  const fs = ctx.get<FsService>('fs')
  if (!fs) throw new Error('能力面 fs 未装载')
  const session = ctx.get<SessionService>('session')
  const prompt = ctx.get<PromptService>('prompt')
  if (!prompt) throw new Error('tool-fs 需要 prompt 能力面')

  const readLimit = config.readLimit ?? 2000
  const readMaxLineLength = config.readMaxLineLength ?? 2000
  const readMaxBytes = config.readMaxBytes ?? 51_200
  const readMaxChars = Math.max(512, Math.floor(config.readMaxChars ?? 16_000))

  const defs: ToolDef[] = [
    {
      name: 'read',
      parallelSafe: true,
      scope: {
        target: 'file',
        access: ['read'],
        effect: 'none',
        resultKind: 'evidence',
        useFor: ['Read a known UTF-8 text file, optionally by line range.'],
        notFor: ['Use grep to search unknown locations or glob to discover paths.'],
      },
      description:
        `Read a UTF-8 text file and return line-numbered content. Use offset and limit for large files; each call returns at most ${readLimit} lines, ${Math.floor(readMaxBytes / 1024)}KB, and ${readMaxChars} characters including line numbers and continuation text.`,
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path to the file, resolved by the filesystem backend.' },
          offset: { type: 'number', description: '1-based first line to return. Defaults to 1.' },
          limit: { type: 'number', description: `Maximum number of lines to return. Defaults to ${readLimit}.` },
        },
        required: ['file_path'],
      },
      async handler(args, _ctx, call) {
        try {
          const r = await fs.readText(String(args.file_path ?? ''), optionsOf(call, session))
          const offset = Math.max(1, toInt(args.offset) ?? 1)
          const limit = Math.min(toInt(args.limit) ?? readLimit, readLimit)
          return ok(renderRead(r, offset, limit, readMaxLineLength, readMaxBytes, readMaxChars), {
            status: 'ok', target: r.rel, evidenceKey: `file:${r.rel}:read`,
          })
        } catch (err) {
          return failureOf('read', err, String(args.file_path ?? ''))
        }
      },
    },

    {
      name: 'write',
      scope: {
        target: 'file',
        access: ['write'],
        effect: 'local',
        resultKind: 'file',
        useFor: ['Create a file or replace its full contents.'],
        notFor: ['Use edit for a localized replacement in an existing file.'],
      },
      description:
        'Create or fully replace a UTF-8 text file. Parent directories are created automatically.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path to the file, resolved by the filesystem backend.' },
          content: { type: 'string', description: 'Full UTF-8 text content to write.' },
        },
        required: ['file_path', 'content'],
      },
      mutates: true,
      async handler(args, _ctx, call) {
        try {
          const content = String(args.content ?? '')
          const r = await fs.writeText(String(args.file_path ?? ''), content, optionsOf(call, session))
          return ok(`已${r.operation === 'create' ? '创建' : '更新'} ${r.rel} (${r.bytes} 字节)`, {
            status: 'ok', target: r.rel, evidenceKey: `file:${r.rel}:write`,
          })
        } catch (err) {
          return failureOf('write', err, String(args.file_path ?? ''))
        }
      },
    },

    {
      name: 'edit',
      scope: {
        target: 'file',
        access: ['write'],
        effect: 'local',
        resultKind: 'file',
        useFor: ['Replace a literal block in an existing text file.'],
        notFor: ['Use write when replacing the whole file is simpler and intentional.'],
      },
      description:
        'Edit an existing UTF-8 text file by replacing literal text. old_string must be unique unless replace_all is true.',
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Path to the file, resolved by the filesystem backend.' },
          old_string: { type: 'string', description: 'Literal text to replace. Must be non-empty.' },
          new_string: { type: 'string', description: 'Literal replacement text. Use an empty string to delete the match.' },
          replace_all: { type: 'boolean', description: 'Replace all matches. Defaults to false; false requires a unique match.' },
        },
        required: ['file_path', 'old_string', 'new_string'],
      },
      mutates: true,
      async handler(args, _ctx, call) {
        try {
          const r = await fs.editText(
            String(args.file_path ?? ''),
            String(args.old_string ?? ''),
            String(args.new_string ?? ''),
            args.replace_all === true,
            optionsOf(call, session),
          )
          return ok(`已替换 ${r.replaced} 处 (${r.rel})`, {
            status: 'ok', target: r.rel, evidenceKey: `file:${r.rel}:edit`,
          })
        } catch (err) {
          return failureOf('edit', err, String(args.file_path ?? ''))
        }
      },
    },
  ]

  const disposers = defs.map((def) => ctx.effect(() => tools.register(def)))
  const promptDisposers = [
    ctx.effect(() => prompt.section({
      id: 'tool:read',
      order: 101,
      render: (_ctx, input) => hasAvailableTool(input, ['read'])
        ? 'read: inspect text files. Independent reads may run together in one tool batch; use offset and limit for large files.'
        : '',
    })),
    ctx.effect(() => prompt.section({
      id: 'tool:write-edit',
      order: 102,
      render: (_ctx, input) => {
        if (!hasAvailableTool(input, ['write', 'edit'])) return ''
        return 'write: create or fully replace a file. edit: replace literal text in an existing file.'
      },
    })),
  ]
  return () => {
    for (const off of disposers.reverse()) off()
    for (const off of promptDisposers.reverse()) off()
  }
}


export function renderRead(
  r: ReadResult,
  offset: number,
  limit: number,
  maxLineLength: number,
  maxBytes: number,
  maxChars = 16_000,
): string {
  const slice = r.lines.slice(offset - 1, offset - 1 + limit)
  const header = `${r.rel} (共 ${r.totalLines} 行)`
  const body: string[] = []
  const footerReserve = 180
  const bodyBudget = Math.max(0, maxChars - header.length - footerReserve)
  let chars = 0
  let bytes = 0
  let stopAt = 0
  let stopReason: 'bytes' | 'chars' | 'lines' = 'lines'

  for (let i = 0; i < slice.length; i++) {
    let line = slice[i] ?? ''
    if (line.length > maxLineLength) line = line.slice(0, maxLineLength) + '… [single line truncated]'
    const rendered = `${offset + i}\t${line}`
    const cost = Buffer.byteLength(rendered)
    if (bytes + cost > maxBytes) {
      stopAt = offset + i
      stopReason = 'bytes'
      break
    }
    const nextChars = chars + (body.length > 0 ? 1 : 0) + rendered.length
    if (nextChars > bodyBudget) {
      stopAt = offset + i
      stopReason = 'chars'
      break
    }
    bytes += cost
    chars = nextChars
    body.push(rendered)
  }

  const nextOffset = stopAt > 0 ? stopAt : offset + slice.length
  const remaining = Math.max(0, r.totalLines - (nextOffset - 1))
  const footers: string[] = []
  if (stopReason === 'bytes' && stopAt > 0) {
    footers.push(`… reached ${maxBytes}-byte limit; ${remaining} lines remain. Continue with offset=${nextOffset}.`)
  } else if (stopReason === 'chars' && stopAt > 0) {
    footers.push(`… reached ${maxChars}-character limit; ${remaining} lines remain. Continue with offset=${nextOffset}.`)
  } else if (remaining > 0) {
    footers.push(`… ${remaining} lines remain. Continue with offset=${nextOffset}.`)
  }

  const text = [header, ...body, ...footers].join('\n')
  if (text.length <= maxChars) return text
  const suffix = `… ${maxChars}-character limit reached. Continue with offset=${nextOffset}.`
  return `${text.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`
}

export const invariant = defineInvariant('@meng/plugin-tool-fs', [
  {
    id: 'tools-registered',
    run(ctx) {
      const tools = ctx.get<ToolService>('tools')
      if (!tools) throw new Error('能力面 tools 未装载')
      const names = tools.list().map((t) => t.name)
      for (const required of ['read', 'write', 'edit']) {
        if (!names.includes(required)) throw new Error(`文件工具 ${required} 未注册`)
      }
    },
  },
])
