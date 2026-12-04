import type { Ctx, Disposer } from '@meng/core'
import type { PromptService } from '@meng/prompt'
import type { SessionEvent, SessionService } from '@meng/session'
import type { ToolCall, ToolService, ToolSpec } from '@meng/tools'
import {
  classifyTask,
  isTaskRoute,
  provideTaskRouter,
  type TaskRoute,
  type TaskRouterService,
} from '@meng/task-router'

export const name = 'meng-plugin-task-router'
export const inject = ['session', 'prompt', 'tools']

const TOOL_CATALOG = 'tool_catalog'
const CATALOG_GROUP = 'catalog'

const GROUP_SUMMARIES: Record<string, string> = {
  core: 'Read, search, edit files, run local commands, and ask the user.',
  'dsh-purge': 'Inspect or control dsh-purge prompt injection, rules, skills, probes, and modes.',
  redteam: 'Manage red-team engagements, assets, evidence, credentials, and POC records.',
  web: 'Fetch web pages when the task needs current external information.',
  memory: 'Search prior conversations only when the user explicitly asks for history.',
  skill: 'Load project skill instructions when a task matches a skill.',
  jobs: 'Inspect or stop background jobs and their output.',
  plan: 'Enter or leave Plan mode for explicit planning work.',
  todo: 'Track a multi-step execution checklist.',
  goal: 'Create and maintain a long-running objective across turns.',
  subagent: 'Delegate isolated work and inspect child-agent progress.',
  ralph: 'Run a fresh-agent iterative loop when explicitly requested.',
  'plugin-studio': 'Create or modify Dream plugins. Load this before inspecting plugin host or example source; studio_create returns the working scaffold and API.',
  'plugin-build': 'Build, pack, and verify plugin packages when the default finish flow is insufficient.',
  'plugin-install': 'Install, uninstall, or roll back plugin packages.',
  'plugin-profile': 'Inspect or change plugins registered in the running Dream profile.',
  'plugin-market': 'Discover, publish, source, and measure plugins in the market.',
  'plugin-signing': 'Create signing keys, sign packages, and manage trusted publishers.',
}

const GROUP_ORDER = [
  'core', 'dsh-purge', 'redteam', 'web', 'memory', 'skill', 'jobs', 'plan', 'todo', 'goal', 'subagent', 'ralph',
  'plugin-studio', 'plugin-build', 'plugin-install', 'plugin-profile', 'plugin-market', 'plugin-signing',
]

