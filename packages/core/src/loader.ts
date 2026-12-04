/**
 * 组合清单加载器 —— 我们的 base 只有 7 行, 所以加载器也只有 ~90 行。
 *
 * 设计取舍 (对照 dsh 的 @deepseek-ai/cordis-plugin-loader):
 * - 支持: `insert` 追加 / 单行覆盖 / `disabled` / `!!js` 求值 / 依赖缺失转 pending
 * - 暂不支持: group 嵌套、overlay 层叠、配置热更新的细粒度 diff
 *   → 这些等 P2 有第二个 bundle 时再补, 现在补等于猜需求
 */

import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'

import { type Ctx, type Disposer } from './context.ts'
import {
  describeReplace,
  keyOf,
  overridesOf,
  parseReplaces,
  type ReplaceDecl,
  type ReplaceParseResult,
} from './replaces.ts'
import { type ClientFace, StatusGraph } from './status.ts'

export interface PatchRow {
  id: string
  name?: string
  config?: Record<string, unknown>
  disabled?: boolean | string
  /** 前端面的**部署侧覆盖**。不写就只认包自己声明的那份 */
  client?: ClientFace
}

export interface MountedRow {
  id: string
  name: string
  /** 实际 import 用的标识。boot 靠它把 invariant 也拉进来 */
  specifier: string
  /** 装载前的 disposer 栈深度, 卸载时回滚到这里 */
  mark: number
}

export interface LoadResult {
  mounted: MountedRow[]
  graph: StatusGraph
}

export interface LoadOptions {
  /**
   * 用户已经确认过的替换批准。
   * 键 = 包名 (`row.name`) 或行 id (`row.id`)，值 = 已批准的替换键 (`kind:target`)。
   *
   * 没在这里出现的声明一律不生效: 装载顺序**永远不携带"谁覆盖谁"的语义**，
   * 顶替必须先声明、再由用户确认。缺批准的那一行按 failed 处理并出队。
   */
  approvals?: Record<string, string[]>
}

interface PluginModule {
  apply(ctx: Ctx, config: Record<string, unknown>): void | Disposer | Promise<void | Disposer>
  inject?: string[]
  name?: string
}

/** 读一份 patch 文件并逐行装载。失败不抛出, 全部记进状态图 */
export async function loadPatch(
  ctx: Ctx,
  graph: StatusGraph,
  file: string,
  options: LoadOptions = {},
): Promise<MountedRow[]> {
  return loadPatches(ctx, graph, [file], options)
}

/**
 * 一次解析多份清单。**所有行进入同一个依赖队列**，所以后面的清单可以提供
 * 前面清单等待的能力；每行仍用自己的清单路径解析包名，不改变裸包解析边界。
 */
