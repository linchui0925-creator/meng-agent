/**
 * 安装期的替换审批。
 *
 * 装载期的规则在 @meng/core: 插件声明 `meng.replaces` + profile 里有用户批准记录,
 * 才允许顶替。这里负责把"要顶替谁"摆给用户看, 并保证**取消 = 什么都不写**。
 *
 * 边界 (与装载器一致):
 * - 单一所有者资源才需要批准: capability / 同名 tool / 同 id 提示分区 / 同 id 策略 / 整插件。
 * - 增强型资源 (waterfall / priority / chain slot) 不在这里, 它们本来就能叠加。
 * - 提示型插件 (只注册 section / 监听器) 不在这里, 它们不占任何人的位置。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { describeReplace, keyOf, parseReplaces, type ReplaceDecl, type ReplaceKind } from '@meng/core'
import { ProfileStore } from '@meng/plugin-manifest'

export interface DeclaredReplaces {
  decls: ReplaceDecl[]
  errors: string[]
}

export interface ReplaceConflict {
  /** `kind:target`, 与 profile 里的批准记录、装载器的注册表共用同一个键 */
  key: string
  kind: ReplaceKind
  target: string
  reason?: string
  /** 现在是谁在提供它。查不到 = 内核/基础包提供, 或者这一行还没起来 */
  currentProvider?: string
  /** 用户是否已经批准过这一条 */
  approved: boolean
}

/** 用户没批准就装不上的错误。调用方必须把它变成"问用户", 不能当成普通失败。 */
export class ReplacesApprovalRequiredError extends Error {
  readonly packageName: string
  readonly conflicts: ReplaceConflict[]

  constructor(packageName: string, conflicts: ReplaceConflict[]) {
    const lines = conflicts.map((item) => {
      const provider = item.currentProvider ? `（当前由 ${item.currentProvider} 提供）` : ''
      const reason = item.reason ? ` —— ${item.reason}` : ''
      return `${describeReplace(item)}${provider}${reason}`
    })
    super(
      `插件 ${packageName} 声明要替换已有功能，需要用户确认后才能安装:\n${lines.join('\n')}\n` +
        '用户取消 = 不安装。确认后把对应的 key 放进 approveReplaces 重新调用。',
    )
    this.name = 'ReplacesApprovalRequiredError'
    this.packageName = packageName
    this.conflicts = conflicts
  }
}

/** 读一个目录里 package.json 的 `meng.replaces`。声明写错就是错误, 不静默丢弃。 */
export function readDeclaredReplaces(directory: string): DeclaredReplaces {
  const file = join(resolve(directory), 'package.json')
  if (!existsSync(file)) return { decls: [], errors: [`缺少 package.json: ${file}`] }
  let raw: string
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    return { decls: [], errors: [`package.json 无法读取: ${errorText(error)}`] }
  }
  try {
    const pkg = JSON.parse(raw) as { meng?: { replaces?: unknown } }
    return parseReplaces(pkg.meng?.replaces)
  } catch (error) {
    return { decls: [], errors: [`package.json 无法解析: ${errorText(error)}`] }
  }
}

/**
 * 算出这个包声明的每一条替换, 以及它现在顶的是谁、用户批没批准。
 *
 * **所有声明都要确认** —— 即使查不到当前提供者也要确认: 查不到可能是内核提供的,
 * 也可能是这一行此刻没起来, 两种都不该由安装器替用户判断。
 */
export function detectReplacesConflicts(
  profileDir: string,
  packageDir: string,
  packageName: string,
  graph?: { snapshot(): Array<{ id: string; name: string; provides?: string[]; status?: string }> },
): ReplaceConflict[] {
  const { decls, errors } = readDeclaredReplaces(packageDir)
  if (errors.length) throw new Error(`插件 ${packageName} 的 meng.replaces 声明非法:\n${errors.join('\n')}`)

  const approved = new Set(readApproved(profileDir, packageName))
  const nodes = graph?.snapshot() ?? []

  return decls.map((decl) => {
    const key = keyOf(decl)
    const provider = decl.kind === 'plugin'
      ? installedPluginOf(profileDir, decl.target)
      : nodes.find((node) => node.provides?.includes(key) === true && node.status !== 'shadowed')?.id
    return {
      key,
      kind: decl.kind,
      target: decl.target,
      ...(decl.reason ? { reason: decl.reason } : {}),
      ...(provider ? { currentProvider: provider } : {}),
      approved: approved.has(key),
    }
  })
}

