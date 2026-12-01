/**
 * @meng/fs —— 文件能力面 (seam)。
 *
 * 抄 dsh 的分层真相: 19 个 dsh-tool-* 是薄壳, 真活在 ctx.fs / ctx.shell / ctx.jobs
 * 这些 seam 里。工具不许 import node:fs —— 这条将来进 lint。
 * 这样托管版换一个 fs 提供方 (只读 / 虚拟 / 远端), 工具一行都不用改。
 *
 * 两类入口:
 *   - 读: readText / stat / listDir。读成功会广播 `fs/read`
 *     (观察策略靠它记账"模型读过什么")
 *   - 写: writeText / editText。写之前必过两个**单决策槽**:
 *       fs/write-intent / fs/edit-intent
 *     占槽的策略可以抛错否决 (FS_NOT_OBSERVED / FS_SENSITIVE / FS_OUT_OF_ROOT)。
 *     没人占槽 = 裸提供方 = 无条件写 —— "先读后写"是部署决策, 不是硬编码。
 *
 * 路径围栏在这里就有一道 (越界抛 FS_OUT_OF_ROOT), 不是因为不信任策略插件,
 * 而是纵深防御: 哪天策略被卸载, 工具本身也读不到 root 之外。
 */

import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { sandboxMode, sandboxRoot } from '@meng/config'
import { defineInvariant, type Ctx, type Disposer } from '@meng/core'

export const name = 'meng-fs'
export const inject: string[] = []

/** 带错误码的异常: 工具层据此给模型回可操作的错误信息 */
export class FsError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

export interface FsStat {
  exists: boolean
  isFile: boolean
  isDir: boolean
  size: number
  mtimeMs: number
}

/** read 的原始产物。截断/行号/字节上限是 tool-fs 的职责, seam 只管读 */
export interface ReadResult {
  /** 相对 root 的路径 —— 给模型看, 不回显宿主机绝对路径 */
  rel: string
  totalLines: number
  lines: string[]
}

export interface WriteResult {
  rel: string
  operation: 'create' | 'update'
  bytes: number
}

export interface EditResult {
  rel: string
  replaced: number
}

export interface FsIntent {
  kind: 'write' | 'edit'
  /** 绝对路径, seam 与策略内部用 */
  path: string
  /** 本次调用实际使用的根目录，权限记账必须按它隔离。 */
  root: string
  /** 相对 root */
  rel: string
  /** 目标文件当前是否存在 (先读后写策略的判断依据) */
  exists: boolean
  /**
   * 本次写入的授权凭据, 由 seam 从 `FsCallOptions` 原样带下来。
   *
   * 策略层 (policy-fs) 拿到的只有 intent —— 它分不清"越界且没批准"和
   * "越界但用户刚点了允许"。凭据放在这里, 它才判得出来。少了这个字段,
   * 审批就是个摆设: 界面说允许, 策略照样拒。
   */
  granted?: FsCallOptions
}

/**
 * 一次调用的授权。由工具从 `ToolCall.grants` 透传下来。
 *
 * 为什么围栏要接受"这次可以越界"而不是读一个全局开关: 批准是**针对这一次调用**
 * 的, 全局开关会让一次批准顺带放开同时跑着的别的调用。
 */
export interface FsCallOptions {
  /** 本次调用的会话工作区；缺省仍使用全局 sandbox.root。 */
  root?: string
  /** 本次调用已获批准越过工作区 (读写工作区外) */
  outside?: boolean
  /** 本次调用已获批准写敏感路径 (由审批层写入) */
  sensitive?: boolean
}

export interface FsService {
  readonly root: string
  /** 解析并围栏。越界且未获授权时抛 FS_OUT_OF_ROOT */
  resolve(input: string, opts?: FsCallOptions): string
  stat(rel: string, opts?: FsCallOptions): Promise<FsStat>
  readText(rel: string, opts?: FsCallOptions): Promise<ReadResult>
  writeText(rel: string, content: string, opts?: FsCallOptions): Promise<WriteResult>
  editText(
    rel: string,
    oldString: string,
    newString: string,
    replaceAll: boolean,
    opts?: FsCallOptions,
  ): Promise<EditResult>
  listDir(rel: string, opts?: FsCallOptions): Promise<Array<{ name: string; dir: boolean; size: number }>>
}

