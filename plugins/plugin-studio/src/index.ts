import { readFileSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { defineInvariant, type Ctx, type StatusGraph } from '@meng/core'
import { buildPlugin } from './build.ts'
import { packPlugin, verifyPlugin, verifyPluginPackage } from './package.ts'
import { installArchive, installPackage, rollbackLast, uninstallPlugin } from './install.ts'
import { ProfileStore } from '@meng/plugin-manifest'
import { loadCatalog, loadSignedCatalog, searchCatalog, findUpdates, installFromCatalog, type RevocationList } from './catalog.ts'
import { PublisherStore } from './publishers.ts'
import { LocalPluginTelemetry } from './telemetry.ts'
import { OfficialSourceStore } from './sources.ts'
import { MarketOperations } from './market.ts'
import { addTrustedKey, generateSigningKey, signArchive, writeSignature } from './signing.ts'
import { scaffoldPlugin } from './scaffold.ts'
import type { AdapterKind } from './manifest.ts'
import type { FrontendUiMode, PluginKind } from './types.ts'
import { validatePlugin } from './validate.ts'
import { advanceStudioWorkflow, initialStudioWorkflow, isStudioWorkflow, type StudioStep, type StudioStepName } from './workflow.ts'
import type { PluginRow } from '@meng/modules'

export { buildPlugin } from './build.ts'
export { packPlugin, verifyPlugin, verifyPluginPackage } from './package.ts'
export { installArchive, installPackage, rollbackLast, uninstallPlugin, type InstallOptions, type InstallResult, type PackageInstallOptions, type RollbackResult, type UninstallResult } from './install.ts'
export { addTrustedKey, generateSigningKey, readSignature, readTrustStore, signArchive, verifyArchiveSignature, writeSignature, type SignatureEnvelope, type SigningKey, type TrustStore } from './signing.ts'
export { compareVersions, findUpdates, installFromCatalog, latestVersion, loadCatalog, resolveVersion, rolloutBucket, searchCatalog, validateCatalog, type CatalogPlugin, type CatalogUpdate, type CatalogVersion, type PluginCatalog } from './catalog.ts'
export { PublisherStore, type PublisherRecord } from './publishers.ts'
export { LocalPluginTelemetry, type PluginEvent, type TelemetrySummary } from './telemetry.ts'
export { OfficialSourceStore, type OfficialSource } from './sources.ts'
export { MarketOperations, type MarketDashboard, type MarketPaths, type MarketSearchResult } from './market.ts'
export { scaffoldPlugin } from './scaffold.ts'
export type {
  BuildResult,
  PackResult,
  PluginKind,
  ScaffoldOptions,
  FrontendUiMode,
  ScaffoldResult,
  ValidationResult,
  VerifyResult,
} from './types.ts'
export { validatePlugin } from './validate.ts'
export { validateProfileManifest, type ProfileValidation } from './profile.ts'
export {
  ADAPTER_KINDS,
  RUNTIME_MODES,
  validateMengExtensions,
  type AdapterKind,
  type AdapterRuntimeMode,
  type ManifestReport,
} from './manifest.ts'

export const name = 'meng-plugin-studio'
export const inject = ['tools', 'prompt', 'web']

interface ToolDef {
  name: string
  description: string
  parameters: Record<string, unknown>
  mutates?: boolean
  group?: string
  timeoutMs?: number
  handler(args: Record<string, unknown>, ctx?: unknown, call?: { sessionId?: string }): Promise<unknown> | unknown
}

interface Tools {
  register(def: ToolDef): () => void
  list(): Array<{ name: string }>
}

interface Prompt {
  section(section: { id: string; order: number; render(): string }): () => void
}

interface Web {
  op(name: string, handler: (payload: Record<string, unknown>) => unknown): () => void
  pluginRoot(id: string, dir: string): () => void
  broadcast(type: string, payload?: unknown, meta?: { sessionId?: string; runId?: string }): void
}

interface Platform {
  app?: { restart(): Promise<void> | void }
}

interface ProfileRuntime {
  plugins?: Array<{ pluginId?: string }>
}

const writeSchema = {
  type: 'object',
  properties: {
    directory: { type: 'string', description: '插件目录' },
    confirm: { type: 'boolean', description: '用户已明确同意写入或执行生成代码' },
  },
  required: ['directory', 'confirm'],
  additionalProperties: false,
}

export function isInstallEvidenceEvent(event: { type: string; data: unknown }): boolean {
  if (event.type !== 'tool/completed' || !event.data || typeof event.data !== 'object') return false
  const data = event.data as { tool?: unknown; ok?: unknown }
  return data.ok === true && (
    data.tool === 'studio_finish' ||
    data.tool === 'studio_install' ||
    data.tool === 'studio_install_package'
  )
}

export function apply(ctx: Ctx): void {
  const tools = ctx.get<Tools>('tools')
  const prompt = ctx.get<Prompt>('prompt')
  const web = ctx.get<Web>('web')
  const graph = ctx.get<StatusGraph>('graph')
  const platform = ctx.get<Platform>('platform')
  const profileRuntime = ctx.get<ProfileRuntime>('plugin-profile')
  const workflows = new Map<string, { label: string; steps: StudioStep[] }>()
  const externalIds = new Set((profileRuntime?.plugins ?? []).flatMap((item) => typeof item.pluginId === 'string' ? [item.pluginId] : []))
  if (!tools || !prompt || !web) throw new Error('需要 tools、prompt 与 web 能力面')

  const hotClientOffs = new Map<string, () => void>()
  const hotAdd = (installed: import('./install.ts').InstallResult): boolean => {
    if (!installed.client) return false
    hotClientOffs.get(installed.pluginId)?.()
    hotClientOffs.set(installed.pluginId, web.pluginRoot(installed.pluginId, installed.client.dir))
    const platforms = installed.client.platforms?.filter((item): item is 'web' | 'desktop' | 'mobile' => item === 'web' || item === 'desktop' || item === 'mobile')
    const row: PluginRow = {
      id: installed.pluginId,
      url: `/plugins/${installed.pluginId}/client.js?v=${encodeURIComponent(installed.version)}`,
      platforms: platforms?.length ? platforms : ['web', 'desktop', 'mobile'],
      inject: [],
      immediately: installed.client.immediately === true,
      origin: 'external',
    }
    web.broadcast('plugin/runtime-add', { plugin: row, version: installed.version })
    return true
  }
  const hotRemove = (pluginId: string, version?: string): void => {
    hotClientOffs.get(pluginId)?.()
    hotClientOffs.delete(pluginId)
    web.broadcast('plugin/runtime-remove', { id: pluginId, ...(version ? { version } : {}) })
  }
  ctx.effect(() => () => {
    for (const off of hotClientOffs.values()) off()
    hotClientOffs.clear()
  })

  const session = ctx.get<{ read(sessionId: string): Array<{ seq: number; type: string; data: unknown }>; workspaceOf?(sessionId: string): string | undefined }>('session')
  const workspacePath = (raw: string, call: { sessionId?: string } | undefined): string => {
    const workspace = call?.sessionId ? session?.workspaceOf?.(call.sessionId) : undefined
    const root = resolve(workspace ?? process.cwd())
    const target = resolve(root, raw)
    const rel = relative(root, target)
    const foreignWindowsPath = process.platform !== 'win32' && (/^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\'))
    if (foreignWindowsPath || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`插件工坊路径必须位于当前工作区: ${raw}`)
    }
    return target
  }
  // Studio workflow 是插件工坊自己的阶段状态，不是主任务 Todo。
  // 写进 todo/write 会覆盖模型计划并造成 plan/acceptance 丢失。
  const readWorkflow = (call: { sessionId?: string } | undefined, label: string): StudioStep[] | undefined => {
    if (!call?.sessionId) return undefined
    const saved = workflows.get(call.sessionId)
    return saved?.label === label ? saved.steps : undefined
  }

  const writeWorkflow = (call: { sessionId?: string } | undefined, label: string, steps: StudioStep[]): StudioStep[] => {
    if (call?.sessionId) workflows.set(call.sessionId, { label, steps })
    return steps
  }

  const startWorkflow = (call: { sessionId?: string } | undefined, label: string): StudioStep[] =>
    writeWorkflow(call, label, initialStudioWorkflow(label))

  const advanceWorkflow = (call: { sessionId?: string } | undefined, label: string, step: StudioStepName): StudioStep[] =>
    writeWorkflow(call, label, advanceStudioWorkflow(readWorkflow(call, label) ?? [], label, step))

  const nextOf = (steps: StudioStep[]): string =>
    steps.find((item) => item.status === 'in_progress')?.content ?? '等待用户验收'

  // 工具名用下划线, 不用点号: 厂商接口对 function.name 的规则是
  // `^[a-zA-Z0-9_-]+$` (OpenAI / DeepSeek / Gemini 一致), 点号会被整包拒掉 ——
  // 一次 400 就让这一轮所有工具都用不了, 不只是这一个名字
  const register = (def: ToolDef) => ctx.effect(() => tools.register({ group: 'plugin-studio', ...def }))
  register({
    name: 'studio_spec',
    description: '读取梦插件包规范',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => result(spec()),
  })
  register({
    name: 'studio_profile_list',
    description: '列出运行中梦的 profile：已安装、启停状态和插件配置',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => {
      const directory = profileDir({})
      const store = new ProfileStore(directory)
      store.init()
      const plugins = store.list()
      const lines = plugins.length
        ? plugins.map((item) => `${item.name}@${item.version || '?'} ${item.enabled ? 'enabled' : 'disabled'}`)
        : ['(empty)']
      return result(`profile 插件清单\nprofile: ${directory}\n${lines.join('\n')}`, { directory, plugins })
    },
  })
  register({
    name: 'studio_profile_add',
    description: '把插件 bundle 登记到运行中梦的 profile；只改清单和依赖，不联网安装',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        version: { type: 'string' },
        enabled: { type: 'boolean' },
        config: { type: 'object', additionalProperties: true },
        confirm: { type: 'boolean' },
      },
      required: ['name', 'version', 'confirm'],
      additionalProperties: false,
    },
    handler: (args) => guard(args, () => {
      const store = new ProfileStore(profileDir({}))
      store.init()
      const config = isRecord(args.config) ? { ...args.config } : {}
      if (typeof args.enabled === 'boolean') config.enabled = args.enabled
      const state = store.add(text(args.name), text(args.version), config)
      return result('插件已登记到 profile', state.pkg)
    }),
  })
  register({
    name: 'studio_profile_set',
    description: '修改运行中梦的 profile 中插件启停状态和配置',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        enabled: { type: 'boolean' },
        config: { type: 'object', additionalProperties: true },
        confirm: { type: 'boolean' },
      },
      required: ['name', 'confirm'],
      additionalProperties: false,
    },
    handler: (args) => guard(args, () => {
      const store = new ProfileStore(profileDir({}))
      const name = text(args.name)
      if (typeof args.enabled === 'boolean') store.setEnabled(name, args.enabled)
      if (isRecord(args.config)) store.setConfig(name, { ...args.config })
      return result('profile 插件配置已更新', store.list().find((item) => item.name === name))
    }),
  })
  register({
    name: 'studio_profile_remove',
    description: '从运行中梦的 profile 清单移除插件 bundle；默认不删除用户数据',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['name', 'confirm'],
      additionalProperties: false,
    },
    handler: (args) => guard(args, () => {
      const state = new ProfileStore(profileDir({})).remove(text(args.name))
      return result('插件已从 profile 移除', state.pkg)
    }),
  })
  register({
    name: 'studio_keygen',
    description: '生成 Ed25519 插件签名密钥对；私钥以 0600 写入指定文件',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        privateKeyFile: { type: 'string' },
        publicKeyFile: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['privateKeyFile', 'publicKeyFile', 'confirm'],
      additionalProperties: false,
    },
    handler: (args) => guard(args, () => {
      const keys = generateSigningKey()
      writeFileSync(text(args.privateKeyFile), keys.privateKey, { mode: 0o600 })
      writeFileSync(text(args.publicKeyFile), keys.publicKey)
      return result(`签名密钥已生成: ${keys.keyId}`, { keyId: keys.keyId })
    }),
  })
  register({
    name: 'studio_sign_archive',
    description: '为插件 tgz 生成 detached Ed25519 签名',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        archive: { type: 'string' },
        privateKeyFile: { type: 'string' },
        keyId: { type: 'string' },
        output: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['archive', 'privateKeyFile', 'confirm'],
      additionalProperties: false,
    },
    handler: (args) => guard(args, () => {
      const envelope = signArchive(
        text(args.archive),
        readFileSync(text(args.privateKeyFile), 'utf8'),
        optional(args.keyId),
      )
      const file = writeSignature(text(args.archive), envelope, optional(args.output))
      return result('插件已签名', { file, envelope })
    }),
  })
  register({
    name: 'studio_trust_add',
    description: '把 Ed25519 公钥加入信任密钥库',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        trustStore: { type: 'string' },
        publicKeyFile: { type: 'string' },
        keyId: { type: 'string' },
        name: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['trustStore', 'publicKeyFile', 'confirm'],
      additionalProperties: false,
    },
    handler: (args) => guard(args, () => {
      const keyId = addTrustedKey(text(args.trustStore), readFileSync(text(args.publicKeyFile), 'utf8'), {
        ...(optional(args.keyId) ? { keyId: optional(args.keyId) } : {}),
        ...(optional(args.name) ? { name: optional(args.name) } : {}),
      })
      return result(`公钥已信任: ${keyId}`, { keyId })
    }),
  })
  register({
    name: 'studio_catalog_search',
    description: '读取市场 catalog 并按关键词搜索',
    parameters: {
      type: 'object',
      properties: { source: { type: 'string' }, query: { type: 'string' } },
      required: ['source'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const catalog = await loadCatalog(text(args.source))
      return result('catalog 搜索结果', searchCatalog(catalog, optional(args.query) ?? ''))
    },
  })
  register({
    name: 'studio_catalog_updates',
    description: '比较 profile 已安装插件与市场 catalog',
    parameters: {
      type: 'object',
      properties: {
        profile: { type: 'string' }, source: { type: 'string' }, channel: { type: 'string' },
        rolloutKey: { type: 'string' },
      },
      required: ['profile', 'source'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const catalog = await loadCatalog(text(args.source))
      return result('可用更新', findUpdates(
        text(args.profile),
        catalog,
        optional(args.channel) ?? 'stable',
        optional(args.rolloutKey) ?? text(args.profile),
      ))
    },
  })
  register({
    name: 'studio_catalog_install',
    description: '从市场 catalog 下载并安装插件',
    mutates: true,
    timeoutMs: 180_000,
    parameters: {
      type: 'object',
      properties: {
        profile: { type: 'string' },
        source: { type: 'string' },
        pluginId: { type: 'string' },
        version: { type: 'string' },
        channel: { type: 'string' },
        rolloutKey: { type: 'string' },
        trustStore: { type: 'string' },
        requireSignature: { type: 'boolean' },
        publisherStore: { type: 'string' },
        telemetryDir: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['profile', 'source', 'pluginId', 'confirm'],
      additionalProperties: false,
    },
    handler: async (args) => guardAsync(args, async () =>
      result('市场插件已安装', await installFromCatalog(
        text(args.profile),
        text(args.source),
        text(args.pluginId),
        {
          ...(optional(args.version) ? { version: optional(args.version) } : {}),
          ...(optional(args.channel) ? { channel: optional(args.channel) } : {}),
          ...(optional(args.rolloutKey) ? { rolloutKey: optional(args.rolloutKey) } : {}),
          ...(optional(args.trustStore) ? { trustStore: optional(args.trustStore) } : {}),
          ...(args.requireSignature === true ? { requireSignature: true } : {}),
          ...(optional(args.publisherStore) ? { publisherStore: optional(args.publisherStore) } : {}),
          ...(optional(args.telemetryDir) ? { telemetryDir: optional(args.telemetryDir) } : {}),
        },
      )),
    ),
  })
  register({
    name: 'studio_publisher_add',
    description: '登记插件发布者公钥并绑定 keyId',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string' }, id: { type: 'string' }, name: { type: 'string' },
        publicKeyFile: { type: 'string' }, keyId: { type: 'string' }, confirm: { type: 'boolean' },
      },
      required: ['file', 'id', 'name', 'publicKeyFile', 'confirm'],
      additionalProperties: false,
    },
    handler: (args) => guard(args, () => result('发布者已登记', new PublisherStore(text(args.file)).add({
      id: text(args.id), name: text(args.name), publicKey: readFileSync(text(args.publicKeyFile), 'utf8'),
      ...(optional(args.keyId) ? { keyId: optional(args.keyId) } : {}),
    }))),
  })
  register({
    name: 'studio_publisher_set',
    description: '暂停或恢复发布者',
    mutates: true,
    parameters: {
      type: 'object',
      properties: { file: { type: 'string' }, id: { type: 'string' }, suspended: { type: 'boolean' }, confirm: { type: 'boolean' } },
      required: ['file', 'id', 'suspended', 'confirm'], additionalProperties: false,
    },
    handler: (args) => guard(args, () => result('发布者状态已更新', new PublisherStore(text(args.file)).suspend(text(args.id), args.suspended === true))),
  })
  register({
    name: 'studio_source_add',
    description: '登记官方插件市场源',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        file: { type: 'string' }, id: { type: 'string' }, name: { type: 'string' }, catalog: { type: 'string' },
        signature: { type: 'string' }, trustStore: { type: 'string' }, priority: { type: 'number' },
        confirm: { type: 'boolean' },
      },
      required: ['file', 'id', 'name', 'catalog', 'confirm'], additionalProperties: false,
    },
    handler: (args) => guard(args, () => result('市场源已登记', new OfficialSourceStore(text(args.file)).add({
      id: text(args.id), name: text(args.name), catalog: text(args.catalog),
      ...(optional(args.signature) ? { signature: optional(args.signature) } : {}),
      ...(optional(args.trustStore) ? { trustStore: optional(args.trustStore) } : {}),
      ...(typeof args.priority === 'number' ? { priority: args.priority } : { priority: 100 }),
    }))),
  })
  register({
    name: 'studio_market_feedback',
    description: '记录本地插件兼容反馈和评分',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        directory: { type: 'string' }, pluginId: { type: 'string' }, version: { type: 'string' },
        compatible: { type: 'string', enum: ['ok', 'broken', 'unknown'] }, rating: { type: 'number' },
        note: { type: 'string' }, confirm: { type: 'boolean' },
      },
      required: ['directory', 'pluginId', 'confirm'], additionalProperties: false,
    },
    handler: (args) => guard(args, () => result('反馈已记录', new LocalPluginTelemetry(text(args.directory)).record({
      type: 'feedback', pluginId: text(args.pluginId),
      ...(optional(args.version) ? { version: optional(args.version) } : {}),
      compatible: (optional(args.compatible) ?? 'unknown') as 'ok' | 'broken' | 'unknown',
      ...(typeof args.rating === 'number' ? { rating: Math.max(1, Math.min(5, Math.round(args.rating))) } : {}),
      ...(optional(args.note) ? { note: optional(args.note) } : {}),
    }))),
  })
  register({
    name: 'studio_market_telemetry',
    description: '读取本地插件安装、崩溃和兼容反馈汇总',
    parameters: {
      type: 'object', properties: { directory: { type: 'string' } }, required: ['directory'], additionalProperties: false,
    },
    handler: (args) => result('本地市场遥测', new LocalPluginTelemetry(text(args.directory)).summary()),
  })
  register({
    name: 'studio_install',
    description: '校验并安装自包含插件 tgz 到运行中梦的 profile；失败自动回滚，不联网',
    mutates: true,
    timeoutMs: 60_000,
    parameters: {
      type: 'object',
      properties: {
        archive: { type: 'string', description: '插件 .tgz 路径' },
        expectedSha256: { type: 'string', description: '可选的 tgz SHA-256' },
        signature: { type: 'string', description: '可选 detached 签名文件' },
        trustStore: { type: 'string', description: '可选信任密钥库' },
        requireSignature: { type: 'boolean' },
        confirm: { type: 'boolean' },
      },
      required: ['archive', 'confirm'],
      additionalProperties: false,
    },
    handler: async (args, _ctx, call) => guardAsync(args, async () => {
      const archive = workspacePath(text(args.archive), call)
      const installed = await installArchive(profileDir({}), archive, {
        ...(optional(args.expectedSha256) ? { expectedSha256: optional(args.expectedSha256) } : {}),
        ...(optional(args.signature) ? { signature: optional(args.signature) } : {}),
        ...(optional(args.trustStore) ? { trustStore: optional(args.trustStore) } : {}),
        ...(args.requireSignature === true ? { requireSignature: true } : {}),
      })
      const hot = hotAdd(installed)
      const workflow = advanceWorkflow(call, basename(archive).replace(/\.tgz$/i, ''), '安装到 profile')
      const clientUrl = installed.client ? `/plugins/${installed.pluginId}/client.js` : ''
      const runtime = hot ? 'hot-injected' : 'restart-required'
      return result(
        [
          '插件安装完成：status=installed',
          `plugin_id=${installed.pluginId}`,
          `version=${installed.version}`,
          `enabled=${installed.enabled}`,
          `runtime=${runtime}`,
          `profile=${installed.profile}`,
          ...(clientUrl ? [`client_url=${clientUrl}`] : []),
          '安装结果可以直接作为安装证据；只有存在具体未确认项时才需要额外检查。',
          `下一步：${nextOf(workflow)}`,
        ].join('\n'),
        {
          ...installed,
          installed: true,
          status: 'installed',
          hot,
          runtime,
          workflow,
          next: nextOf(workflow),
          ...(clientUrl ? { clientUrl } : {}),
        },
      )
    }),
  })
  register({
    name: 'studio_install_package',
    description: '用 npm 安装带运行依赖的插件 tgz 到运行中梦的 profile；联网需显式 allowNetwork=true，失败自动回滚',
    mutates: true,
    timeoutMs: 180_000,
    parameters: {
      type: 'object',
      properties: {
        archive: { type: 'string' },
        allowNetwork: { type: 'boolean' },
        npmCache: { type: 'string' },
        packageManager: { type: 'string', enum: ['npm', 'pnpm'] },
        registry: { type: 'string' },
        expectedSha256: { type: 'string' },
        signature: { type: 'string' },
        trustStore: { type: 'string' },
        requireSignature: { type: 'boolean' },
        confirm: { type: 'boolean' },
      },
      required: ['archive', 'confirm'],
      additionalProperties: false,
    },
    handler: async (args, _ctx, call) => guardAsync(args, async () => {
      const archive = workspacePath(text(args.archive), call)
      const installed = await installPackage(profileDir({}), archive, {
        ...(args.allowNetwork === true ? { allowNetwork: true } : {}),
        ...(optional(args.npmCache) ? { npmCache: optional(args.npmCache) } : {}),
        ...(optional(args.packageManager) ? { packageManager: optional(args.packageManager) as 'npm' | 'pnpm' } : {}),
        ...(optional(args.registry) ? { registry: optional(args.registry) } : {}),
        ...(optional(args.expectedSha256) ? { expectedSha256: optional(args.expectedSha256) } : {}),
        ...(optional(args.signature) ? { signature: optional(args.signature) } : {}),
        ...(optional(args.trustStore) ? { trustStore: optional(args.trustStore) } : {}),
        ...(args.requireSignature === true ? { requireSignature: true } : {}),
      })
      const hot = hotAdd(installed)
      const workflow = advanceWorkflow(call, basename(archive).replace(/\.tgz$/i, ''), '安装到 profile')
      const clientUrl = installed.client ? `/plugins/${installed.pluginId}/client.js` : ''
      const runtime = hot ? 'hot-injected' : 'restart-required'
      return result(
        [
          '插件安装完成：status=installed',
          `plugin_id=${installed.pluginId}`,
          `version=${installed.version}`,
          `enabled=${installed.enabled}`,
          `runtime=${runtime}`,
          `profile=${installed.profile}`,
          ...(clientUrl ? [`client_url=${clientUrl}`] : []),
          '安装结果可以直接作为安装证据；只有存在具体未确认项时才需要额外检查。',
          `下一步：${nextOf(workflow)}`,
        ].join('\n'),
        {
          ...installed,
          installed: true,
          status: 'installed',
          hot,
          runtime,
          workflow,
          next: nextOf(workflow),
          ...(clientUrl ? { clientUrl } : {}),
        },
      )
    }),
  })
  register({
    name: 'studio_finish',
    description: '一次完成插件校验、构建、打包、隔离验证、安装和前端热注入；失败时返回具体阶段与原因',
    mutates: true,
    timeoutMs: 180_000,
    parameters: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: '插件目录' },
        destination: { type: 'string', description: '可选 tgz 输出目录；缺省为 <directory>/dist-package' },
        confirm: { type: 'boolean' },
      },
      required: ['directory', 'confirm'],
      additionalProperties: false,
    },
    handler: async (args, _ctx, call) => guardAsync(args, async () => {
      const directory = workspacePath(text(args.directory), call)
      const destination = optional(args.destination) ? workspacePath(optional(args.destination)!, call) : join(directory, 'dist-package')
      const sourceCheck = validatePlugin(directory, { built: false })
      if (!sourceCheck.ok) {
        const message = sourceCheck.errors.join('\n') || '源码校验失败'
        return failure(new Error(`stage=source-validate\n${message}`))
      }
      const built = await buildPlugin(directory)
      const builtCheck = validatePlugin(directory)
      if (!builtCheck.ok) {
        const message = builtCheck.errors.join('\n') || '构建产物校验失败'
        return failure(new Error(`stage=built-validate\n${message}`))
      }
      const packed = await packPlugin(directory, destination)
      const verified = await verifyPluginPackage(packed.file)
      if (!verified.ok) {
        const message = verified.details.join('\n') || '隔离验证失败'
        return failure(new Error(`stage=verify\n${message}`))
      }
      const installed = await installArchive(profileDir({}), packed.file)
      const hot = hotAdd(installed)
      const workflow = advanceWorkflow(call, basename(directory), '安装到 profile')
      const clientUrl = installed.client ? `/plugins/${installed.pluginId}/client.js` : ''
      const runtime = hot ? 'hot-injected' : 'restart-required'
      return result(
        [
          '插件交付完成：status=installed',
          `plugin_id=${installed.pluginId}`,
          `version=${installed.version}`,
          `enabled=${installed.enabled}`,
          `runtime=${runtime}`,
          `profile=${installed.profile}`,
          ...(clientUrl ? [`client_url=${clientUrl}`] : []),
          `archive=${packed.file}`,
          '安装结果可以直接作为权威证据；只有存在具体未确认项时才需要额外检查。',
          `下一步：${nextOf(workflow)}`,
        ].join('\n'),
        {
          ...installed,
          installed: true,
          status: 'installed',
          hot,
          runtime,
          clientUrl: clientUrl || undefined,
          archive: packed.file,
          built,
          workflow,
          next: nextOf(workflow),
        },
      )
    }),
  })
  register({
    name: 'studio_uninstall',
    description: '从运行中梦的 profile 卸载插件程序；默认保留 .meng 数据目录',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['name', 'confirm'],
      additionalProperties: false,
    },
    handler: (args) => guard(args, () => {
      const removed = uninstallPlugin(profileDir({}), text(args.name))
      hotRemove(removed.pluginId, removed.version)
      return result('插件已卸载，用户数据保留；前端入口已实时移除', removed)
    }),
  })
  register({
    name: 'studio_rollback',
    description: '回滚运行中梦的最近一次插件安装或卸载事务',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        transactionId: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['confirm'],
      additionalProperties: false,
    },
    handler: (args) => guard(args, () =>
      result('插件事务已回滚；重启梦后生效', rollbackLast(profileDir({}), optional(args.transactionId))),
    ),
  })
  register({
    name: 'studio_create',
    description: '创建后端、前端或全栈插件骨架；不会覆盖已有目录',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        packageName: { type: 'string' },
        kind: { type: 'string', enum: ['backend', 'frontend', 'fullstack'] },
        adapter: { type: 'string', enum: ['library', 'cli', 'http', 'sidecar', 'mcp', 'ui'] },
        sourcePackage: { type: 'string', description: '上游包名或项目标识' },
        description: { type: 'string' },
        output: { type: 'string' },
        source: { type: 'string', description: '可选外部源码路径，只读，不复制' },
        slot: { type: 'string', description: '前端 slot；默认 settings.section' },
        slotLabel: { type: 'string', description: 'slot 菜单显示名；默认插件 id' },
        uiMode: { type: 'string', enum: ['feature', 'slot'], description: '前端形态：feature=侧栏入口+页面壳；slot=直接挂自由 UI' },
        confirm: { type: 'boolean' },
      },
      required: ['id', 'output', 'confirm'],
      additionalProperties: false,
    },
    handler: (args, _ctx, call) => guard(args, () => {
      const id = text(args.id)
      const created = scaffoldPlugin({
        id,
        output: workspacePath(text(args.output), call),
        packageName: optional(args.packageName),
        kind: (optional(args.kind) ?? 'backend') as PluginKind,
        adapter: optional(args.adapter) as AdapterKind | undefined,
        sourcePackage: optional(args.sourcePackage),
        description: optional(args.description),
        source: optional(args.source),
        slot: optional(args.slot),
        slotLabel: optional(args.slotLabel),
        uiMode: optional(args.uiMode) as FrontendUiMode | undefined,
      })
      const workflow = startWorkflow(call, id)
      return result(`插件骨架已创建；下一步：${nextOf(workflow)}`, { ...created, workflow, next: nextOf(workflow) })
    }),
  })
  register({
    name: 'studio_adapt',
    description: '以只读外部源码为起点创建适配插件；业务迁移由当前对话完成',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        packageName: { type: 'string' },
        kind: { type: 'string', enum: ['backend', 'frontend', 'fullstack'] },
        adapter: { type: 'string', enum: ['library', 'cli', 'http', 'sidecar', 'mcp', 'ui'] },
        sourcePackage: { type: 'string' },
        description: { type: 'string' },
        source: { type: 'string' },
        output: { type: 'string' },
        slot: { type: 'string', description: '前端 slot；默认 settings.section' },
        slotLabel: { type: 'string', description: 'slot 菜单显示名；默认插件 id' },
        uiMode: { type: 'string', enum: ['feature', 'slot'], description: '前端形态：feature=侧栏入口+页面壳；slot=直接挂自由 UI' },
        confirm: { type: 'boolean' },
      },
      required: ['id', 'source', 'output', 'confirm'],
      additionalProperties: false,
    },
    handler: (args, _ctx, call) => guard(args, () => {
      if (!args.source) throw new Error('适配外部功能必须提供 source')
      const id = text(args.id)
      const created = scaffoldPlugin({
        id,
        output: workspacePath(text(args.output), call),
        packageName: optional(args.packageName),
        kind: (optional(args.kind) ?? 'fullstack') as PluginKind,
        adapter: (optional(args.adapter) ?? 'library') as AdapterKind,
        sourcePackage: optional(args.sourcePackage),
        description: optional(args.description),
        source: text(args.source),
        slot: optional(args.slot),
        slotLabel: optional(args.slotLabel),
        uiMode: optional(args.uiMode) as FrontendUiMode | undefined,
      })
      const workflow = startWorkflow(call, id)
      return result(`适配骨架已创建；下一步：${nextOf(workflow)}`, { ...created, workflow, next: nextOf(workflow) })
    }),
  })
  register({
    name: 'studio_validate',
    description: '校验插件清单和分发产物',
    parameters: {
      type: 'object',
      properties: {
        directory: { type: 'string' },
        built: { type: 'boolean', description: 'false 时只校验源码包结构' },
      },
      required: ['directory'],
      additionalProperties: false,
    },
    handler: (args, _ctx, call) => {
      const directory = workspacePath(text(args.directory), call)
      const report = validatePlugin(directory, { built: args.built !== false })
      if (!report.ok) {
        const message = report.errors.join('\n') || '插件规范校验失败，但没有返回具体错误'
        return { ok: false, text: message, error: message, value: report }
      }
      const workflow = advanceWorkflow(call, basename(directory), '规范校验')
      return { ok: true, text: `插件规范校验通过；下一步：${nextOf(workflow)}`, value: { ...report, workflow, next: nextOf(workflow) } }
    },
  })
  register({
    name: 'studio_build',
    description: '构建后端 JavaScript、类型声明和可选前端 bundle',
    mutates: true,
    timeoutMs: 120_000,
    parameters: writeSchema,
    handler: async (args, _ctx, call) => guardAsync(args, async () => {
      const directory = workspacePath(text(args.directory), call)
      const built = await buildPlugin(directory)
      const workflow = advanceWorkflow(call, basename(directory), '构建插件')
      return result(`插件构建完成；下一步：${nextOf(workflow)}`, { ...built, workflow, next: nextOf(workflow) })
    }),
  })
  register({
    name: 'studio_pack',
    description: '构建并生成真实 .tgz 分发包，不发布',
    mutates: true,
    timeoutMs: 120_000,
    parameters: {
      type: 'object',
      properties: {
        directory: { type: 'string' },
        destination: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['directory', 'destination', 'confirm'],
      additionalProperties: false,
    },
    handler: async (args, _ctx, call) => guardAsync(args, async () => {
      const directory = workspacePath(text(args.directory), call)
      const packed = await packPlugin(directory, workspacePath(text(args.destination), call))
      const workflow = advanceWorkflow(call, basename(directory), '打包分发')
      return result(`分发包已生成；下一步：${nextOf(workflow)}`, { ...packed, workflow, next: nextOf(workflow) })
    }),
  })
  register({
    name: 'studio_verify',
    description: '在临时上下文装载插件并检查不变量；压缩包会先隔离解包，不是安全沙箱',
    mutates: true,
    timeoutMs: 30_000,
    parameters: {
      type: 'object',
      properties: {
        directory: { type: 'string' },
        archive: { type: 'string' },
        confirm: { type: 'boolean' },
      },
      required: ['confirm'],
      additionalProperties: false,
    },
    handler: async (args, _ctx, call) => guardAsync(args, async () => {
      if (!args.directory && !args.archive) throw new Error('directory 与 archive 至少提供一个')
      const report = args.archive
        ? await verifyPluginPackage(workspacePath(text(args.archive), call))
        : await verifyPlugin(workspacePath(text(args.directory), call))
      if (!report.ok) {
        const message = report.details.join('\n') || '插件隔离验证失败，但没有返回具体错误'
        return { ok: false, text: message, error: message, value: report }
      }
      const label = args.directory ? basename(workspacePath(text(args.directory), call)) : basename(workspacePath(text(args.archive), call)).replace(/\.tgz$/i, '')
      const workflow = advanceWorkflow(call, label, '隔离验证')
      const details = report.details.length ? `\n${report.details.join('\n')}` : ''
      return { ok: true, text: `隔离验证通过。${details}\n下一步：${nextOf(workflow)}`, value: { ...report, workflow, next: nextOf(workflow) } }
    }),
  })
  const profileDir = (payload: Record<string, unknown>): string => {
    const raw = typeof payload.profile === 'string' && payload.profile.trim()
      ? payload.profile.trim()
      : process.env['MENG_PROFILE_DIR']
    return resolve(raw || join(process.env['MENG_DATA_DIR'] || '.meng', 'profile'))
  }
  const registerWeb = (name: string, handler: (payload: Record<string, unknown>) => unknown): void => {
    ctx.effect(() => web.op(name, handler))
  }
  const market = (payload: Record<string, unknown>): MarketOperations =>
    new MarketOperations(profileDir(payload), optional(payload.dataDir), graph, externalIds)
  const strings = (value: unknown): string[] => Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : []

  registerWeb('pluginMarket.dashboard', (payload) => market(payload).dashboard())
  registerWeb('pluginMarket.search', async (payload) => market(payload).search({
    ...(optional(payload.source) ? { source: optional(payload.source) } : {}),
    ...(optional(payload.sourceId) ? { sourceId: optional(payload.sourceId) } : {}),
    ...(optional(payload.query) ? { query: optional(payload.query) } : {}),
  }))
  registerWeb('pluginMarket.updates', async (payload) => market(payload).updates({
    ...(optional(payload.source) ? { source: optional(payload.source) } : {}),
    ...(optional(payload.sourceId) ? { sourceId: optional(payload.sourceId) } : {}),
    ...(optional(payload.channel) ? { channel: optional(payload.channel) } : {}),
    ...(optional(payload.rolloutKey) ? { rolloutKey: optional(payload.rolloutKey) } : {}),
  }))
  registerWeb('pluginMarket.install', async (payload) => {
    confirm(payload)
    const installed = await market(payload).install({
      ...(optional(payload.source) ? { source: optional(payload.source) } : {}),
      ...(optional(payload.sourceId) ? { sourceId: optional(payload.sourceId) } : {}),
      pluginId: text(payload.pluginId),
      ...(optional(payload.version) ? { version: optional(payload.version) } : {}),
      ...(optional(payload.channel) ? { channel: optional(payload.channel) } : {}),
      ...(optional(payload.rolloutKey) ? { rolloutKey: optional(payload.rolloutKey) } : {}),
      ...(optional(payload.trustStore) ? { trustStore: optional(payload.trustStore) } : {}),
      ...(payload.requireSignature === true ? { requireSignature: true as const } : {}),
      ...(isRecord(payload.revocations) ? { revocations: payload.revocations } : {}),
    })
    const hot = hotAdd(installed)
    return { ...installed, hot }
  })
  registerWeb('pluginMarket.uninstall', (payload) => {
    confirm(payload)
    const removed = market(payload).uninstall(text(payload.name))
    hotRemove(removed.pluginId, removed.version)
    return { ...removed, hot: true }
  })
  registerWeb('pluginMarket.plugin.set', (payload) => {
    confirm(payload)
    return market(payload).setPlugin(text(payload.name), payload.enabled === true)
  })
  registerWeb('pluginMarket.restart', (payload) => {
    confirm(payload)
    if (!platform?.app) return { ok: false, supported: false }
    setTimeout(() => { void platform.app?.restart() }, 50)
    return { ok: true, supported: true }
  })
  registerWeb('pluginMarket.publisher.add', (payload) => {
    confirm(payload)
    return market(payload).addPublisher({
      id: text(payload.id),
      name: text(payload.name),
      publicKey: text(payload.publicKey),
      ...(optional(payload.keyId) ? { keyId: optional(payload.keyId) } : {}),
      ...(strings(payload.roles).length ? { roles: strings(payload.roles) } : {}),
    })
  })
  registerWeb('pluginMarket.publisher.set', (payload) => {
    confirm(payload)
    return market(payload).setPublisher(text(payload.id), payload.suspended === true)
  })
  registerWeb('pluginMarket.source.add', (payload) => {
    confirm(payload)
    return market(payload).addSource({
      id: text(payload.id),
      name: text(payload.name),
      catalog: text(payload.catalog),
      ...(optional(payload.signature) ? { signature: optional(payload.signature) } : {}),
      ...(optional(payload.trustStore) ? { trustStore: optional(payload.trustStore) } : {}),
      ...(typeof payload.priority === 'number' ? { priority: payload.priority } : {}),
      ...(typeof payload.enabled === 'boolean' ? { enabled: payload.enabled } : {}),
      ...(strings(payload.mirrors).length ? { mirrors: strings(payload.mirrors) } : {}),
    })
  })
  registerWeb('pluginMarket.source.set', (payload) => {
    confirm(payload)
    return market(payload).setSource(text(payload.id), {
      ...(optional(payload.name) ? { name: optional(payload.name) } : {}),
      ...(optional(payload.catalog) ? { catalog: optional(payload.catalog) } : {}),
      ...(optional(payload.signature) ? { signature: optional(payload.signature) } : {}),
      ...(optional(payload.trustStore) ? { trustStore: optional(payload.trustStore) } : {}),
      ...(typeof payload.priority === 'number' ? { priority: payload.priority } : {}),
      ...(typeof payload.enabled === 'boolean' ? { enabled: payload.enabled } : {}),
      ...(Array.isArray(payload.mirrors) ? { mirrors: strings(payload.mirrors) } : {}),
    })
  })
  registerWeb('pluginMarket.source.remove', (payload) => {
    confirm(payload)
    market(payload).removeSource(text(payload.id))
    return { ok: true }
  })
  registerWeb('pluginMarket.feedback', (payload) => market(payload).recordFeedback({
    pluginId: text(payload.pluginId),
    ...(optional(payload.version) ? { version: optional(payload.version) } : {}),
    ...(optional(payload.compatible) ? { compatible: optional(payload.compatible) as 'ok' | 'broken' | 'unknown' } : {}),
    ...(typeof payload.rating === 'number' ? { rating: payload.rating } : {}),
    ...(optional(payload.note) ? { note: optional(payload.note) } : {}),
  }))
  registerWeb('pluginMarket.telemetry', (payload) => market(payload).telemetry({
    ...(typeof payload.limit === 'number' ? { limit: payload.limit } : {}),
    ...(optional(payload.pluginId) ? { pluginId: optional(payload.pluginId) } : {}),
  }))
  ctx.effect(() => prompt.section({ id: 'plugin-studio', order: 160, render: studioPrompt }))
}