export function apply(ctx: Ctx): Disposer {
  const session = ctx.get<SessionService>('session')
  const prompt = ctx.get<PromptService>('prompt')
  const tools = ctx.get<ToolService>('tools')
  if (!session || !prompt || !tools) throw new Error('task-router 需要 session / prompt / tools')
  const offs: Disposer[] = []
  const searchCache = new Map<string, string>()

  const classify = (input: { sessionId: string; text: string; attachmentCount?: number }): TaskRoute => {
    const events = session.read(input.sessionId)
    const state = sessionSignals(events)
    return classifyTask({
      text: input.text,
      ...(input.attachmentCount === undefined ? {} : { attachmentCount: input.attachmentCount }),
      ...(state.planActive ? { planActive: true } : {}),
      ...(state.goalActive ? { goalActive: true } : {}),
      hasPriorTurn: events.some((event) => event.type === 'turn/started'),
    })
  }

  const service: TaskRouterService = {
    classify,
    current(sessionId) {
      const events = session.read(sessionId)
      const turn = latestTurn(events)
      if (!turn) return undefined
      const stored = (turn.data as { taskRoute?: unknown }).taskRoute
      if (isTaskRoute(stored)) return stored
      const data = turn.data as { text?: unknown; attachments?: unknown }
      return classify({
        sessionId,
        text: typeof data.text === 'string' ? data.text : '',
        ...(Array.isArray(data.attachments) ? { attachmentCount: data.attachments.length } : {}),
      })
    },
  }

  offs.push(provideTaskRouter(ctx, service))

  const availableGroups = (): Array<{ id: string; tools: string[]; enabled: boolean; summary: string }> => {
    const descriptors = typeof tools.describe === 'function' ? tools.describe() : []
    const byGroup = new Map<string, string[]>()
    for (const descriptor of descriptors) {
      const uses = byGroup.get(descriptor.group) ?? []
      uses.push(...descriptor.scope.useFor)
      byGroup.set(descriptor.group, uses)
    }
    return tools.groups()
      .map((group) => ({
        ...group,
        summary: GROUP_SUMMARIES[group.id] ?? scopeSummary(byGroup.get(group.id) ?? []) ?? fallbackSummary(group.tools),
      }))
      .sort((a, b) => groupRank(a.id) - groupRank(b.id) || a.id.localeCompare(b.id))
  }

  const loadedGroupsFor = (sessionId: string): Set<string> => {
    const loaded = new Set<string>()
    if (!sessionId) return loaded
    for (const event of session.read(sessionId)) {
      if (event.type !== 'tool/catalog') continue
      const data = event.data as { action?: unknown; group?: unknown }
      if (data.action === 'load' && typeof data.group === 'string' && data.group.trim()) {
        loaded.add(data.group.trim())
      }
    }
    return loaded
  }

  const allowedNames = (sessionId: string): Set<string> => {
    const groupTools = new Map(tools.groups().map((group) => [group.id, group.tools]))
    const allowed = new Set<string>([TOOL_CATALOG])
    for (const group of loadedGroupsFor(sessionId)) {
      for (const name of groupTools.get(group) ?? []) allowed.add(name)
    }
    return allowed
  }

  // This policy is intentionally route-independent. Every task starts with the
  // compact catalog; the model chooses which capability group to load.
  offs.push(tools.registerPolicy({
    id: 'tool-catalog.discovery',
    order: 20,
    decide(input) {
      const allowed = allowedNames(input.sessionId)
      return {
        allow: input.tools.map((tool) => tool.name).filter((name) => allowed.has(name)),
        reason: 'Capability schemas are injected only for groups loaded through tool_catalog.',
      }
    },
  }))

  offs.push(tools.register({
    name: TOOL_CATALOG,
    group: CATALOG_GROUP,
    mutates: true,
    scope: {
      target: 'state',
      access: ['read', 'write'],
      effect: 'local',
      resultKind: 'state',
      useFor: ['Inspect capability summaries or load one group’s full tool schemas.'],
    },
    description:
      'Inspect the compact capability directory or load one capability group. Loading exposes that group’s full tool schemas on the next model step; it does not execute a tool.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'search', 'load'] },
        query: { type: 'string', description: 'Search text for action=search.' },
        group: { type: 'string', description: 'Capability group id for action=load.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    handler(args, _ctx, call?: ToolCall) {
      const sessionId = call?.sessionId ?? ''
      const action = String(args.action ?? '')
      const loaded = loadedGroupsFor(sessionId)
      if (action === 'list') {
        return {
          ok: true, text: catalogText(availableGroups(), loaded),
          status: 'ok', target: 'capability-groups', evidenceKey: 'catalog:list',
        }
      }
      if (action === 'search') {
        const query = String(args.query ?? '').trim()
        if (!query) {
          return {
            ok: false, text: '', error: 'action=search requires query.', status: 'needs-user',
            target: 'query', nextOptions: ['Provide capability search text.'],
          }
        }
        const key = `${[...loaded].sort().join(',')}:${query.toLowerCase()}`
        const cached = searchCache.get(key)
        if (cached) {
          return {
            ok: true, text: `Catalog search cache hit.\n${cached}`, status: 'ok',
            target: query, evidenceKey: `catalog:search:${query.toLowerCase()}`,
          }
        }
        const text = searchText(query, availableGroups(), tools.list(), loaded)
        searchCache.set(key, text)
        return { ok: true, text, status: 'ok', target: query, evidenceKey: `catalog:search:${query.toLowerCase()}` }
      }
      const group = String(args.group ?? '').trim()
      if (action === 'load' && group) {
        if (!sessionId) {
          return {
            ok: false, text: '', error: 'action=load requires session context.', status: 'failed',
            target: 'session', terminalForTarget: true,
          }
        }
        const target = availableGroups().find((item) => item.id === group && item.enabled && item.id !== CATALOG_GROUP)
        if (!target) {
          return {
            ok: false, text: '', error: `Unknown or disabled capability group: ${group}`, status: 'missing',
            target: group, terminalForTarget: true,
            nextOptions: ['Use tool_catalog(action="list") to see enabled groups.'],
          }
        }
        if (loaded.has(group)) {
          return {
            ok: true, text: `Capability group already loaded: ${group}. Its tools are available in the current tool list.`,
            status: 'ok', target: group, evidenceKey: `catalog:loaded:${group}`, terminalForTarget: true,
          }
        }
        session.append(sessionId, 'tool/catalog', { action: 'load', group })
        searchCache.clear()
        return {
          ok: true, text: `Loaded capability group: ${group}. Its full tool schemas will be available on the next model step.`,
          status: 'ok', target: group, evidenceKey: `catalog:load:${group}`,
        }
      }
      return {
        ok: false, text: '', error: 'action must be list, search, or load with group.', status: 'needs-user',
        target: 'action', terminalForTarget: true,
      }
    },
  }))

  offs.push(prompt.runtimeSection({
    id: 'tools/catalog',
    order: 120,
    render: (_ctx, input) => {
      if (!hasTool(input?.availableTools, TOOL_CATALOG)) return ''
      return catalogText(availableGroups(), loadedGroupsFor(input?.sessionId ?? ''))
    },
  }))

  return () => {
    searchCache.clear()
    for (const off of offs.reverse()) off()
  }
}

