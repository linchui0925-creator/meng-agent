/**
 * 替换契约 —— 插件声明"我要顶替谁"，用户确认过才允许顶替。
 *
 * 为什么需要它: ctx.set / tools.register / prompt.section / policy 都是
 * **单一所有者**资源, 后注册者今天直接抛错。于是"插件替换原有功能"在今天
 * 等于"插件装不上"。这里给出唯一一条合法通道:
 *
 *   1. 插件在 package.json 写 `meng.replaces` 声明要顶替谁;
 *   2. 安装 / 启用时梦把冲突摆给用户看, 用户确认后批准记录写进 profile;
 *   3. 装载时只有"声明 + 已批准"齐全的插件被允许顶替, 并留下 shadow 记录。
 *
 * 没声明就不许顶 —— **装载顺序永远不携带"谁覆盖谁"的语义**。
 */

export const REPLACE_KINDS = ['capability', 'tool', 'prompt-section', 'policy', 'plugin'] as const
export type ReplaceKind = (typeof REPLACE_KINDS)[number]

export interface ReplaceDecl {
  kind: ReplaceKind
  target: string
  /** 给用户看的一句话理由。写不清楚的声明不该通过安装。 */
  reason?: string
}

export interface ReplaceParseResult {
  decls: ReplaceDecl[]
  errors: string[]
}

const TARGET_RE = /^[A-Za-z0-9][A-Za-z0-9._@/-]*$/

/** 资源的唯一键。批准记录、shadow 记录、清单都用它。 */
export function replaceKey(kind: ReplaceKind, target: string): string {
  return `${kind}:${target}`
}

