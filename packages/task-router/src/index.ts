import type { Ctx } from '@meng/core'

export const TASK_ROUTER_CAPABILITY = 'task-router'

export type DeliveryMode = 'answer' | 'edit' | 'multi' | 'long'

/**
 * 任务路由只提供界面和指标需要的轻量提示。
 * 它不决定模型能用哪些工具，也不要求模型必须创建 Todo、Plan 或 Goal。
 */
export interface TaskRoute {
  mode: DeliveryMode
  confidence: 'high' | 'medium' | 'low'
  reason: string
  workspaceContext: boolean
}

export interface TaskRouteInput {
  sessionId: string
  text: string
  attachmentCount?: number
}

export interface TaskRouterService {
  /** 根据当前消息与会话状态生成交付模式提示；不额外调用模型。 */
  classify(input: TaskRouteInput): TaskRoute
  /** 读取最近一轮已保存的路由提示。没有用户轮次时返回 undefined。 */
  current(sessionId: string): TaskRoute | undefined
}

export function provideTaskRouter(ctx: Ctx, service: TaskRouterService) {
  return ctx.set<TaskRouterService>(TASK_ROUTER_CAPABILITY, service)
}

export function getTaskRouter(ctx: Ctx): TaskRouterService | undefined {
  return ctx.get<TaskRouterService>(TASK_ROUTER_CAPABILITY)
}

/**
 * 本地规则只判断“看起来像哪类任务”，用于首屏提示、指标和上下文开关。
 * 即使分类错了，模型仍可根据用户目标和实际工具结果自行调整路径。
 */
export function classifyTask(input: {
  text: string
  attachmentCount?: number
  planActive?: boolean
  goalActive?: boolean
}): TaskRoute {
  const text = input.text.trim()
  const compact = text.replace(/\s+/g, ' ')
  const lower = compact.toLowerCase()

  if (input.goalActive) {
    return route('long', 'high', '会话已有进行中的长期目标。')
  }

  if (isExplicitLong(lower)) {
    return route('long', 'high', '用户明确要求持续推进、定时、后台或跨轮工作。')
  }

  if (input.planActive) {
    return route('multi', 'high', '用户处于 Plan 模式；实际权限由 Plan 模式边界决定。')
  }

  if (isDirectAnswer(compact, lower, input.attachmentCount ?? 0)) {
    return route('answer', 'high', '看起来是解释、判断或日常问答。')
  }

  if (isMultiStep(lower)) {
    return route('multi', 'high', '任务包含多个连续动作。')
  }

  if (isSmallEdit(compact, lower)) {
    return route('edit', 'medium', '任务看起来是边界明确的局部改动。')
  }

  return route('multi', 'medium', '这是需要调查和执行的开发任务，但不像跨轮长期目标。')
}

function route(
  mode: DeliveryMode,
  confidence: TaskRoute['confidence'],
  reason: string,
): TaskRoute {
  return {
    mode,
    confidence,
    reason,
    workspaceContext: mode !== 'answer',
  }
}

const LONG_RE = /长期|持续|每天|每日|定时|周期|定期|跨天|接下来.{0,8}天|长期目标|后台任务|持续监控|一直做|不断推进|goal|ralph/
const DIRECT_RE = /^(你好|您好|hi\b|hello\b|嗨|谢谢|感谢|解释一下|解释下|说明一下|说明下|请解释|请说明|用一句话解释|用一句话说明|请用一句话|什么是|是什么|为什么|怎么理解|如何理解|有什么区别|区别是什么|能否|可以吗|你觉得|帮我判断|用大白话|简单说)/
const QUESTION_RE = /[?？]\s*$|[吗呢]\s*$|是什么|为什么|怎么样|如何理解|区别|是否|怎么|如何/
const IMPERATIVE_RE = /帮我|给我|替我|请你|麻烦你|你帮我|需要你|把.+?(?:改|修|加|删|做|弄|换|移|隐藏|显示)|(?:改|修|加|删|做|弄|换|移)(?:一下|下)/
const ACTION_RE = /改|修|加|删|创建|实现|开发|运行|执行|测试|检查|排查|读取|打开|安装|发布|提交|更新|优化|重构|迁移|替换|接入|适配|写一个|做一个|生成|修复|调整|增加|移除|处理|看一下|看看/
const SMALL_RE = /只改|只做|仅改|仅做|小改|微调|一行|文案|颜色|间距|字体|图标|按钮|标题|提示语|占位符|placeholder|tooltip|样式|居中|隐藏|显示|大小|边距|圆角|布局/
const BROAD_RE = /完整|全量|所有|整个|全仓|架构|重构|插件|发布|市场|多端|桌面端|移动端|前后端|数据库|接口|api|长任务|测试用例|迁移|适配|接入|安装|下载|部署/
const EXPLICIT_TARGET_RE = /(?:^|\s)(?:[\w.-]+\/)+[\w.-]+|`[^`]+`|[\w-]+\.(?:tsx?|jsx?|css|json|ya?ml|md)/
const MULTI_STEP_RE = /(?:先|然后|接着|最后|并|同时|再|之后).{0,28}(?:改|修|加|补|创建|实现|运行|执行|测试|检查|验证|确认|发布|安装|更新|移除|调整|写|做|生成)/
const NEW_TASK_RE = /(?:新任务|另一个|另外|再做|重新|从头|换成|改成|开始做|帮我(?:做|加|改|实现|创建)|开发|实现|创建|添加|增加|删除|修复|迁移|重构)/
const CONTINUATION_RE = /(?:继续|接着|然后|下一步|现在|完成|做完|好了|结果|进度|摸清|说说|看看|为什么|怎么|如何|可以|没问题|对|嗯|？|\?)/

export function isContinuationTask(text: string): boolean {
  const compact = text.trim()
  if (!compact || NEW_TASK_RE.test(compact)) return false
  return CONTINUATION_RE.test(compact)
}

function isExplicitLong(text: string): boolean {
  return LONG_RE.test(text)
}

function isDirectAnswer(text: string, lower: string, attachmentCount: number): boolean {
  if (!text || attachmentCount > 0) return false
  if (text.length > 360) return false
  if (IMPERATIVE_RE.test(lower)) return false
  if (DIRECT_RE.test(lower)) return true
  if (!QUESTION_RE.test(text)) return false
  // 问“怎么装/为什么报错”通常先要解释；“帮我把/给我改”才是动手任务。
  return true
}

function isMultiStep(lower: string): boolean {
  return MULTI_STEP_RE.test(lower)
}

function isSmallEdit(text: string, lower: string): boolean {
  if (!ACTION_RE.test(lower)) return false
  if (BROAD_RE.test(lower) || isMultiStep(lower)) return false
  if (EXPLICIT_TARGET_RE.test(text)) return true
  return SMALL_RE.test(lower) && text.length <= 260
}

export function isTaskRoute(value: unknown): value is TaskRoute {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  if (row.mode !== 'answer' && row.mode !== 'edit' && row.mode !== 'multi' && row.mode !== 'long') return false
  if (row.confidence !== 'high' && row.confidence !== 'medium' && row.confidence !== 'low') return false
  return typeof row.reason === 'string' && typeof row.workspaceContext === 'boolean'
}
