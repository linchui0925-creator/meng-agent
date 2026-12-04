import type { Ctx } from '@meng/core'

export const TASK_ROUTER_CAPABILITY = 'task-router'

export type DeliveryMode = 'answer' | 'research' | 'edit' | 'multi' | 'long'
export type ContextLevel = 'none' | 'targeted' | 'local' | 'multi' | 'long'

/**
 * Task routing is a local context hint for UI and startup context.
 * It does not decide which registered tools the model may see or call.
 */
export interface TaskRoute {
  mode: DeliveryMode
  confidence: 'high' | 'medium' | 'low'
  reason: string
  workspaceContext: boolean
  contextLevel?: ContextLevel
}

export interface TaskRouteInput {
  sessionId: string
  text: string
  attachmentCount?: number
}

export interface TaskRouterService {
  /** Classify the current message without an extra model call. */
  classify(input: TaskRouteInput): TaskRoute
  /** Read the latest stored route, or classify the latest user turn when absent. */
  current(sessionId: string): TaskRoute | undefined
}

export function provideTaskRouter(ctx: Ctx, service: TaskRouterService) {
  return ctx.set<TaskRouterService>(TASK_ROUTER_CAPABILITY, service)
}

export function getTaskRouter(ctx: Ctx): TaskRouterService | undefined {
  return ctx.get<TaskRouterService>(TASK_ROUTER_CAPABILITY)
}

/**
 * Local rules only estimate the requested delivery shape. A wrong guess must not
 * hide capabilities: tool availability comes from the user's enabled plugins,
 * while tool_catalog is discovery-only.
 */
export function classifyTask(input: {
  text: string
  attachmentCount?: number
  planActive?: boolean
  goalActive?: boolean
  /** Whether the session already has a user turn; used to distinguish continuation from isolated input. */
  hasPriorTurn?: boolean
}): TaskRoute {
  const text = input.text.trim()
  const compact = text.replace(/\s+/g, ' ')
  const lower = compact.toLowerCase()

  if (input.goalActive) {
    return route('long', 'high', '会话已有进行中的长期目标。', 'long')
  }

  if (isExplicitLong(lower)) {
    return route('long', 'high', '用户明确要求持续推进、定时、后台或跨轮工作。', 'long')
  }

  if (input.planActive) {
    return route('multi', 'high', '用户处于 Plan 模式；实际权限由 Plan 模式边界决定。', 'multi')
  }

  if (isDirectAnswer(compact, lower, input.attachmentCount ?? 0)) {
    return route('answer', 'high', '看起来是解释、判断或日常问答。', 'none')
  }

  if (isLowSignalMessage(compact, lower, input.hasPriorTurn === true, input.attachmentCount ?? 0)) {
    return route('answer', 'low', '消息没有明确动作、目标或可执行路径。', 'none')
  }

  if (isMultiStep(lower)) {
    return route('multi', 'high', '任务包含多个连续动作。', 'multi')
  }

  if (isResearch(compact, lower)) {
    return route('research', 'medium', '任务以查资料、读网页或收集外部证据为主。', 'targeted')
  }

  if (isTargetedRead(compact, lower)) {
    return route('edit', 'high', '目标文件已经明确，只需要局部读取。', 'targeted')
  }

  if (isSmallEdit(compact, lower)) {
    return route('edit', 'medium', '任务看起来是边界明确的局部改动。', 'local')
  }

  return route('multi', 'medium', '这是需要调查和执行的开发任务，但不像跨轮长期目标。', 'multi')
}

function route(
  mode: DeliveryMode,
  confidence: TaskRoute['confidence'],
  reason: string,
  contextLevel: ContextLevel,
): TaskRoute {
  return {
    mode,
    confidence,
    reason,
    workspaceContext: mode !== 'answer' && contextLevel !== 'targeted',
    contextLevel,
  }
}

