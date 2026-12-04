/**
 * @meng/tools — 工具注册 + 执行管线。
 *
 * 这一包是整个重写的**核心理由**。Python 版有 17 个 hook 调用点全部丢弃返回值,
 * 于是"PreToolUse 返回非空就阻断"写在文档里、代码里从来没生效过,
 * 插件只能在旁边记账, 拦不住任何东西。
 *
 * 这里把控制权做成**唯一的执行路径**: 想跑工具必须经过 call(),
 * 而 call() 的第一件事就是 waterfall —— 短路即拒绝。没有第二条路可以绕过。
 *
 * 四段 (对位 dsh 的 pre/execute/post/result):
 *   tools/pre-execute  → 允许 / 拒绝 / 转人工审批
 *   tools/execute      → 包超时、重试、计量
 *   tools/post-execute → 改写结果 (脱敏 / 截断 / 附证据)
 */

import { defineInvariant, overridesOf, replaceKey, type Ctx, type Disposer } from '@meng/core'
import { getConfig } from '@meng/config'
import type { SessionService } from '@meng/session'
import type { ToolSpec } from '@meng/llm'

export { isReadOnlyBashCommand } from './bash-command.ts'

export const name = 'meng-tools'
export const inject = ['session', 'llm']

export interface ToolProgress {
  /** 当前保留窗口的完整尾部快照，不是增量；界面应替换而不是追加。 */
  text: string
  lossy?: boolean
  stream?: 'combined' | 'stdout' | 'stderr'
}

export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
  /** 事件归属。不传则落到游离会话, 前端收不到 —— 调用方应当总是传 */
  sessionId?: string
  /** 框架内部动作（自动脚手架等），不参与普通任务路由和用户工具预算。 */
  internal?: boolean
  runId?: string
  /** 轮次的中止信号。工具可在长等待 (如审批) 时监听它提前退出 */
  signal?: AbortSignal
  /** 运行中的临时输出。只给界面，不落会话库、不进模型上下文。 */
  onProgress?: (progress: ToolProgress) => void
  /**
   * 本次调用的**授权凭据**。由 `tools/pre-execute` 上的策略写入, 工具读它。
   *
   * 为什么需要这个东西: 审批发生在**工具执行之前** (pre-execute), 而围栏在
   * **更下面** (fs seam)。批准了越界读, 底下那道围栏并不知道刚才有人点过"允许",
   * 于是照拒 —— 用户看到"我明明点了允许, 它还是说越界"。
   *
   * 传凭据而不是"临时改全局模式": 全局开关会让一次批准顺带放开别的并发调用,
   * 而批准是**针对这一次**的。`call` 是策略层和工具之间唯一的共同对象,
   * 所以凭据挂在它上面 —— 一次调用一份, 用完即弃。
   */
  grants?: {
    /** 允许越过工作区围栏 (读写工作区外) */
    outside?: boolean
    /** 允许写敏感路径 (.git / .env / .ssh …) —— 用户批准过这一次 */
    sensitive?: boolean
  }
}

export type PreDecision =
  | { allow: true }
  | { allow: false; reason: string }
  | { allow: 'ask'; reason: string }

/**
 * 一次工具调用的结果。**三层, 三个消费者**:
 *
 *   · `text`         —— 给**模型**看的（render 层）。进 prompt 的就是它
 *   · `value`        —— 结构化**真值**（canonical）。给代码用, 不进 prompt
 *   · `presentation` —— 给**界面**渲染用的元信息（摘要 / 耗时 / 可折叠）
 *
 * 为什么不是只有一个字符串: 界面想显示"读了多少行"就只能去正则解析那段文本,
 * 而文字一改就静默失效。结构写在结构里, 文案怎么写都不影响它。
 *
 * 后两层都是可选的 —— 不给就是没有, 不是"空对象"。
 */
export type ToolResultStatus = 'ok' | 'missing' | 'partial' | 'denied' | 'failed' | 'needs-user'

export const TOOL_TARGETS = [
  'workspace', 'file', 'external', 'process', 'plugin', 'memory', 'skill', 'state',
] as const
export type ToolTarget = (typeof TOOL_TARGETS)[number]