export async function loadPatches(
  ctx: Ctx,
  graph: StatusGraph,
  files: string[],
  options: LoadOptions = {},
): Promise<MountedRow[]> {
  const mounted: MountedRow[] = []
  const registry = overridesOf(ctx)
  const approvals = options.approvals ?? {}

  /** 已经 import 过、等着装的行。依赖要等别的行装完才有, 所以不能当场决定 */
  interface Ready {
    row: PatchRow
    mod: PluginModule
    specifier: string
    client?: ClientFace
    inject: string[]
    /** 这一行在 package.json 里声明要顶替的资源。没有声明 = 不许顶替任何东西 */
    decls: ReplaceDecl[]
  }

  // 第一遍: 登记 + import + 读前端面, **不装载**。
  // 多份清单也先全部进队: 否则前一份的 pending 会在后一份加载前被提前判死。
  const queue: Ready[] = []

  for (const file of files) {
    const rows = await readRows(file)
    for (const row of rows) {
      graph.discovered(row.id, row.name ?? row.id)

      const disabled = row.disabled === true || evalJs(row.disabled)
      if (disabled) {
        graph.disabled(row.id)
        continue
      }
      if (!row.name) {
        // 纯前端插件: 只有产物, 没有后端 apply。清单里写了 client 就登记,
        // 否则是配置写漏了 —— 不能悄悄跳过, 那会让前端永远等一个不存在的插件
        if (row.client) {
          graph.active(row.id, [], row.client)
          continue
        }
        graph.failed(row.id, '行缺少 name')
        continue
      }

      let mod: PluginModule
      const specifier = toSpecifier(row.name, file)
      try {
        mod = (await import(moduleImportUrl(specifier))) as PluginModule
      } catch (err) {
        graph.failed(row.id, `import 失败: ${errorText(err)}`)
        continue
      }

      // 前端面: 包自己的那份 + 清单行的覆盖, 浅合并 (见 clientFaceOf)
      const client = await clientFaceOf(specifier, row.client)
      queue.push({
        row,
        mod,
        specifier,
        ...(client ? { client } : {}),
        inject: mod.inject ?? [],
        decls: [],
      })
    }
  }

  // 1.5 替换声明: 读声明 → 必须全部获用户批准 → 整包顶替 → 同一个资源键只能有一个顶替者。
  // 这一段**在装载之前**跑完, 因为"谁被顶掉"必须先定下来, 不能边装边改。
  const declared: Ready[] = []
  for (const item of queue) {
    const { decls, errors } = await readPackageReplaces(item.specifier)
    if (errors.length) {
      graph.failed(item.row.id, `meng.replaces 声明非法: ${errors.join('; ')}`)
      continue
    }
    item.decls = decls
    declared.push(item)
  }

  const granted: Ready[] = []
  for (const item of declared) {
    const allowed = new Set(approvals[item.row.name ?? ''] ?? approvals[item.row.id] ?? [])
    const unapproved = item.decls.filter((decl) => !allowed.has(keyOf(decl)))
    if (unapproved.length) {
      graph.failed(item.row.id, `声明替换但未获用户确认: ${unapproved.map(describeReplace).join('、')}`)
      continue
    }
    const self = item.decls.find(
      (decl) => decl.kind === 'plugin' && (decl.target === item.row.id || decl.target === item.row.name),
    )
    if (self) {
      graph.failed(item.row.id, `不能声明顶替自己: ${describeReplace(self)}`)
      continue
    }
    granted.push(item)
  }

  // 整包顶替: 目标行这次不装载, 状态图里留下"被谁顶掉"。
  const shadowedBy = new Map<string, { by: string; reason?: string }>()
  for (const item of granted) {
    for (const decl of item.decls) {
      if (decl.kind !== 'plugin') continue
      shadowedBy.set(decl.target, { by: item.row.id, ...(decl.reason ? { reason: decl.reason } : {}) })
    }
  }

  const survivors: Ready[] = []
  for (const item of granted) {
    const hit = shadowedBy.get(item.row.id) ?? (item.row.name ? shadowedBy.get(item.row.name) : undefined)
    if (hit) {
      graph.shadowed(item.row.id, hit.by, hit.reason)
      continue
    }
    survivors.push(item)
  }

  // 同一个资源键被两行同时声明 = 冲突。后声明的那一行失败, 不猜谁赢。
  const claimed = new Map<string, string>()
  const mountable: Ready[] = []
  for (const item of survivors) {
    const clash = item.decls.find((decl) => claimed.has(keyOf(decl)))
    if (clash) {
      graph.failed(item.row.id, `替换 ${keyOf(clash)} 已被 ${claimed.get(keyOf(clash))} 声明`)
      continue
    }
    for (const decl of item.decls) claimed.set(keyOf(decl), item.row.id)
    mountable.push(item)
  }

  // 批准先进注册表, 之后 tools / prompt / ctx.set 才认"这一行可以顶替"。
  if (registry) {
    for (const item of mountable) {
      for (const decl of item.decls) registry.approve(keyOf(decl), item.row.id, decl.reason)
    }
  }

  // 第二遍: 反复扫描全局队列, 每轮装上"依赖这次齐了"的行, 直到某一轮毫无进展。
  //
  // 不是先排拓扑序再装: 依赖不是清单里写死的边, 而是"ctx 上有没有这个能力面",
  // 插件可以在 apply 里注册任何名字 (甚至注册别人等着的名字)。所以只能边装边看。
  let remaining = mountable
  while (remaining.length) {
    const deferred: Ready[] = []
    let progressed = false

    for (const item of remaining) {
      const missing = item.inject.filter((dep) => ctx.get(dep) === undefined)
      if (missing.length) {
        deferred.push(item)
        continue
      }
      if (await mountOne(ctx, graph, mounted, item)) progressed = true
    }

    // 一整轮都没装上任何东西 = 剩下的确实缺依赖, 再扫多少轮也一样。
    // 这时才报 pending, 而且报的是**此刻**真正缺的那几个 ——
    // 不是"轮到它时恰好还没装"的那几个
    if (!progressed) {
      for (const item of deferred) {
        graph.pending(item.row.id, item.inject.filter((dep) => ctx.get(dep) === undefined))
      }
      break
    }
    remaining = deferred
  }

  return mounted
}