const LONG_RE = /长期|持续|每天|每日|定时|周期|定期|跨天|接下来.{0,8}天|长期目标|后台任务|持续监控|一直做|不断推进|goal|ralph/
const DIRECT_RE = /^(你好|您好|hi\b|hello\b|嗨|谢谢|感谢|解释一下|解释下|说明一下|说明下|请解释|请说明|用一句话解释|用一句话说明|请用一句话|什么是|是什么|为什么|怎么理解|如何理解|有什么区别|区别是什么|能否|可以吗|你觉得|帮我判断|用大白话|简单说)/
const IDENTITY_OR_SOCIAL_RE = /^(你是(?:谁|什么)|你叫什么|介绍一下你自己|介绍一下你|自我介绍|你能做什么|你会做什么|在吗|在不在|早上好|中午好|下午好|晚上好|晚安|再见|拜拜)/
const EXPLAIN_REQUEST_RE = /^(?:请|帮我|给我|替我|麻烦你|请你|你帮我)?\s*(?:解释一下|解释下|说明一下|说明下|用一句话解释|用一句话说明|什么是|是什么|为什么|怎么理解|如何理解|有什么区别|区别是什么)/
const HOW_TO_EXPLAIN_RE = /^(?:如何|怎么|怎样).{0,36}(?:理解|区分|判断|选择|使用|做|实现|开发|创建|安装|配置|工作|运行)/
const ACTION_START_RE = /^(?:请|帮我|给我|替我|麻烦你|请你|你帮我|给|把|帮|先|然后|接着|再|最后|重新|开始|执行|运行|检查|排查|读取|查看|打开|安装|发布|提交|更新|优化|重构|迁移|替换|接入|适配|写|创建|实现|开发|做|生成|修复|调整|增加|添加|移除|删除|处理|测试|构建|编译|部署|调查|搜索|查找|下载|上传|推送|加|删|修|改|换|移|隐藏|显示|美化|定制|改造|设计|搭建|弄|搞|规划|read|inspect|show|open|edit|write|create|build|test|run|fix|update|install|publish|download|upload|commit|deploy)/i
const QUESTION_RE = /[?？]\s*$|[吗呢]\s*$|是什么|为什么|怎么样|如何理解|区别|是否|怎么|如何/
const IMPERATIVE_RE = /帮我|给我|替我|请你|麻烦你|你帮我|需要你|把.+?(?:改|修|加|删|做|弄|换|移|隐藏|显示)|(?:改|修|加|删|做|弄|换|移)(?:一下|下)/
const ACTION_RE = /改|修|加|删|创建|实现|开发|运行|执行|测试|检查|排查|读取|查看|打开|安装|发布|提交|更新|优化|重构|迁移|替换|接入|适配|写一个|做一个|写个|做个|加个|生成|修复|调整|增加|移除|处理|看一下|看看|设计|搭建|弄|搞|read|inspect|show|open|edit|write|create|build|test|run|fix|update|install|publish|adapt|inspect/i
const READ_ACTION_RE = /读取|查看|打开|看一下|看看|读一下|read|inspect|show|open|cat\b/i
const WRITE_ACTION_RE = /改|修|写|编辑|创建|删除|移除|添加|替换|edit|write|create|delete|remove|replace|patch/i
const RESEARCH_RE = /https?:\/\/|网页|网址|链接|搜索|检索|查一下|查询|调研|研究|资料|文档|新闻|latest|web search|search the web|browse|look up|fetch|research/i
const RESEARCH_ACTION_RE = /查|搜|看|读|打开|总结|整理|对比|确认|find|read|browse|fetch|search|research|inspect|summari[sz]e|compare/i
const RESEARCH_WRITE_RE = /下载|保存|写入|创建|修改|安装|发布|提交|生成文件|download|save|write|create|edit|install|publish|commit/i
const SMALL_RE = /只改|只做|仅改|仅做|小改|微调|一行|文案|颜色|间距|字体|图标|按钮|标题|提示语|占位符|placeholder|tooltip|样式|居中|隐藏|显示|大小|边距|圆角|布局|only|small|tiny|one line|color|spacing|font|icon|button|title|tooltip|style|center|hide|show|size|margin|radius|layout/i
const BROAD_RE = /完整|全量|所有|整个|全仓|架构|重构|插件|发布|市场|多端|桌面端|移动端|前后端|数据库|接口|api|长任务|测试用例|迁移|适配|接入|安装|下载|部署|plugin|market|architecture|refactor|all files|whole repo|desktop|mobile|frontend and backend|database|integration|migration|deploy/i
/**
 * 动词 + 产物的建造意图。句首正则抓不到「一个飞机…设计一个插件」这种把动词写在中间的句子,
 * 所以这里不锚定句首, 只要求「动词 … 产物名词」同时出现。
 */
const BUILD_INTENT_RE = /(?:设计|开发|实现|创建|搭建|写|做|加|添加|增加|生成|改造|定制|接入|适配|弄|搞|来).{0,12}?(?:一个|一套|一款|个|些)?\s*(?:插件|功能|页面|组件|工具|脚本|接口|服务|应用|系统|模块|面板|卡片|按钮|样式|主题|技能|流程|任务|小工具|计算器|游戏|机器人|提示词|文档)/
/** 在这个产品里出现就基本等于「去干活」的主题词。故意不含 接口/api/安装/下载/发布 这类日常问答也会用到的词。 */
const WORK_TOPIC_RE = /插件|前后端|全仓|重构|架构|桌面端|移动端|数据库|长任务|测试用例/