export const TOOL_ACCESS = ['read', 'write', 'execute', 'network'] as const
export type ToolAccess = (typeof TOOL_ACCESS)[number]

export const TOOL_EFFECTS = ['none', 'local', 'remote', 'profile'] as const
export type ToolEffect = (typeof TOOL_EFFECTS)[number]

export const TOOL_RESULT_KINDS = [
  'answer', 'evidence', 'file', 'build', 'install', 'state', 'process', 'plugin',
] as const
export type ToolResultKind = (typeof TOOL_RESULT_KINDS)[number]

/**
 * 工具自己的能力边界。它不是给模型的行为规则，而是工具接口的一部分：
 * 路由据此选起始能力面，审批据此判断副作用，界面据此分组，监督器据此理解证据。
 */
export interface ToolScope {
  /** 工具主要操作对象。 */
  target: ToolTarget
  /** 可能发生的访问类型。 */
  access: readonly ToolAccess[]
  /** 副作用范围。 */
  effect: ToolEffect
  /** 结果的主要语义。 */
  resultKind: ToolResultKind
  /** 适合使用它的短句。写用途，不写“必须先做什么”。 */
  useFor: readonly string[]
  /** 明确不适合的场景，仅作为选择提示。 */
  notFor?: readonly string[]
}

export interface ToolResult {
  ok: boolean
  text: string
  error?: string
  /** 被策略/审批/未知工具拦下，不是工具自身执行失败。 */
  blocked?: boolean
  /**
   * 机器可读的结果状态。缺省由管线按 blocked/ok 推导，工具无需重复填写。
   * `missing` / `denied` 等确定结论可让监督器停止无意义重试，而不是猜正文。
   */
  status?: ToolResultStatus
  /** 结果指向的具体对象，例如 URL、文件路径或插件 id。 */
  target?: string
  /** 同一对象、同一失败或同一来源的去重键。 */
  evidenceKey?: string
  /** 当前对象是否已经得到确定结论。 */
  terminalForTarget?: boolean
  /** 建议的下一步，不是强制动作。 */
  nextOptions?: readonly string[]
  /** 层 2: 结构化真值。比如 bash 的 `{ exitCode, stdout, stderr }` */
  value?: unknown
  /** 层 3: 界面元信息。**不进 wire 的 prompt**, 只进记录库与工具卡 */
  presentation?: Record<string, unknown>
}

export interface ToolDescriptor {
  name: string
  group: string
  mutates: boolean
  parallelSafe: boolean
  scope: ToolScope
}

export interface ToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** mutates 是声明, 不是权限系统: 审批 / 沙箱插件据此决定是否拦 */
  mutates?: boolean
  /**
   * 同一批工具调用能否并发执行。
   *
   * 只有不依赖同批其他结果、且没有共享副作用的工具才应声明 true。运行时不会
   * 根据 mutates 推断并发，因为“只读”不等于“可并发等待”或“可重复执行”。
   */
  parallelSafe?: boolean
  /** 工具能力范围。旧插件缺省时由注册表按工具名/分组补齐。 */
  scope?: ToolScope
  /**
   * 分组。缺省 `core`。
   *
   * 用途只有一个: **要不要把这一组放进 prompt**。工具一多, 全量进 prompt 会
   * 吃掉上下文、也让模型更容易选错; 而"这一轮大概用不上 web_fetch"是能提前
   * 判断的。分组的名单由 `tools.groups` 报给界面, 开关落在配置里。
   */
  group?: string
  /**
   * 这个工具最多跑多久 (ms)。**不是模型能填的参数**, 是工具作者声明的,
   * 所以不进 LLM 的 tool schema。
   *
   * 声明了就得同时遵守 `call.signal` —— 策略层只会"通知"不会"掐断":
   * 到点后它把结果改判成超时, 但工具若不听信号, 它会继续跑完。
   * 不写 = 不设限, 策略层完全不介入。
   */
  timeoutMs?: number
  /**
   * 第三参 call 是完整调用上下文 (含 sessionId/runId/signal)。
   * 大多数工具只需要 args; 要把事件归属到会话的工具 (如 ask_user_question)
   * 靠它拿 sessionId —— 这就是 handler 签名带它的全部理由
   */
  handler(
    args: Record<string, unknown>,
    ctx: Ctx,
    call?: ToolCall,
  ): Promise<ToolResult> | ToolResult
}