function latestTurn(events: readonly SessionEvent[]): SessionEvent | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'turn/started') return events[i]
  }
  return undefined
}

function sessionSignals(events: readonly SessionEvent[]): { planActive: boolean; goalActive: boolean } {
  let planActive = false
  let goalActive = false
  for (const event of events) {
    if (event.type === 'plan/mode') {
      planActive = (event.data as { active?: unknown }).active === true
    }
    if (event.type === 'goal/change') {
      const goal = (event.data as { goal?: unknown }).goal
      if (!goal || typeof goal !== 'object') {
        goalActive = false
      } else {
        const phase = (goal as { phase?: unknown }).phase
        goalActive = phase === 'active' || phase === 'paused' || phase === 'blocked'
      }
    }
  }
  return { planActive, goalActive }
}

function hasTool(available: readonly string[] | undefined, name: string): boolean {
  return available === undefined || available.includes(name)
}

function groupRank(id: string): number {
  const index = GROUP_ORDER.indexOf(id)
  return index < 0 ? 100 : index
}

function fallbackSummary(names: readonly string[]): string {
  return names.length > 0 ? `${names.length} tools: ${names.slice(0, 4).join(', ')}.` : 'No tools.'
}

function scopeSummary(useFor: readonly string[]): string | undefined {
  const unique = [...new Set(useFor.map((item) => item.trim()).filter(Boolean))]
  return unique.length > 0 ? unique.slice(0, 3).join(' ') : undefined
}

function stateLabel(
  group: { id: string },
  loadedGroups: ReadonlySet<string>,
): string {
  return loadedGroups.has(group.id) ? ' [loaded]' : ''
}

function catalogText(
  groups: ReadonlyArray<{ id: string; tools: string[]; enabled: boolean; summary: string }>,
  loadedGroups: ReadonlySet<string>,
): string {
  const rows = groups
    .filter((group) => group.enabled && group.id !== CATALOG_GROUP)
    .map((group) => `- ${group.id}${stateLabel(group, loadedGroups)}: ${group.summary}`)
  return [
    '<tool-groups>',
    'All listed groups are enabled. Their full tool schemas are not loaded yet. Use tool_catalog(action="load", group="<id>") when a group is needed; its schemas become available on the next model step. [loaded] means that group is already available.',
    ...rows,
    '</tool-groups>',
  ].join('\n')
}

function searchText(
  query: string,
  groups: ReadonlyArray<{ id: string; tools: string[]; enabled: boolean; summary: string }>,
  specs: readonly ToolSpec[],
  loadedGroups: ReadonlySet<string>,
): string {
  const needle = query.toLowerCase().trim()
  const terms = [...new Set(
    needle.split(/\s+/).filter((term) => term.length > 1 || /[\u3400-\u9fff]/.test(term)),
  )]
  const probes = terms.length > 0 ? terms : [needle]
  const specByName = new Map(specs.map((spec) => [spec.name, spec]))
  const matches = groups
    .filter((group) => group.enabled && group.id !== CATALOG_GROUP)
    .map((group) => {
      const toolText = group.tools
        .map((name) => {
          const spec = specByName.get(name)
          return `${name} ${spec?.description ?? ''}`
        })
        .join(' ')
      const haystack = `${group.id} ${group.summary} ${toolText}`.toLowerCase()
      const groupId = group.id.toLowerCase()
      const exactBonus = groupId === needle ? 8 : groupId.includes(needle) ? 4 : 0
      const score = exactBonus + probes.reduce((total, term) => total + (haystack.includes(term) ? 1 : 0), 0)
      return { group, score }
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || groupRank(a.group.id) - groupRank(b.group.id))
  if (matches.length === 0) return 'No matching capability group.'
  return [
    'Matching capability groups:',
    ...matches.map(({ group }) => `- ${group.id}${stateLabel(group, loadedGroups)}: ${group.summary}`),
    'Load a matching group before using its tools. Loading exposes its full schemas on the next model step.',
  ].join('\n')
}