/** 装一行。返回是否成功 —— failed 的行要出列, 不能留在队列里反复重试 */
async function mountOne(
  ctx: Ctx,
  graph: StatusGraph,
  mounted: MountedRow[],
  item: {
    row: PatchRow
    mod: PluginModule
    specifier: string
    client?: ClientFace
    inject: string[]
    decls: ReplaceDecl[]
  },
): Promise<boolean> {
  const { row, mod, specifier, client, inject } = item
  const registry = overridesOf(ctx)
  graph.loading(row.id)
  const mark = ctx.checkpoint()
  try {
    const config = resolveConfig(row.config)
    // 关键: 装在**共享的父上下文**上, 不是装进子作用域。
    // 装进子作用域的话, 插件注册的能力面/监听器只有它自己看得见,
    // 兄弟插件会报"依赖缺失", 拦截器也永远收不到事件 ——
    // 这是"插件作用域"最容易做错的一处, 第一次跑就在这里翻车了。
    // beginMount 让注册表知道"现在是谁在装": 只有被批准的那一行能顶替别人。
    registry?.beginMount(row.id)
    try {
      const off = await mod.apply(ctx, config)
      if (typeof off === 'function') ctx.effect(() => off)
    } finally {
      registry?.endMount()
    }
    mounted.push({ id: row.id, name: row.name ?? row.id, specifier, mark })
    graph.active(row.id, inject, client)
    // 记下这一行真正提供了哪些单一所有者资源, 给安装期冲突检测和调试面板用。
    graph.provides(row.id, registry?.providesOf(row.id) ?? [])
    return true
  } catch (err) {
    // apply 中途失败必须回滚它已经注册的东西, 否则留下半个插件
    await ctx.rollback(mark)
    graph.failed(row.id, errorText(err))
    return false
  }
}

/** 逆序卸载: 回滚到每行装载前的 checkpoint —— 服务和监听器一起收 */
export async function unload(ctx: Ctx, mounted: MountedRow[], graph: StatusGraph): Promise<void> {
  for (const row of [...mounted].reverse()) {
    await ctx.rollback(row.mark)
    graph.disposed(row.id)
  }
  mounted.length = 0
}

async function readRows(file: string): Promise<PatchRow[]> {
  // `!!js` 不是标准 YAML tag, yaml 库会对每个出现处刷一条 warning。
  // 读进来先换成中性前缀, 我们自己的 evalJs 认它 —— 清单里几十处 !!js,
  // 不处理的话启动日志会被警告淹没, 真正的错误反而看不见
  const raw = await readFile(file, 'utf8')
  const text = raw.replace(/!!js\s/g, '__JS__ ')
  const doc = parse(text) as unknown
  if (!Array.isArray(doc)) throw new Error(`${file} 顶层必须是数组`)

  const rows: PatchRow[] = []
  for (const entry of doc as Array<PatchRow & { insert?: PatchRow[] }>) {
    if (entry && Array.isArray(entry.insert)) rows.push(...entry.insert)
    else rows.push(entry)
  }
  return rows
}

/**
 * 把本地绝对路径转成 ESM 可导入的 file:// URL。
 *
 * Electron 的 ESM 导入器不接受裸 Windows 路径 `C:\...`，会把它当成未知协议；
 * Windows 插件入口、健康检查和外部适配器都必须经过这里。裸包名和 node: 保持原样。
 */
export function moduleImportUrl(specifier: string): string {
  const value = specifier.trim()
  if (!value) return value
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) return value
  if (/^[a-z]:[\\/]/i.test(value) || value.startsWith('\\\\')) {
    return windowsPathToFileUrl(value)
  }
  if (isAbsolute(value)) return pathToFileURL(value).href
  return value
}

function windowsPathToFileUrl(value: string): string {
  const normalized = value.replace(/\\/g, '/')
  const url = new URL('file:///')
  if (normalized.startsWith('//')) {
    const [host, ...parts] = normalized.slice(2).split('/')
    url.hostname = host ?? ''
    url.pathname = `/${parts.join('/')}`
  } else {
    url.pathname = `/${normalized.replace(/^\/+/, '')}`
  }
  return url.href
}

/** `!!js 'expr'` → 用 Function 求值, 拿不到宿主上下文是刻意的 */
export function evalJs(value: unknown): boolean {
  if (typeof value !== 'string') return Boolean(value)
  const expr = value.startsWith('!!js ')
    ? value.slice(5).trim()
    : value.startsWith('__JS__ ')
      ? value.slice(7).trim()
      : value
  try {
    return Boolean(new Function(`return (${expr})`)())
  } catch (err) {
    console.warn(`[meng] 表达式求值失败, 按 false 处理: ${expr}`, err)
    return false
  }
}

function resolveConfig(config?: Record<string, unknown>): Record<string, unknown> {
  if (!config) return {}
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) {
    // 用 evalExpr 而不是 evalJs: config 里的表达式要保留**原类型**
    // (port 是数字、dir 是字符串)。evalJs 是给 disabled 用的, 一律布尔化,
    // 拿它求值 config 会把 `dir: !!js '.meng'` 变成 true, 然后在 fs 调用里炸掉
    out[key] = typeof value === 'string' && value.startsWith('__JS__ ') ? evalExpr(value) : value
  }
  return out
}