/**
 * 审批能力面的**结构类型** —— 刻意不 import @meng/questions:
 * tools 在 base, questions 在 kit, 包依赖边不能从 base 指向 kit。
 * 结构匹配即兼容, 和"工具只认 ctx.fs"是同一套哲学
 */
export interface ApprovalService {
  ask(input: {
    kind: 'approval'
    title: string
    body?: string
    choices?: Array<{ key: string; label: string }>
    sessionId?: string
    runId?: string
    toolName?: string
    callId?: string
    signal?: AbortSignal
  }): Promise<{ outcome: string; answer?: string; error?: string }>
}

export interface ToolPolicyInput {
  sessionId: string
  /** 已经过用户工具组开关，但仍未经过任务/阶段策略的工具面。 */
  tools: readonly ToolSpec[]
}

export interface ToolPolicyDecision {
  /** 当前策略允许的工具名；出现空数组表示当前阶段一个工具都不给。 */
  allow?: readonly string[]
  /** 当前阶段显式需要的工具；最终会补回，但不能绕过用户关闭的工具组。 */
  require?: readonly string[]
  /** 当前阶段明确禁止的工具；优先级最高。 */
  deny?: readonly string[]
  reason?: string
}

export interface ToolPolicy {
  id: string
  /** 小的先执行；只影响策略计算顺序，不是工具顺序。 */
  order?: number
  decide(input: ToolPolicyInput): ToolPolicyDecision
}

export interface ToolResolution {
  tools: ToolSpec[]
  denied: Array<{ name: string; reason?: string }>
  required: string[]
}

export interface ToolService {
  register(def: ToolDef): Disposer
  registerPolicy(policy: ToolPolicy): Disposer
  /** 统一解析用户开关、任务路线和技能阶段的最终工具面。 */
  resolve(input: { sessionId: string; excludeTools?: readonly string[] }): ToolResolution
  /** 工具是否声明为只读；未注册时返回 undefined。 */
  isReadOnly(name: string): boolean | undefined
  /** 工具是否声明可与其他只读调用并发；未注册时返回 undefined。 */
  isParallelSafe(name: string): boolean | undefined
  /** 已注册工具的结构化范围。路由 / 审批 / 界面共用同一份事实。 */
  describe(): ToolDescriptor[]
  /** 全部已注册的工具。清单 / 调试 / 断言用 —— **不代表会进 prompt** */
  list(): ToolSpec[]
  /** 会进 prompt 的那些（按 `tools.disabled` 过滤） */
  active(): ToolSpec[]
  /** 分组清单 + 每组有哪些工具 + 现在开没开。设置页那张表的数据源 */
  groups(): Array<{ id: string; tools: string[]; enabled: boolean }>
  call(call: ToolCall): Promise<ToolResult>
}

/**
 * 记录能力面的**结构类型** —— 刻意不 import @meng/records:
 * tools 在 base 的更下层, 记录库是可选的附属设施。
 * 结构匹配即兼容, 和 ApprovalService 同一套办法。
 */
export interface RecordWriter {
  put(input: {
    sessionId?: string
    runId?: string
    callId: string
    tool: string
    args?: unknown
    ok: boolean
    error?: string
    text: string
    value?: unknown
    presentation?: Record<string, unknown>
    status?: ToolResultStatus
    evidenceKey?: string
    terminalForTarget?: boolean
    startedAt: number
    finishedAt: number
  }): string
}

/** Node 的 setTimeout 超过这个值会被静默压成 1ms, 所以声明得更大没有意义 */
export const MAX_TOOL_TIMEOUT_MS = 2_147_483_647

/**
 * 在校验**声明的地方**校验, 不在使用它的地方校验。
 * 写在策略里的话, 没装那个策略时非法值就悄悄无效了;
 * 写在这里, 插件装载期就红在状态图上
 */
function assertTimeout(toolName: string, timeoutMs: number): void {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TOOL_TIMEOUT_MS) {
    throw new Error(
      `工具 ${toolName} 的 timeoutMs 非法: ${timeoutMs} (要求 0 < timeoutMs <= ${MAX_TOOL_TIMEOUT_MS})`,
    )
  }
}