/** 已安装且启用的插件里, 有没有 id 或包名叫 target 的。 */
function installedPluginOf(profileDir: string, target: string): string | undefined {
  if (!existsSync(join(resolve(profileDir), 'package.json'))) return undefined
  let store: ProfileStore
  try {
    store = new ProfileStore(profileDir)
  } catch {
    return undefined
  }
  let rows: ReturnType<ProfileStore['list']>
  try {
    rows = store.list()
  } catch {
    return undefined
  }
  for (const row of rows) {
    if (!row.enabled) continue
    if (row.name === target) return row.name
    const id = typeof row.config['id'] === 'string' ? row.config['id'] : pluginIdOf(profileDir, row.name)
    if (id === target) return row.name
  }
  return undefined
}

function pluginIdOf(profileDir: string, packageName: string): string | undefined {
  try {
    const file = join(resolve(profileDir), 'node_modules', ...packageName.split('/'), 'package.json')
    const pkg = JSON.parse(readFileSync(file, 'utf8')) as { meng?: { plugin?: { id?: unknown } } }
    return typeof pkg.meng?.plugin?.id === 'string' ? pkg.meng.plugin.id.trim() : undefined
  } catch {
    return undefined
  }
}

function readApproved(profileDir: string, packageName: string): string[] {
  if (!existsSync(join(resolve(profileDir), 'package.json'))) return []
  try {
    return new ProfileStore(profileDir).replacesApproved(packageName)
  } catch {
    return []
  }
}

/**
 * 把用户这次确认的 key 收窄到"真的声明过的那些"。
 * 批准一个没声明的 key 没有意义, 只会让 profile 里堆垃圾。
 */
export function declaredKeysOf(packageDir: string): Set<string> {
  const { decls } = readDeclaredReplaces(packageDir)
  return new Set(decls.map(keyOf))
}

/** 自己顶替自己 = 清单写错了, 直接拒, 不该弹窗问用户。 */
export function assertNoSelfReplace(packageDir: string, packageName: string, pluginId: string): void {
  const { decls } = readDeclaredReplaces(packageDir)
  const self = decls.find((decl) => decl.kind === 'plugin' && (decl.target === pluginId || decl.target === packageName))
  if (self) throw new Error(`插件 ${packageName} 声明顶替自己: ${describeReplace(self)}`)
}

/**
 * 审批闸门: 有声明没批准 → 抛 ReplacesApprovalRequiredError。
 * 调用方必须**在任何写入之前**调它, 这样取消就是真的什么都没发生。
 */
export function assertReplacesApproved(input: {
  profileDir: string
  packageDir: string
  packageName: string
  pluginId: string
  approveReplaces?: readonly string[]
  graph?: { snapshot(): Array<{ id: string; name: string; provides?: string[]; status?: string }> }
}): ReplaceConflict[] {
  assertNoSelfReplace(input.packageDir, input.packageName, input.pluginId)
  const conflicts = detectReplacesConflicts(input.profileDir, input.packageDir, input.packageName, input.graph)
  if (conflicts.length === 0) return conflicts
  const declared = new Set(conflicts.map((item) => item.key))
  const granted = new Set([
    ...(input.approveReplaces ?? []).filter((key) => declared.has(key)),
    ...conflicts.filter((item) => item.approved).map((item) => item.key),
  ])
  const missing = conflicts.filter((item) => !granted.has(item.key))
  if (missing.length) throw new ReplacesApprovalRequiredError(input.packageName, missing)
  return conflicts.map((item) => ({ ...item, approved: true }))
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