export function keyOf(decl: ReplaceDecl): string {
  return replaceKey(decl.kind, decl.target)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 解析 package.json 里的 `meng.replaces`。写错就报错, 不静默丢弃。 */
export function parseReplaces(value: unknown): ReplaceParseResult {
  const errors: string[] = []
  const decls: ReplaceDecl[] = []
  if (value === undefined || value === null) return { decls, errors }
  if (!Array.isArray(value)) {
    return { decls, errors: ['meng.replaces 必须是数组'] }
  }
  const seen = new Set<string>()
  value.forEach((raw, index) => {
    const at = `meng.replaces[${index}]`
    if (!isRecord(raw)) {
      errors.push(`${at} 必须是对象`)
      return
    }
    const kind = raw.kind
    if (typeof kind !== 'string' || !(REPLACE_KINDS as readonly string[]).includes(kind)) {
      errors.push(`${at}.kind 必须是 ${REPLACE_KINDS.join(' / ')} 之一`)
      return
    }
    const target = typeof raw.target === 'string' ? raw.target.trim() : ''
    if (!target || !TARGET_RE.test(target)) {
      errors.push(`${at}.target 必须是非空标识符`)
      return
    }
    const reason = typeof raw.reason === 'string' && raw.reason.trim() ? raw.reason.trim() : undefined
    if (raw.reason !== undefined && reason === undefined) {
      errors.push(`${at}.reason 必须是非空字符串`)
      return
    }
    const decl: ReplaceDecl = { kind: kind as ReplaceKind, target, ...(reason ? { reason } : {}) }
    const key = keyOf(decl)
    if (seen.has(key)) {
      errors.push(`${at} 与前面的声明重复: ${key}`)
      return
    }
    seen.add(key)
    decls.push(decl)
  })
  return { decls, errors }
}

/** 清单校验用: 与 parseReplaces 同源, 但把"没写理由"降级成警告。 */
export function validateReplaces(value: unknown): { errors: string[]; warnings: string[] } {
  const { decls, errors } = parseReplaces(value)
  const warnings = decls
    .filter((decl) => !decl.reason)
    .map((decl) => `替换声明 ${keyOf(decl)} 没写 reason，用户确认时看不到理由`)
  return { errors, warnings }
}

export interface ShadowRecord {
  key: string
  kind: ReplaceKind
  target: string
  /** 顶替方插件 id */
  by: string
  reason?: string
}

export interface OverrideRegistry {
  /** 装载器在 apply 前后包一层, 让注册动作知道"现在是谁在装" */
  beginMount(pluginId: string): void
  endMount(): void
  current(): string | undefined
  /** 记一条用户批准。同一 key 只认第一个申请者 —— 两个插件抢同一个资源 = 冲突 */
  approve(key: string, by: string, reason?: string): void
  approvedBy(key: string): string | undefined
  /** 只有"批准记录里的那个插件"才被允许顶替 */
  isApprovedFor(key: string, by: string | undefined): boolean
  recordProvide(key: string, pluginId?: string): void
  /**
   * 顶替方卸载时把 key 还给原主。原主没记录 (undefined) 就删掉这条,
   * 不能留着顶替方的名字 —— 否则状态图会一直说"这个资源由已卸载的插件提供"。
   */
  restoreProvide(key: string, previousOwner: string | undefined): void
  dropProvide(key: string): void
  providerOf(key: string): string | undefined
  providesOf(pluginId: string): string[]
  recordShadow(record: ShadowRecord): void
  shadows(): ShadowRecord[]
  reset(): void
}

export function createOverrideRegistry(): OverrideRegistry {
  const stack: string[] = []
  const approvals = new Map<string, { by: string; reason?: string }>()
  const provides = new Map<string, string>()
  const shadows: ShadowRecord[] = []

  return {
    beginMount(pluginId) {
      stack.push(pluginId)
    },
    endMount() {
      stack.pop()
    },
    current() {
      return stack.length ? stack[stack.length - 1] : undefined
    },
    approve(key, by, reason) {
      if (approvals.has(key)) return
      approvals.set(key, { by, ...(reason ? { reason } : {}) })
    },
    approvedBy(key) {
      return approvals.get(key)?.by
    },
    isApprovedFor(key, by) {
      const record = approvals.get(key)
      return record !== undefined && by !== undefined && record.by === by
    },
    recordProvide(key, pluginId) {
      const owner = pluginId ?? (stack.length ? stack[stack.length - 1] : undefined)
      if (owner) provides.set(key, owner)
    },
    restoreProvide(key, previousOwner) {
      if (previousOwner) provides.set(key, previousOwner)
      else provides.delete(key)
    },
    dropProvide(key) {
      provides.delete(key)
    },
    providerOf(key) {
      return provides.get(key)
    },
    providesOf(pluginId) {
      return [...provides.entries()].filter(([, owner]) => owner === pluginId).map(([key]) => key)
    },
    recordShadow(record) {
      shadows.push(record)
    },
    shadows() {
      return [...shadows]
    },
    reset() {
      stack.length = 0
      approvals.clear()
      provides.clear()
      shadows.length = 0
    },
  }
}

const OVERRIDES = '__meng_overrides'

interface OverridesCarrier {
  [OVERRIDES]?: OverrideRegistry
  parent?: OverridesCarrier | null
}

/** 把注册表挂到 ctx 上。core 自己用, 插件不该直接调。 */
export function attachOverrides(ctx: object, registry: OverrideRegistry): void {
  ;(ctx as OverridesCarrier)[OVERRIDES] = registry
}

/** 沿 scope 链找注册表。tools / prompt / loader 都从这里取。 */
export function overridesOf(ctx: unknown): OverrideRegistry | undefined {
  let current = ctx as OverridesCarrier | null | undefined
  for (let depth = 0; current && depth < 32; depth++) {
    if (current[OVERRIDES]) return current[OVERRIDES]
    current = current.parent ?? null
  }
  return undefined
}

/** 人读的替换说明, 弹窗与日志共用。 */
export function describeReplace(decl: ReplaceDecl): string {
  const label: Record<ReplaceKind, string> = {
    capability: '能力面',
    tool: '工具',
    'prompt-section': '提示分区',
    policy: '工具策略',
    plugin: '插件',
  }
  return `${label[decl.kind]} ${decl.target}`
}