const specOf = (d: ToolDef): ToolSpec => ({
  name: d.name,
  description: d.description,
  parameters: d.parameters,
  ...(d.group ? { group: d.group } : {}),
})

const TARGET_SET = new Set<string>(TOOL_TARGETS)
const ACCESS_SET = new Set<string>(TOOL_ACCESS)
const EFFECT_SET = new Set<string>(TOOL_EFFECTS)
const RESULT_KIND_SET = new Set<string>(TOOL_RESULT_KINDS)

/**
 * 兼容旧插件的范围推导。显式声明总是优先；这里只保证没迁移的工具也不会变成
 * “没有范围”的黑盒。新增内置工具应尽量显式写 scope。
 */
export function inferToolScope(def: Pick<ToolDef, 'name' | 'description' | 'group' | 'mutates'>): ToolScope {
  const name = def.name
  const group = def.group ?? 'core'
  const firstSentence = def.description.split(/[.!?。！？]/)[0]?.trim().slice(0, 180)
  const useFor = [firstSentence || `${name} capability`]

  if (name === 'read') {
    return { target: 'file', access: ['read'], effect: 'none', resultKind: 'evidence', useFor: ['Read known text files and return their contents.'] }
  }
  if (name === 'write' || name === 'edit') {
    return { target: 'file', access: ['write'], effect: 'local', resultKind: 'file', useFor: ['Create or change text files in the workspace.'] }
  }
  if (name === 'glob' || name === 'grep') {
    return { target: 'workspace', access: ['read'], effect: 'none', resultKind: 'evidence', useFor: ['Locate files or match text inside a bounded search scope.'] }
  }
  if (name === 'bash') {
    return {
      target: 'process', access: ['read', 'write', 'execute', 'network'], effect: 'local', resultKind: 'process',
      useFor: ['Run build, test, package-manager, and other command-line work inside the workspace.'],
      notFor: ['Use read, grep, glob, write, or edit when one of those direct tools fits.'],
    }
  }
  if (name === 'web_fetch') {
    return { target: 'external', access: ['read', 'network'], effect: 'remote', resultKind: 'evidence', useFor: ['Read a known URL and preserve its source text.'] }
  }
  if (name === 'ask_user_question') {
    return { target: 'state', access: ['read'], effect: 'none', resultKind: 'answer', useFor: ['Ask for a user-owned decision or missing input.'] }
  }
  if (name === 'skill') {
    return { target: 'skill', access: ['read'], effect: 'none', resultKind: 'evidence', useFor: ['Discover and load project skill instructions.'] }
  }
  if (name === 'tool_catalog') {
    return { target: 'skill', access: ['read'], effect: 'none', resultKind: 'evidence', useFor: ['Discover and load additional capability groups on demand.'] }
  }
  if (group === 'memory') {
    return { target: 'memory', access: ['read'], effect: 'none', resultKind: 'evidence', useFor: ['Retrieve prior conversation evidence when the user explicitly asks for it.'] }
  }
  if (group === 'jobs') {
    return { target: 'process', access: ['read', 'write'], effect: 'local', resultKind: 'process', useFor: ['Inspect or control background jobs.'] }
  }
  if (group === 'subagent') {
    return { target: 'process', access: ['execute'], effect: 'local', resultKind: 'process', useFor: ['Delegate isolated work and inspect child-agent progress.'] }
  }
  if (group === 'goal' || group === 'todo' || group === 'plan') {
    return { target: 'state', access: def.mutates ? ['read', 'write'] : ['read'], effect: def.mutates ? 'local' : 'none', resultKind: 'state', useFor: ['Read or update task runtime state.'] }
  }
  if (group.startsWith('plugin')) {
    return {
      target: 'plugin', access: ['read', 'write', 'execute'], effect: 'profile', resultKind: 'plugin',
      useFor: ['Create, inspect, build, install, or operate Dream plugins.'],
      notFor: ['Do not edit host source when the requested feature can be delivered as a plugin.'],
    }
  }
  return {
    target: 'workspace',
    access: def.mutates ? ['read', 'write'] : ['read'],
    effect: def.mutates ? 'local' : 'none',
    resultKind: group === 'web' ? 'evidence' : 'evidence',
    useFor,
  }
}