/** 求值并保留原类型。失败时返回原字符串, 由使用方去报错 —— 静默吞掉更难查 */
export function evalExpr(value: string): unknown {
  const expr = value.startsWith('!!js ')
    ? value.slice(5).trim()
    : value.startsWith('__JS__ ')
      ? value.slice(7).trim()
      : value
  try {
    return new Function(`return (${expr})`)()
  } catch (err) {
    console.warn(`[meng] 表达式求值失败, 按字符串处理: ${expr}`, err)
    return expr
  }
}

/** package.json 自述前端入口；部署清单可覆盖。不要执行前端代码来判断 client 面。 */
async function clientFaceOf(specifier: string, override?: ClientFace): Promise<ClientFace | undefined> {
  const declared = await readPackageClient(specifier)
  if (!declared) return override
  if (!override) return declared
  return { ...declared, ...override }
}

/**
 * 读包自己声明的 `meng.replaces`。
 *
 * 与 readPackageClient 同一套"往上找最近 package.json"的规则: 找到的第一个
 * package.json 决定这一行属于哪个包, 再往上借就等于替别人声明了。
 */
async function readPackageReplaces(specifier: string): Promise<ReplaceParseResult> {
  // 裸包名 = 解析没成功, 包在别处。认了, 当它没声明
  if (!isAbsolute(specifier)) return { decls: [], errors: [] }
  let dir = dirname(specifier)
  for (let i = 0; i < 4; i++) {
    let raw: string
    try {
      raw = await readFile(join(dir, 'package.json'), 'utf8')
    } catch {
      const up = dirname(dir)
      if (up === dir) break
      dir = up
      continue
    }
    try {
      const pkg = JSON.parse(raw) as { meng?: { replaces?: unknown } }
      return parseReplaces(pkg.meng?.replaces)
    } catch (err) {
      return { decls: [], errors: [`${join(dir, 'package.json')} 无法解析: ${errorText(err)}`] }
    }
  }
  return { decls: [], errors: [] }
}

async function readPackageClient(specifier: string): Promise<ClientFace | undefined> {
  // 裸包名 = 解析没成功, 包在别处。认了, 只认清单里显式写的那份
  if (!isAbsolute(specifier)) return undefined
  let dir = dirname(specifier)
  // 往上找 package.json。最多 4 层: src/ → 包根, 再多就是仓库根了
  for (let i = 0; i < 4; i++) {
    try {
      const raw = await readFile(join(dir, 'package.json'), 'utf8')
      const pkg = JSON.parse(raw) as { meng?: { client?: ClientFace } }
      return pkg.meng?.client
    } catch {
      const up = dirname(dir)
      if (up === dir) break
      dir = up
    }
  }
  return undefined
}

function toSpecifier(name: string, fromFile: string): string {
  if (name.startsWith('.') || isAbsolute(name)) {
    const abs = resolve(dirname(fromFile), name)
    return abs.endsWith('.ts') || abs.endsWith('.js') ? abs : `${abs}/src/index.ts`
  }
  // 裸包名从**清单所在目录**解析, 不从 loader.ts 的目录解析。
  // 后者等于让 bundle 声明依赖这件事形同虚设 —— 实际全靠根 node_modules
  // 里那批历史软链, 于是新加一个包就必然 "Cannot find package",
  // 而报错指向的还是 loader.ts, 完全看不出是哪一行清单的问题。
  // 解析不到就退回原样: 有些部署把包放在自己的 node_modules 下, 别替它决定
  try {
    return createRequire(fromFile).resolve(name)
  } catch {
    // 第二种失败: 清单就住在插件包自己的目录里 (plugins/x/meng.patch.yml)。
    // 这时 node 解析不到自己 —— 包内自引用要求 package.json 有 exports,
    // 而我们的插件只写 main; workspace 也不会给包建指向自己的软链。
    // 于是这里直接按"清单属于哪个包"来找入口, 不要求每个 package.json 都加花招
    return ownEntry(name, fromFile) ?? name
  }
}

/**
 * 若 `fromFile` 所属的包叫 `name`, 返回它的入口绝对路径。
 *
 * 判据是**最近的 package.json**: 往上找到的第一个 package.json 就决定了
 * 这个目录属于哪个包。名字不匹配说明清单放错了包, 不该替它往上借一个。
 */
function ownEntry(name: string, fromFile: string): string | undefined {
  let dir = dirname(fromFile)
  for (let i = 0; i < 4; i++) {
    const pkg = readPackageJson(dir)
    if (pkg) {
      if (pkg.name !== name) return undefined
      return resolve(dir, pkg.main ?? './src/index.ts')
    }
    const up = dirname(dir)
    if (up === dir) return undefined
    dir = up
  }
  return undefined
}

function readPackageJson(dir: string): { name?: string; main?: string; meng?: { client?: ClientFace } } | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as
      | { name?: string; main?: string; meng?: { client?: ClientFace } }
      | undefined
  } catch {
    return undefined
  }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