export interface Config {
  root?: string
}

/** 纯函数版围栏。invariant 用它自检, 不走工具管线 */
export function isWithin(root: string, target: string): boolean {
  const base = resolve(root)
  const abs = resolve(base, target)
  const rel = relative(base, abs)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export function apply(ctx: Ctx, config: Config = {}): Disposer {
  /**
   * 工作区根 —— **每次调用现读**, 不是启动时抓一次。
   *
   * 这里曾经是 `const root = resolve(...)`, 于是设置页改了工作区必须重启进程
   * 才生效。但"根"只是一条路径: 围栏比较、`relative()` 换算、mkdir 全是每次
   * 现算的, 没有任何东西要求它是常量。抓一次纯粹是实现顺手, 代价却是让用户
   * 以为"这个设置不生效" —— 而那时它确实不生效。
   *
   * 唯一真需要"提前做"的是目录本身 (mkdir), 那也在写的时候按需做。
   */
  const rootOf = (opts?: FsCallOptions): string => resolve(opts?.root ?? config.root ?? sandboxRoot(ctx))

  /**
   * 这次调用能不能出工作区。
   *
   * 两个来源: 本次调用的授权凭据 (用户刚点了"允许"), 或者权限模式本身是
   * `full` (绝对权限 —— 它连围栏都不设, 所以也不存在"越界"这回事)。
   */
  const outsideAllowed = (opts?: FsCallOptions): boolean =>
    opts?.outside === true || sandboxMode(ctx) === 'full'

  function safeResolve(input: unknown, opts?: FsCallOptions): string {
    const raw = String(input ?? '')
    if (!raw) throw new FsError('FS_EMPTY_PATH', '缺少路径参数')
    const root = rootOf(opts)
    const abs = resolve(root, raw)
    if (!outsideAllowed(opts) && !isWithin(root, raw)) {
      // 不回显绝对路径: 那等于把宿主机目录结构泄露给模型
      throw new FsError('FS_OUT_OF_ROOT', `路径越界: ${raw} 不在工作区内`)
    }
    return abs
  }

  /**
   * 给模型看的相对路径。**越界时给绝对路径** —— `../../../etc/hosts` 这种
   * 相对串既难读又容易被模型当成"工作区内的 etc/hosts"再拼一次。
   */
  const relOf = (abs: string, root: string): string => {
    return isWithin(root, abs) ? relative(root, abs) || '.' : abs
  }

  async function statAbs(abs: string): Promise<FsStat> {
    try {
      const s = await stat(abs)
      return { exists: true, isFile: s.isFile(), isDir: s.isDirectory(), size: s.size, mtimeMs: s.mtimeMs }
    } catch {
      return { exists: false, isFile: false, isDir: false, size: 0, mtimeMs: 0 }
    }
  }

  const service: FsService = {
    // getter 而不是字段: 工作区在设置页里改了, 读它的人应该拿到新的那个
    get root() {
      return rootOf()
    },
    resolve: (input: string, opts?: FsCallOptions) => safeResolve(input, opts),

    async stat(rel, opts) {
      return statAbs(safeResolve(rel, opts))
    },

    async readText(rel, opts) {
      const abs = safeResolve(rel, opts)
      const root = rootOf(opts)
      const raw = await readFile(abs, 'utf8')
      const out: ReadResult = {
        rel: relOf(abs, root),
        totalLines: 0,
        lines: raw.split('\n'),
      }
      out.totalLines = out.lines.length
      // 观察策略靠这个事件记账 —— editText 内部的读取不发这条,
      // seam 自己读不算"模型读过"
      ctx.emit('fs/read', { root, rel: out.rel, path: abs })
      return out
    },

    async writeText(rel, content, opts) {
      const abs = safeResolve(rel, opts)
      const root = rootOf(opts)
      const s = await statAbs(abs)
      const intent: FsIntent = {
        kind: 'write',
        path: abs,
        root,
        rel: relOf(abs, root),
        exists: s.exists,
        ...(opts ? { granted: opts } : {}),
      }
      // 单决策槽: 策略占住即拥有否决权 (抛错), 调 next() 即放行
      await ctx.waterfall('fs/write-intent', [intent], () => undefined)
      await mkdir(dirname(abs), { recursive: true })
      await writeFile(abs, content, 'utf8')
      // 刚写过的文件视为"已观察": write → edit 的连续操作不该被
      // 先读后写策略再拦一次 (dsh 的 createIfAbsent 同款语义)
      ctx.emit('fs/written', { root, rel: intent.rel, path: abs, kind: 'write' })
      return { rel: intent.rel, operation: s.exists ? 'update' : 'create', bytes: Buffer.byteLength(content) }
    },

    async editText(rel, oldString, newString, replaceAll, opts) {
      if (!oldString) throw new FsError('FS_EMPTY_OLD', 'old_string 不能为空')
      const abs = safeResolve(rel, opts)
      const root = rootOf(opts)
      const s = await statAbs(abs)
      if (!s.exists) throw new FsError('FS_NOT_FOUND', `文件不存在: ${rel}`)
      const intent: FsIntent = {
        kind: 'edit',
        path: abs,
        root,
        rel: relOf(abs, root),
        exists: true,
        ...(opts ? { granted: opts } : {}),
      }
      await ctx.waterfall('fs/edit-intent', [intent], () => undefined)
      const raw = await readFile(abs, 'utf8')
      const count = countOccurrences(raw, oldString)
      if (count === 0) throw new FsError('FS_NO_MATCH', 'old_string 在文件中未出现')
      if (count > 1 && !replaceAll) {
        throw new FsError('FS_AMBIGUOUS', `old_string 出现 ${count} 次: 加 replace_all 或带更多上下文让它唯一`)
      }
      const next = replaceAll ? raw.split(oldString).join(newString) : raw.replace(oldString, newString)
      await writeFile(abs, next, 'utf8')
      ctx.emit('fs/written', { root, rel: intent.rel, path: abs, kind: 'edit' })
      return { rel: intent.rel, replaced: replaceAll ? count : 1 }
    },

    async listDir(rel, opts) {
      const abs = safeResolve(rel, opts)
      const entries = await readdir(abs, { withFileTypes: true })
      const out: Array<{ name: string; dir: boolean; size: number }> = []
      for (const e of entries) {
        if (e.isDirectory()) out.push({ name: e.name, dir: true, size: 0 })
        else if (e.isFile()) {
          const s = await statAbs(`${abs}/${e.name}`)
          out.push({ name: e.name, dir: false, size: s.size })
        }
      }
      return out
    },
  }

  ctx.set('fs', service)
  return () => undefined
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let at = haystack.indexOf(needle)
  while (at >= 0) {
    count++
    at = haystack.indexOf(needle, at + needle.length)
  }
  return count
}

export const invariant = defineInvariant('@meng/fs', [
  {
    id: 'service-registered',
    run(ctx) {
      const fs = ctx.get<FsService>('fs')
      if (!fs) throw new Error('能力面 fs 未注册')
      if (typeof fs.readText !== 'function') throw new Error('fs.readText 缺失')
    },
  },
  {
    id: 'fence-blocks-escape',
    run(ctx) {
      // 围栏必须真的拦得住, 不能只是"代码里写了"。
      // root 走统一入口取 —— 围栏的基准和真正读写用的必须是同一个值,
      // 否则"测试里拦住了、运行时没拦住"这种最坏的情况就会发生
      const root = sandboxRoot(ctx)
      if (isWithin(root, '/etc/passwd')) throw new Error('路径围栏失效: 绝对路径竟算作工作区内')
      if (isWithin(root, '../../etc/passwd')) throw new Error('路径围栏失效: ../ 逃逸竟算作工作区内')
      if (!isWithin(root, 'README.md')) throw new Error('路径围栏误伤: 工作区内文件竟被判越界')
    },
  },
])