export function normalizeToolScope(def: Pick<ToolDef, 'name' | 'description' | 'group' | 'mutates' | 'scope'>): ToolScope {
  const scope = def.scope ?? inferToolScope(def)
  if (!TARGET_SET.has(scope.target)) throw new Error(`工具 ${def.name} 的 scope.target 非法: ${scope.target}`)
  if (scope.access.length === 0) throw new Error(`工具 ${def.name} 的 scope.access 不能为空`)
  for (const access of scope.access) {
    if (!ACCESS_SET.has(access)) throw new Error(`工具 ${def.name} 的 scope.access 含非法值: ${access}`)
  }
  if (!EFFECT_SET.has(scope.effect)) throw new Error(`工具 ${def.name} 的 scope.effect 非法: ${scope.effect}`)
  if (!RESULT_KIND_SET.has(scope.resultKind)) throw new Error(`工具 ${def.name} 的 scope.resultKind 非法: ${scope.resultKind}`)
  if (scope.useFor.length === 0 || scope.useFor.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`工具 ${def.name} 的 scope.useFor 至少需要一个非空用途`)
  }
  return scope
}

function normalizeResult(result: ToolResult): ToolResult {
  return {
    ...result,
    status: result.status ?? (result.blocked ? 'denied' : result.ok ? 'ok' : 'failed'),
  }
}