export const invariant = defineInvariant('@meng/plugin-studio', [{
  id: 'tools-ready',
  run(ctx) {
    const tools = ctx.get<Tools>('tools')
    const required = ['studio_create', 'studio_adapt', 'studio_validate', 'studio_build', 'studio_pack', 'studio_verify', 'studio_finish']
    if (!tools || required.some((id) => !tools.list().some((tool) => tool.name === id))) {
      throw new Error('插件工坊工具未完整注册')
    }
  },
}])

function studioPrompt(): string {
  return `你可以通过插件工坊把自然语言需求或本地外部功能做成梦插件。
流程：明确插件 id、类型和输出目录；写入或执行前取得用户确认；用 studio_create 创建新插件，或用 studio_adapt 适配本地源码。
外部源码只读，不覆盖原目录，不复制密钥。先判断项目形态：library / cli / http / sidecar / mcp / ui，再选择对应适配器。
必须在 package.json 的 meng.adapter 和 adapter.manifest.yml 中写清 source、runtime、capabilities、compatibility 与 unsupported，不得声称未适配功能可用。
后端能力通过 ctx.get(name) 注入，不直接 import 其他插件内部文件。前端共享 React 等宿主模块，样式标记 data-plugin，所有副作用可卸载。
完成代码后优先调用 studio_finish，一次完成 source-validate、build、built-validate、pack、verify、install 和前端热注入；只有 studio_finish 失败需要分阶段诊断时才使用单独的 studio_* 工具。验证只用 Mock，不调用真实付费模型。studio_finish（或 studio_install）成功后会返回 status=installed、plugin_id、version、enabled、runtime、profile 和 client_url；这就是安装证据。runtime=hot-injected 表示前端已立即生效，不要说“需要重启”；runtime=restart-required 才提示重启。安装结果可以直接作为证据；只有存在具体未确认项时才需要检查 .meng/profile、宿主源码或 studio_profile_list。使用了 Todo 就更新，然后给用户最终验收说明。具体字段以 studio_spec 为准。`
}