const EXPLICIT_TARGET_RE = /(?:^|\s)(?:[\w.-]+\/)+[\w.-]+|`[^`]+`|[\w-]+\.(?:tsx?|jsx?|css|json|ya?ml|md)/
const MULTI_STEP_RE = /(?:先|然后|接着|最后|并|同时|再|之后).{0,28}(?:改|修|加|补|创建|实现|运行|执行|测试|检查|验证|确认|发布|安装|更新|移除|调整|写|做|生成)/
const NEW_TASK_RE = /(?:新任务|另一个|另外|再做|重新|从头|换成|改成|开始做|帮我(?:做|加|改|实现|创建)|开发|实现|创建|添加|增加|删除|修复|迁移|重构|设计|搭建|弄|搞|写一个|做一个|加一个|写个|做个|加个)/
const CONTINUATION_RE = /(?:继续|接着|然后|下一步|现在|完成|做完|好了|结果|进度|摸清|说说|看看|为什么|怎么|如何|可以|没问题|对|嗯|？|\?)/

export function isContinuationTask(text: string): boolean {
  const compact = text.trim()
  if (!compact || NEW_TASK_RE.test(compact)) return false
  return CONTINUATION_RE.test(compact)
}

function isExplicitLong(text: string): boolean {
  return LONG_RE.test(text)
}

function isLowSignalMessage(
  text: string,
  lower: string,
  hasPriorTurn: boolean,
  attachmentCount: number,
): boolean {
  if (attachmentCount > 0 || text.length > 80) return false
  // “继续” still refers to the previous task. A bare digit or greeting does not.
  if (hasPriorTurn && isContinuationTask(text)) return false
  if (IMPERATIVE_RE.test(lower) || hasActionIntent(lower)) return false
  if (NEW_TASK_RE.test(lower) || MULTI_STEP_RE.test(lower)) return false
  if (BUILD_INTENT_RE.test(lower) || WORK_TOPIC_RE.test(lower)) return false
  return !EXPLICIT_TARGET_RE.test(text)
}

function isDirectAnswer(text: string, lower: string, attachmentCount: number): boolean {
  if (!text || attachmentCount > 0) return false
  if (text.length > 360) return false
  // Identity and greeting questions are answers even in a session with prior work.
  if (IDENTITY_OR_SOCIAL_RE.test(lower)) return true
  // Explanation questions are answers even when they contain action words.
  if (DIRECT_RE.test(lower) || EXPLAIN_REQUEST_RE.test(lower) || HOW_TO_EXPLAIN_RE.test(compactForQuestion(lower))) return true
  // Only an action at the intent boundary makes a question a work request.
  // “你看到会话上运行的宠物吗” contains 运行 as a modifier and must stay an answer.
  if (IMPERATIVE_RE.test(lower) || hasActionIntent(lower) || NEW_TASK_RE.test(lower) || MULTI_STEP_RE.test(lower)) {
    return false
  }
  if (!QUESTION_RE.test(text)) return false
  return true
}

function hasActionIntent(text: string): boolean {
  return ACTION_START_RE.test(text)
}

function compactForQuestion(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function isMultiStep(lower: string): boolean {
  return MULTI_STEP_RE.test(lower)
}

function isTargetedRead(text: string, lower: string): boolean {
  if (text.length > 500) return false
  if (BROAD_RE.test(lower) || isMultiStep(lower)) return false
  if (!READ_ACTION_RE.test(lower) || !EXPLICIT_TARGET_RE.test(text)) return false
  return !WRITE_ACTION_RE.test(lower)
}

function isResearch(text: string, lower: string): boolean {
  if (!RESEARCH_RE.test(text)) return false
  if (!RESEARCH_ACTION_RE.test(lower)) return false
  if (RESEARCH_WRITE_RE.test(lower)) return false
  return true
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
  if (row.mode !== 'answer' && row.mode !== 'research' && row.mode !== 'edit' && row.mode !== 'multi' && row.mode !== 'long') return false
  if (row.confidence !== 'high' && row.confidence !== 'medium' && row.confidence !== 'low') return false
  return typeof row.reason === 'string' && typeof row.workspaceContext === 'boolean'
}