export function apply(ctx: Ctx): Disposer {
  const defs = new Map<string, ToolDef>()
  const policies = new Map<string, ToolPolicy>()

  /**
   * 被关掉的工具组。**每次现读**: 设置页改完下一轮就生效。
   *
   * 配置层是**可选**的 (测试 / demo 不装它), 所以取不到就当"一组都没关" ——
   * 而不是"全关"。前者行为与没有这个功能时一致, 后者会让工具凭空消失。
   */
  const disabledGroups = (): Set<string> => {
    const svc = getConfig(ctx)
    const raw = svc ? svc.scope('tools').get('disabled') : undefined
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : [])
  }


  const service: ToolService = {
    registerPolicy(policy) {
      // 单一所有者资源: 默认后注册者直接失败。只有"声明了 + 用户批准过"的那一行能顶替。
      const registry = overridesOf(ctx)
      const by = registry?.current()
      const key = replaceKey('policy', policy.id)
      const previous = policies.get(policy.id)
      const previousOwner = registry?.providerOf(key)
      if (previous && !registry?.isApprovedFor(key, by)) throw new Error(`工具策略 ${policy.id} 重复注册`)
      if (previous) registry?.recordShadow({ key, kind: 'policy', target: policy.id, by: by ?? 'unknown' })
      policies.set(policy.id, policy)
      registry?.recordProvide(key, by)
      return () => {
        if (policies.get(policy.id) !== policy) return
        if (previous) {
          // 顶替方卸载 = 把位置还给原主
          policies.set(policy.id, previous)
          registry?.restoreProvide(key, previousOwner)
          return
        }
        policies.delete(policy.id)
        registry?.dropProvide(key)
      }
    },

    resolve(input) {
      const active = this.active().filter((tool) => !(input.excludeTools ?? []).includes(tool.name))
      const byName = new Map(active.map((tool) => [tool.name, tool]))
      let allowed = new Set(byName.keys())
      const required = new Set<string>()
      const denied = new Map<string, string | undefined>()
      const ordered = [...policies.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id))
      for (const policy of ordered) {
        const decision = policy.decide({ sessionId: input.sessionId, tools: active })
        if (decision.allow !== undefined) {
          const policyAllowed = new Set(decision.allow.filter((name) => byName.has(name)))
          allowed = new Set([...allowed].filter((name) => policyAllowed.has(name)))
        }
        for (const name of decision.require ?? []) required.add(name)
        for (const name of decision.deny ?? []) {
          allowed.delete(name)
          denied.set(name, decision.reason)
        }
      }
      // require 是“当前阶段必需”，可以补回被上游任务策略裁掉的工具；
      // 它不能补回用户关闭的工具组（active 里根本没有），也不能绕过显式 deny。
      for (const name of required) {
        if (byName.has(name) && !denied.has(name)) allowed.add(name)
      }
      for (const name of denied.keys()) allowed.delete(name)
      return {
        tools: active.filter((tool) => allowed.has(tool.name)),
        denied: [...denied].map(([name, reason]) => ({ name, ...(reason ? { reason } : {}) })),
        required: [...required],
      }
    },

    isReadOnly(name) {
      const def = defs.get(name)
      return def ? def.mutates !== true : undefined
    },

    isParallelSafe(name) {
      const def = defs.get(name)
      return def?.parallelSafe === true ? true : undefined
    },

    register(def) {
      // 单一所有者资源: 默认后注册者直接失败。只有"声明了 + 用户批准过"的那一行能顶替。
      const registry = overridesOf(ctx)
      const by = registry?.current()
      const key = replaceKey('tool', def.name)
      const previous = defs.get(def.name)
      const previousOwner = registry?.providerOf(key)
      if (previous && !registry?.isApprovedFor(key, by)) throw new Error(`工具 ${def.name} 重复注册`)
      if (def.timeoutMs !== undefined) assertTimeout(def.name, def.timeoutMs)
      const normalized: ToolDef = { ...def, scope: normalizeToolScope(def) }
      if (previous) registry?.recordShadow({ key, kind: 'tool', target: def.name, by: by ?? 'unknown' })
      defs.set(def.name, normalized)
      registry?.recordProvide(key, by)
      ctx.emit('tools/registered', def.name)
      return () => {
        if (defs.get(def.name) !== normalized) return
        if (previous) {
          // 顶替方卸载 = 把位置还给原主, 不是把工具删掉
          defs.set(def.name, previous)
          registry?.restoreProvide(key, previousOwner)
          ctx.emit('tools/registered', def.name)
          return
        }
        defs.delete(def.name)
        registry?.dropProvide(key)
        ctx.emit('tools/unregistered', def.name)
      }
    },

    describe() {
      return [...defs.values()].map((def) => ({
        name: def.name,
        group: def.group ?? 'core',
        mutates: def.mutates === true,
        parallelSafe: def.parallelSafe === true,
        scope: def.scope!,
      }))
    },

    list() {
      return [...defs.values()].map(specOf)
    },

    /**
     * 会进 prompt 的那些。**按组过滤**, 组名单来自配置 `tools.disabled`。
     *
     * 为什么在这里过滤而不是在 loop 里: "哪些工具该给模型看"是工具层的事实,
     * 而 loop 只是使用者。换一种循环策略 (规划式 / 单轮) 不该各自再实现一遍。
     *
     * 每次调用现读配置 —— 在设置页关掉一组, 下一轮就生效, 不需要重启。
     */
    active() {
      const off = disabledGroups()
      return [...defs.values()].filter((d) => !off.has(d.group ?? 'core')).map(specOf)
    },

    groups() {
      const off = disabledGroups()
      const buckets = new Map<string, string[]>()
      for (const d of defs.values()) {
        const g = d.group ?? 'core'
        const list = buckets.get(g)
        if (list) list.push(d.name)
        else buckets.set(g, [d.name])
      }
      return [...buckets.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([id, names]) => ({ id, tools: names.sort(), enabled: !off.has(id) }))
    },

    async call(call) {
      // internal 是框架动作：仍走完整策略与执行管线，但不写入模型可见的事件历史。
      // 否则 tool/completed 会没有对应的 assistant tool-call，形成孤立 tool-result。
      const session = call.internal === true ? undefined : ctx.get<SessionService>('session')
      // sessionId 是事件归属, 不是 call.id —— 这两个混用过一次,
      // 结果是工具事件全落到"名为 call_1 的会话"里, 前端一条都收不到
      const at = call.sessionId ?? '__detached__'
      const meta = { tool: call.name, callId: call.id, ...(call.runId ? { runId: call.runId } : {}) }
      const startedAt = Date.now()
      const def = defs.get(call.name)
      if (!def) {
        // 未知工具也要留事件: 模型调了个不存在的工具, 界面上必须看得见。
        // 否则表现为"模型突然沉默", 而真相只是工具名拼错或插件没装
        session?.append(at, 'tool/blocked', { ...meta, reason: `未知工具 ${call.name}` })
        return {
          ok: false, text: '', error: `未知工具 ${call.name}`, blocked: true,
          status: 'failed', terminalForTarget: true,
          nextOptions: ['Use a tool present in the current tool list, or load the relevant capability group.'],
        }
      }

      const decision = await ctx.waterfall<PreDecision>('tools/pre-execute', [call, def], () => ({
        allow: true,
      }))

      // ask 不是终态: 有审批通道就去问用户, 没有才退化为拒绝。
      // "需要审批"和"被拒绝"在事件流里必须是两种不同的故事 ——
      // 前端要为前者弹卡片, 为后者显示拦截条
      let allowed = decision.allow === true
      // 拒绝理由必须当场取出来存好。decision 是判别联合, 走完下面的 if 之后
      // TS 已经不知道"当时是哪个分支", 事后再去读 decision.reason 会变成
      // "allow:true 那一支根本没有 reason" —— 这不是绕类型, 而是把一个
      // 只在这里成立的事实 (谁拒绝的 / 为什么) 固化成变量
      let denyReason = decision.allow === false ? decision.reason : ''

      if (decision.allow === 'ask') {
        const approval = ctx.get<ApprovalService>('questions')
        if (approval) {
          const verdict = await approval.ask({
            kind: 'approval',
            title: `允许执行 ${call.name}?`,
            body: decision.reason,
            choices: [
              { key: 'approve', label: '允许' },
              ...(call.sessionId ? [{ key: 'approve_session', label: '本会话都允许' }] : []),
              { key: 'deny', label: '拒绝' },
            ],
            sessionId: call.sessionId,
            runId: call.runId,
            toolName: call.name,
            callId: call.id,
            signal: call.signal,
          })
          allowed = verdict.outcome === 'approved'
          if (allowed && verdict.answer === 'approve_session' && call.sessionId) {
            session?.setPermission(call.sessionId, 'full')
          }
          denyReason =
            verdict.outcome === 'failed'
              ? `审批提交失败: ${JSON.stringify({ ok: false, error: verdict.error ?? '用户回答提交失败' })}`
              : `用户未批准: ${decision.reason}`
        } else {
          // 无审批通道 (纯 CLI / 未装 questions) —— 退化为拒绝并说明原因
          session?.append(at, 'tool/blocked', {
            ...meta,
            reason: `需要审批但无审批通道, 已拒绝: ${decision.reason}`,
          })
          return {
            ok: false, text: '', error: `需要审批 (无通道, 已拒绝): ${decision.reason}`, blocked: true,
            status: 'denied', terminalForTarget: true,
            nextOptions: ['Ask the user for permission, change the target, or use an allowed read-only path.'],
          }
        }
      }

      if (!allowed) {
        const reason = denyReason || `工具 ${call.name} 被拦截`
        session?.append(at, 'tool/blocked', { ...meta, reason, status: 'denied' })
        return {
          ok: false, text: '', error: reason, blocked: true,
          status: 'denied', terminalForTarget: true,
          nextOptions: ['Use the reason to change tool, permission, or arguments before trying again.'],
        }
      }

      session?.append(at, 'tool/called', { ...meta, args: call.args })
      const callerProgress = call.onProgress
      call.onProgress = (progress) => {
        callerProgress?.(progress)
        if (progress.text) ctx.emit('tools/progress', call, progress)
      }

      let result: ToolResult
      try {
        const raw = await ctx.waterfall<ToolResult>('tools/execute', [call, def], () =>
          def.handler(call.args, ctx, call),
        )
        result = normalizeResult(await ctx.waterfall<ToolResult>('tools/post-execute', [call, raw], () => raw))
      } catch (err) {
        // tool/called 已经写出去了；异常也不能留下没有配对的 tool-call。
        // 照旧把异常向上抛，让本轮按原逻辑失败，同时补一个可投影的失败结果。
        const message = err instanceof Error ? err.message : String(err)
        session?.append(at, 'tool/completed', {
          ...meta,
          result: message.slice(0, 2000),
          ok: false,
          bytes: Buffer.byteLength(message),
          truncated: message.length > 2000,
          ...(call.signal?.aborted ? { interrupted: true } : {}),
        })
        throw err
      }
      const finishedAt = Date.now()

      // 事件里那份是**回显**, 不是数据。全文落记录库, 事件只带一个 id。
      // 这不是优化, 是分工: 事件流要能被完整回放, 而回放不该读几 MB 的 stdout
      const baseText = result.ok
        ? result.text
        : (result.error?.trim() || result.text.trim() || '工具执行失败（未返回原因）')
      const text = result.status && result.status !== 'ok'
        ? `[status: ${result.status}]\n${baseText}`
        : baseText
      /**
       * **没有 sessionId 的调用不落记录。**
       *
       * 自检 (invariant) 和 demo 探针就是这类: 它们跑工具验行为, 但没有会话。
       * 落进去的话, 用户在设置页看到的"最近用过 14 次 bash"其实是启动自检刷出来的,
       * 而那个数字正是他判断"要不要关掉这组工具"的依据 —— 假数据会让他关错东西。
       */
      // 只在**有会话**时落记录。自检 (invariant) 与 demo 探针跑工具时没有会话,
      // 它们落进来的话, 用户在设置页看到的"最近用过 14 次 bash"其实是启动自检
      // 刷出来的 —— 而那个数字正是他判断"要不要关掉这组工具"的依据
      const writer = call.internal === true ? undefined : call.sessionId ? ctx.get<RecordWriter>('records') : undefined
      const recordId = writer?.put({
        ...(call.sessionId ? { sessionId: call.sessionId } : {}),
        ...(call.runId ? { runId: call.runId } : {}),
        callId: call.id,
        tool: call.name,
        args: call.args,
        ok: result.ok,
        ...(result.error ? { error: result.error } : {}),
        text,
        ...(result.value === undefined ? {} : { value: result.value }),
        ...(result.status ? { status: result.status } : {}),
        ...(result.evidenceKey ? { evidenceKey: result.evidenceKey } : {}),
        ...(result.terminalForTarget === undefined ? {} : { terminalForTarget: result.terminalForTarget }),
        // 界面元信息: 工具自己给的 + 管线补的耗时。组名让界面能按组归类
        presentation: {
          group: def.group ?? 'core',
          elapsedMs: finishedAt - startedAt,
          ...(result.presentation ?? {}),
        },
        startedAt,
        finishedAt,
      })

      session?.append(at, 'tool/completed', {
        ...meta,
        // 事件是给人看的回显, 不是数据仓库 —— 两侧都封顶 2000,
        // 否则一个失败的 bash 能把 200KB stderr 灌进事件流, 每条 WS 帧都背着它
        result: text.slice(0, 2000),
        ok: result.ok,
        ...(result.status ? { status: result.status } : {}),
        ...(result.target ? { target: result.target } : {}),
        ...(result.evidenceKey ? { evidenceKey: result.evidenceKey } : {}),
        ...(result.terminalForTarget === undefined ? {} : { terminalForTarget: result.terminalForTarget }),
        ...(result.nextOptions?.length ? { nextOptions: [...result.nextOptions] } : {}),
        // 全文的真实大小 + 取全文的钥匙。`truncated` 让界面不必自己数长度
        bytes: Buffer.byteLength(text),
        truncated: text.length > 2000,
        ...(recordId ? { recordId } : {}),
      })
      return result
    },
  }

  ctx.set('tools', service)
  return () => defs.clear()
}

export const invariant = defineInvariant('@meng/tools', [
  {
    id: 'pipeline-has-owner',
    run(ctx) {
      const tools = ctx.get<ToolService>('tools')
      if (!tools) throw new Error('能力面 tools 未注册')
      // 管线必须存在监听器, 否则"可拦截"只是设计文档里的字
      if (typeof tools.call !== 'function') throw new Error('tools.call 缺失, 工具无法经由管线执行')
    },
  },
])

/** 转出去给插件用: 工具作者不该为了拿 schema 类型去依赖 @meng/llm。
 *  这个类型本来就住在 llm (provider 要按它拼请求), 这里只是转发, 不重新定义 */
export type { ToolSpec }