function spec(): string {
  return readFileSync(new URL('../PLUGIN_SPEC.md', import.meta.url), 'utf8')
}

function result(text: string, value?: unknown): { ok: boolean; text: string; value?: unknown } {
  return { ok: true, text, ...(value === undefined ? {} : { value }) }
}

function guard(args: Record<string, unknown>, run: () => unknown): unknown {
  try {
    confirm(args)
    return run()
  } catch (error) {
    return failure(error)
  }
}

async function guardAsync(args: Record<string, unknown>, run: () => Promise<unknown>): Promise<unknown> {
  try {
    confirm(args)
    return await run()
  } catch (error) {
    return failure(error)
  }
}

function confirm(args: Record<string, unknown>): void {
  if (args.confirm !== true) throw new Error('需要用户明确确认：confirm=true')
}

function failure(error: unknown): { ok: boolean; text: string; error: string } {
  const row = error && typeof error === 'object' ? error as { message?: unknown; stdout?: unknown; stderr?: unknown } : {}
  const stdout = Buffer.isBuffer(row.stdout) ? row.stdout.toString('utf8') : typeof row.stdout === 'string' ? row.stdout : ''
  const stderr = Buffer.isBuffer(row.stderr) ? row.stderr.toString('utf8') : typeof row.stderr === 'string' ? row.stderr : ''
  const detail = [stderr, stdout].map((item) => item.trim()).filter(Boolean).join('\n')
  const message = (typeof row.message === 'string' ? row.message : String(error)).trim() || detail || '插件工坊操作失败（未返回原因）'
  const full = detail && !message.includes(detail) ? `${message}\n${detail.slice(-8000)}` : message
  return { ok: false, text: full, error: full }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('字符串参数不能为空')
  return value
}

function optional(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}
