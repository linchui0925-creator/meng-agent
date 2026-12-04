/**
 * @meng/subagent — 子智能体能力面。
 *
 * 这层只定义"如何启动一个隔离的子运行"，不规定它由进程内、线程还是远程
 * provider 实现。工具、Ralph 和其他编排插件都只认这条缝。
 */
import type { Ctx, Disposer } from '@meng/core'

export const SUBAGENT_CAPABILITY = 'subagent'

export type SubagentStatus = 'completed' | 'failed' | 'aborted' | 'budget-limited'
export type SubagentLiveStatus = 'running' | 'waiting_external' | 'stalled' | SubagentStatus
export type SubagentRole = 'explorer' | 'reviewer' | 'worker'

export interface SubagentRequest {
  parentSessionId: string
  objective: string
  title?: string
  role?: SubagentRole
  /** 子代理运行时父代理负责的非重叠工作线。 */
  mainLane?: string
  /** Worker 可写的路径范围；相对工作区。Explorer/Reviewer 不需要。 */
  writeScope?: string[]
  workspace?: string
  model?: string
  runId?: string
  signal?: AbortSignal
}

export interface SubagentResult {
  id: string
  sessionId: string
  status: SubagentStatus
  summary: string
  error?: string
  role?: SubagentRole
  mainLane?: string
  writeScope?: string[]
  startedAt: number
  finishedAt: number
}

export interface SubagentSnapshot {
  id: string
  sessionId: string
  /** running 表示仍在执行；超时本身不是失败。 */
  status: SubagentLiveStatus
  settled: boolean
  role?: SubagentRole
  objective?: string
  mainLane?: string
  writeScope?: string[]
  startedAt: number
  lastActivityAt: number
  lastEventSeq?: number
  lastTool?: string
  lastText?: string
  toolCalls: number
  summary?: string
  error?: string
  finishedAt?: number
  /** wait 到期时仍 running 的标记；不是失败。 */
  waitTimedOut?: boolean
}

export interface SubagentRun {
  id: string
  sessionId: string
  role?: SubagentRole
  objective?: string
  mainLane?: string
  writeScope?: string[]
  startedAt: number
  done: Promise<SubagentResult>
  snapshot(): SubagentSnapshot
  wait(timeoutMs?: number): Promise<SubagentSnapshot>
  cancel(): void
}

export interface SubagentService {
  start(input: SubagentRequest): SubagentRun
  get(id: string): SubagentRun | undefined
  list(parentSessionId?: string): SubagentRun[]
  status(id: string): SubagentSnapshot | undefined
  wait(id: string, timeoutMs?: number): Promise<SubagentSnapshot | undefined>
}

export function provideSubagent(ctx: Ctx, service: SubagentService): Disposer {
  return ctx.set(SUBAGENT_CAPABILITY, service)
}

export function getSubagent(ctx: Ctx): SubagentService | undefined {
  return ctx.get<SubagentService>(SUBAGENT_CAPABILITY)
}
