import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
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
import { ReplacesApprovalRequiredError, type ReplaceConflict } from './replaces.ts'
import { addTrustedKey, generateSigningKey, signArchive, writeSignature } from './signing.ts'
import { scaffoldPlugin } from './scaffold.ts'
import type { AdapterKind } from './manifest.ts'
import type { FrontendUiMode, PluginKind, ScaffoldResult } from './types.ts'
import { validatePlugin } from './validate.ts'
import type { PluginRow } from '@meng/modules'
import { hasAvailableTool } from '@meng/prompt'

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
  scope?: {
    target: string
    access: string[]
    effect: string
    resultKind: string
    useFor: string[]
    notFor?: string[]
  }
  timeoutMs?: number
  handler(args: Record<string, unknown>, ctx?: unknown, call?: { sessionId?: string }): Promise<unknown> | unknown
}

interface Tools {
  register(def: ToolDef): () => void
  list(): Array<{ name: string }>
}

interface Prompt {
  section(section: {
    id: string
    order: number
    render(ctx: unknown, input?: { availableTools?: readonly string[] }): string
  }): () => void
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

/**
 * 替换批准参数。**只在用户明确确认之后**才传: 没传而插件声明了 meng.replaces 时,
 * 安装不会发生, 工具返回 status=needs-approval 让上层去问用户。
 */
const approveReplacesSchema = {
  type: 'array',
  items: { type: 'string' },
  description: 'Replacement keys (kind:target) the user explicitly approved after seeing the conflict list. Leave empty to require confirmation.',
}

const writeSchema = {
  type: 'object',
  properties: {
    directory: { type: 'string', description: 'Plugin directory.' },
    confirm: { type: 'boolean', description: 'The user explicitly approved writing files or executing generated code.' },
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
  const externalIds = new Set((profileRuntime?.plugins ?? []).flatMap((item) => typeof item.pluginId === 'string' ? [item.pluginId] : []))
  if (!tools || !prompt || !web) throw new Error('Plugin Studio requires tools, prompt, and web capabilities.')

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
  const runtimeStateOf = (
    installed: import('./install.ts').InstallResult,
    hot: boolean,
  ): {
    runtime: 'hot-injected' | 'restart-required'
    frontendRuntime: 'hot-injected' | 'restart-required' | 'not-present'
    backendRuntime: 'restart-required' | 'not-present'
  } => {
    const frontendRuntime = installed.client
      ? hot ? 'hot-injected' as const : 'restart-required' as const
      : 'not-present' as const
    const backendRuntime = installed.backend ? 'restart-required' as const : 'not-present' as const
    const runtime = backendRuntime === 'restart-required' || frontendRuntime !== 'hot-injected'
      ? 'restart-required' as const
      : 'hot-injected' as const
    return { runtime, frontendRuntime, backendRuntime }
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
      throw new Error(`Plugin Studio path must be inside the current workspace: ${raw}`)
    }
    return target
  }
  // 工具名用下划线, 不用点号: 厂商接口对 function.name 的规则是
  // `^[a-zA-Z0-9_-]+$` (OpenAI / DeepSeek / Gemini 一致), 点号会被整包拒掉 ——
  // 一次 400 就让这一轮所有工具都用不了, 不只是这一个名字
  const register = (def: ToolDef) => ctx.effect(() => tools.register({
    group: 'plugin-studio',
    scope: {
      target: 'plugin',
      access: ['read', 'write', 'execute'],
      effect: 'profile',
      resultKind: 'plugin',
      useFor: ['Create, inspect, build, install, or operate Dream plugins.'],
      notFor: ['Do not edit host source when the requested feature can be delivered as a plugin.'],
    },
    ...def,
  }))
  register({
    name: 'studio_spec',
    description: 'Read the Dream plugin package specification.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => result(spec()),
  })
  register({
    name: 'studio_profile_list',
    group: 'plugin-profile',
    description: 'List the running Dream profile: installed plugins, enabled state, and plugin config.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    handler: () => {
      const directory = profileDir({})
      const store = new ProfileStore(directory)
      store.init()
      const plugins = store.list()
      const lines = plugins.length
        ? plugins.map((item) => `${item.name}@${item.version || '?'} ${item.enabled ? 'enabled' : 'disabled'}`)
        : ['(empty)']
      return result(`Profile plugins\nprofile: ${directory}\n${lines.join('\n')}`, { directory, plugins })
    },
  })
  register({
    name: 'studio_profile_add',
    group: 'plugin-profile',
    description: 'Register a plugin bundle in the running Dream profile. Changes the manifest and dependencies without installing packages from the network.',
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
      return result('Plugin registered in the profile.', state.pkg)
    }),
  })
  register({
    name: 'studio_profile_set',
    group: 'plugin-profile',
    description: 'Update the enabled state or config of a plugin in the running Dream profile.',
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
      return result('Profile plugin configuration updated.', store.list().find((item) => item.name === name))
    }),
  })
  register({
    name: 'studio_profile_remove',
    group: 'plugin-profile',
    description: 'Remove a plugin bundle from the running Dream profile. User data is preserved by default.',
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
      return result('Plugin removed from the profile.', state.pkg)
    }),
  })
  register({
    name: 'studio_keygen',
    group: 'plugin-signing',
    description: 'Generate an Ed25519 signing key pair. The private key is written with mode 0600.',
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
      return result(`Signing key generated: ${keys.keyId}`, { keyId: keys.keyId })
    }),
  })
  register({
    name: 'studio_sign_archive',
    group: 'plugin-signing',
    description: 'Create a detached Ed25519 signature for a plugin tgz.',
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
      return result('Plugin signed.', { file, envelope })
    }),
  })
  register({
    name: 'studio_trust_add',
    group: 'plugin-signing',
    description: 'Add an Ed25519 public key to a trust store.',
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
      return result(`Public key trusted: ${keyId}`, { keyId })
    }),
  })
  register({
    name: 'studio_catalog_search',
    group: 'plugin-market',
    description: 'Read the plugin market catalog and search it by keyword.',
    parameters: {
      type: 'object',
      properties: { source: { type: 'string' }, query: { type: 'string' } },
      required: ['source'],
      additionalProperties: false,
    },
    handler: async (args) => {
      const catalog = await loadCatalog(text(args.source))
      return result('Catalog search results', searchCatalog(catalog, optional(args.query) ?? ''))
    },
  })
  register({
    name: 'studio_catalog_updates',
    group: 'plugin-market',
    description: 'Compare installed profile plugins with the market catalog.',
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
      return result('Available updates', findUpdates(
        text(args.profile),
        catalog,
        optional(args.channel) ?? 'stable',
        optional(args.rolloutKey) ?? text(args.profile),
      ))
    },
  })
  register({
    name: 'studio_catalog_install',
    group: 'plugin-market',
    description: 'Download and install a plugin from the market catalog.',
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
        approveReplaces: approveReplacesSchema,
        confirm: { type: 'boolean' },
      },
      required: ['profile', 'source', 'pluginId', 'confirm'],
      additionalProperties: false,
    },
    handler: async (args) => guardAsync(args, async () =>
      result('Marketplace plugin installed.', await installFromCatalog(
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
          ...(strings(args.approveReplaces).length ? { approveReplaces: strings(args.approveReplaces) } : {}),
          ...(graph ? { graph } : {}),
        },
      )),
    ),
  })
  register({
    name: 'studio_publisher_add',
    group: 'plugin-market',
    description: 'Register a plugin publisher key and bind it to a keyId.',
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
    group: 'plugin-market',
    description: 'Suspend or resume a publisher.',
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
    group: 'plugin-market',
    description: 'Register an official plugin market source.',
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
    group: 'plugin-market',
    description: 'Record local plugin compatibility feedback and rating.',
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
    group: 'plugin-market',
    description: 'Read local plugin installation, crash, and compatibility feedback summaries.',
    parameters: {
      type: 'object', properties: { directory: { type: 'string' } }, required: ['directory'], additionalProperties: false,
    },
    handler: (args) => result('本地市场遥测', new LocalPluginTelemetry(text(args.directory)).summary()),
  })
  register({
    name: 'studio_install',
    group: 'plugin-install',
    description: 'Validate and install a self-contained plugin tgz into the running Dream profile. Rolls back on failure and does not access the network.',
    mutates: true,
    timeoutMs: 60_000,
    parameters: {
      type: 'object',
      properties: {
        archive: { type: 'string', description: 'Path to the plugin .tgz archive.' },
        expectedSha256: { type: 'string', description: 'Optional SHA-256 digest for the tgz.' },
        signature: { type: 'string', description: 'Optional detached signature file.' },
        trustStore: { type: 'string', description: 'Optional trust store file.' },
        requireSignature: { type: 'boolean' },
        approveReplaces: approveReplacesSchema,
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
        ...(strings(args.approveReplaces).length ? { approveReplaces: strings(args.approveReplaces) } : {}),
        ...(graph ? { graph } : {}),
      })
      const hot = hotAdd(installed)
      const clientUrl = installed.client ? `/plugins/${installed.pluginId}/client.js` : ''
      const lifecycle = runtimeStateOf(installed, hot)
      return result(
        [
          'Plugin installation complete: status=installed',
          `plugin_id=${installed.pluginId}`,
          `version=${installed.version}`,
          `enabled=${installed.enabled}`,
          `runtime=${lifecycle.runtime}`,
          `frontend=${lifecycle.frontendRuntime}`,
          `backend=${lifecycle.backendRuntime}`,
          `profile=${installed.profile}`,
          ...(clientUrl ? [`client_url=${clientUrl}`] : []),
          'The installation result is direct evidence. Inspect further only when a concrete item remains unconfirmed.',
        ].join('\n'),
        {
          ...installed,
          installed: true,
          status: 'installed',
          hot,
          ...lifecycle,
          ...(clientUrl ? { clientUrl } : {}),
        },
      )
    }),
  })
  register({
    name: 'studio_install_package',
    group: 'plugin-install',
    description: 'Install a plugin tgz with runtime dependencies into the running Dream profile using npm. Network access requires allowNetwork=true; rolls back on failure.',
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
        approveReplaces: approveReplacesSchema,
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
        ...(strings(args.approveReplaces).length ? { approveReplaces: strings(args.approveReplaces) } : {}),
        ...(graph ? { graph } : {}),
      })
      const hot = hotAdd(installed)
      const clientUrl = installed.client ? `/plugins/${installed.pluginId}/client.js` : ''
      const lifecycle = runtimeStateOf(installed, hot)
      return result(
        [
          'Plugin installation complete: status=installed',
          `plugin_id=${installed.pluginId}`,
          `version=${installed.version}`,
          `enabled=${installed.enabled}`,
          `runtime=${lifecycle.runtime}`,
          `frontend=${lifecycle.frontendRuntime}`,
          `backend=${lifecycle.backendRuntime}`,
          `profile=${installed.profile}`,
          ...(clientUrl ? [`client_url=${clientUrl}`] : []),
          'The installation result is direct evidence. Inspect further only when a concrete item remains unconfirmed.',
        ].join('\n'),
        {
          ...installed,
          installed: true,
          status: 'installed',
          hot,
          ...lifecycle,
          ...(clientUrl ? { clientUrl } : {}),
        },
      )
    }),
  })
  register({
    name: 'studio_finish',
    description: 'Validate, build, pack, isolate-verify, install, and hot-inject frontend assets in one operation. Returns the failing stage and reason.',
    mutates: true,
    timeoutMs: 180_000,
    parameters: {
      type: 'object',
      properties: {
        directory: { type: 'string', description: 'Plugin directory.' },
        destination: { type: 'string', description: 'Optional tgz output directory. Defaults to <directory>/dist-package.' },
        approveReplaces: approveReplacesSchema,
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
      const installed = await installArchive(profileDir({}), packed.file, {
        ...(strings(args.approveReplaces).length ? { approveReplaces: strings(args.approveReplaces) } : {}),
        ...(graph ? { graph } : {}),
      })
      const hot = hotAdd(installed)
      const clientUrl = installed.client ? `/plugins/${installed.pluginId}/client.js` : ''
      const lifecycle = runtimeStateOf(installed, hot)
      return result(
        [
          '插件交付完成：status=installed',
          `plugin_id=${installed.pluginId}`,
          `version=${installed.version}`,
          `enabled=${installed.enabled}`,
          `runtime=${lifecycle.runtime}`,
          `frontend=${lifecycle.frontendRuntime}`,
          `backend=${lifecycle.backendRuntime}`,
          `profile=${installed.profile}`,
          ...(clientUrl ? [`client_url=${clientUrl}`] : []),
          `archive=${packed.file}`,
          'The installation result is authoritative evidence. Inspect further only when a concrete item remains unconfirmed.',
        ].join('\n'),
        {
          ...installed,
          installed: true,
          status: 'installed',
          hot,
          ...lifecycle,
          clientUrl: clientUrl || undefined,
          archive: packed.file,
          built,
        },
      )
    }),
  })
  register({
    name: 'studio_uninstall',
    group: 'plugin-install',
    description: 'Uninstall the plugin program from the running Dream profile. The .meng data directory is preserved by default.',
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
      const lifecycle = {
        runtime: 'restart-required' as const,
        frontendRuntime: 'removed' as const,
        backendRuntime: removed.backend ? 'restart-required' as const : 'not-present' as const,
      }
      return result(
        'Plugin uninstalled. User data was preserved and the frontend entry was removed immediately. Any backend component remains loaded until Dream restarts.',
        { ...removed, ...lifecycle },
      )
    }),
  })
  register({
    name: 'studio_rollback',
    group: 'plugin-install',
    description: 'Roll back the most recent plugin install or uninstall transaction in the running Dream profile.',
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
      result('Plugin transaction rolled back. Restart Dream for it to take effect.', rollbackLast(profileDir({}), optional(args.transactionId))),
    ),
  })
  register({
    name: 'studio_create',
    description: 'Create a backend, frontend, or full-stack plugin scaffold. Existing directories are preserved.',
    mutates: true,
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        packageName: { type: 'string' },
        kind: { type: 'string', enum: ['backend', 'frontend', 'fullstack'] },
        adapter: { type: 'string', enum: ['library', 'cli', 'http', 'sidecar', 'mcp', 'ui'] },
        sourcePackage: { type: 'string', description: 'Upstream package name or project identifier.' },
        description: { type: 'string' },
        output: { type: 'string' },
        source: { type: 'string', description: 'Optional external source path. Read-only; source files are not copied.' },
        slot: { type: 'string', description: 'Frontend slot. Defaults to settings.section.' },
        slotLabel: { type: 'string', description: 'Display label for the slot entry. Defaults to the plugin id.' },
        uiMode: { type: 'string', enum: ['feature', 'slot'], description: 'Frontend mode: feature adds a sidebar entry and page shell; slot mounts free-form UI directly.' },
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
      return result(`Plugin scaffold created. Start from the generated working set below; its source files are complete and already on disk.\n\n${scaffoldBriefing(created)}`, created)
    }),
  })
  register({
    name: 'studio_adapt',
    description: 'Create an adapter plugin from read-only external source. Business migration is performed in the current conversation.',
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
        slot: { type: 'string', description: 'Frontend slot. Defaults to settings.section.' },
        slotLabel: { type: 'string', description: 'Display label for the slot entry. Defaults to the plugin id.' },
        uiMode: { type: 'string', enum: ['feature', 'slot'], description: 'Frontend mode: feature adds a sidebar entry and page shell; slot mounts free-form UI directly.' },
        confirm: { type: 'boolean' },
      },
      required: ['id', 'source', 'output', 'confirm'],
      additionalProperties: false,
    },
    handler: (args, _ctx, call) => guard(args, () => {
      if (!args.source) throw new Error('source is required when adapting an external capability.')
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
      return result(`Adapter scaffold created. Start from the generated working set below; its source files are complete and already on disk.\n\n${scaffoldBriefing(created)}`, created)
    }),
  })
  register({
    name: 'studio_validate',
    group: 'plugin-build',
    description: 'Validate the plugin manifest and distribution artifacts.',
    parameters: {
      type: 'object',
      properties: {
        directory: { type: 'string' },
        built: { type: 'boolean', description: 'When false, validate only the source package structure.' },
      },
      required: ['directory'],
      additionalProperties: false,
    },
    handler: (args, _ctx, call) => {
      const directory = workspacePath(text(args.directory), call)
      const report = validatePlugin(directory, { built: args.built !== false })
      if (!report.ok) {
        const message = report.errors.join('\n') || 'Plugin validation failed without a specific error.'
        return { ok: false, text: message, error: message, value: report }
      }
      return { ok: true, text: 'Plugin validation passed.', value: report }
    },
  })
  register({
    name: 'studio_build',
    group: 'plugin-build',
    description: 'Build backend JavaScript, type declarations, and the optional frontend bundle.',
    mutates: true,
    timeoutMs: 120_000,
    parameters: writeSchema,
    handler: async (args, _ctx, call) => guardAsync(args, async () => {
      const directory = workspacePath(text(args.directory), call)
      const built = await buildPlugin(directory)
      return result('Plugin build complete.', built)
    }),
  })
  register({
    name: 'studio_pack',
    group: 'plugin-build',
    description: 'Build and generate a real .tgz distribution package without publishing it.',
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
      return result('Distribution package generated.', packed)
    }),
  })
  register({
    name: 'studio_verify',
    group: 'plugin-build',
    description: 'Load the plugin in a temporary context and check invariants. Archives are unpacked in isolation; this is not a security sandbox.',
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
      if (!args.directory && !args.archive) throw new Error('Provide at least one of directory or archive.')
      const report = args.archive
        ? await verifyPluginPackage(workspacePath(text(args.archive), call))
        : await verifyPlugin(workspacePath(text(args.directory), call))
      if (!report.ok) {
        const message = report.details.join('\n') || 'Plugin isolation verification failed without a specific error.'
        return { ok: false, text: message, error: message, value: report }
      }
      const label = args.directory ? basename(workspacePath(text(args.directory), call)) : basename(workspacePath(text(args.archive), call)).replace(/\.tgz$/i, '')
      const details = report.details.length ? `\n${report.details.join('\n')}` : ''
      return { ok: true, text: `Isolation verification passed.${details}`, value: report }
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
    let installed: Awaited<ReturnType<MarketOperations['install']>>
    try {
      installed = await market(payload).install({
        ...(optional(payload.source) ? { source: optional(payload.source) } : {}),
        ...(optional(payload.sourceId) ? { sourceId: optional(payload.sourceId) } : {}),
        pluginId: text(payload.pluginId),
        ...(optional(payload.version) ? { version: optional(payload.version) } : {}),
        ...(optional(payload.channel) ? { channel: optional(payload.channel) } : {}),
        ...(optional(payload.rolloutKey) ? { rolloutKey: optional(payload.rolloutKey) } : {}),
        ...(optional(payload.trustStore) ? { trustStore: optional(payload.trustStore) } : {}),
        ...(payload.requireSignature === true ? { requireSignature: true as const } : {}),
        ...(isRecord(payload.revocations) ? { revocations: payload.revocations } : {}),
        ...(strings(payload.approveReplaces).length ? { approveReplaces: strings(payload.approveReplaces) } : {}),
      })
    } catch (error) {
      // 没批准 = 不装。返回 needs-approval, 前端弹窗问用户; 取消就是真的什么都没装。
      const pending = approvalRequired(error)
      if (pending) return pending.value
      throw error
    }
    const hot = hotAdd(installed)
    return { ...installed, hot, ...runtimeStateOf(installed, hot) }
  })
  registerWeb('pluginMarket.uninstall', (payload) => {
    confirm(payload)
    const removed = market(payload).uninstall(text(payload.name))
    hotRemove(removed.pluginId, removed.version)
    return {
      ...removed,
      hot: true,
      runtime: 'restart-required',
      frontendRuntime: 'removed',
      backendRuntime: removed.backend ? 'restart-required' : 'not-present',
    }
  })
  registerWeb('pluginMarket.plugin.set', (payload) => {
    confirm(payload)
    try {
      return market(payload).setPlugin(
        text(payload.name),
        payload.enabled === true,
        strings(payload.approveReplaces),
      )
    } catch (error) {
      const pending = approvalRequired(error)
      if (pending) return pending.value
      throw error
    }
  })
  registerWeb('pluginMarket.plugin.revokeReplaces', (payload) => {
    confirm(payload)
    return market(payload).revokeReplaces(text(payload.name))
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
  ctx.effect(() => prompt.section({
    id: 'plugin-studio',
    order: 160,
    render: (_ctx, input) => hasAvailableTool(input, [
      'studio_create',
      'studio_adapt',
      'studio_validate',
      'studio_build',
      'studio_pack',
      'studio_verify',
      'studio_finish',
    ]) ? studioPrompt() : '',
  }))
}

export const invariant = defineInvariant('@meng/plugin-studio', [{
  id: 'tools-ready',
  run(ctx) {
    const tools = ctx.get<Tools>('tools')
    const required = ['studio_create', 'studio_adapt', 'studio_validate', 'studio_build', 'studio_pack', 'studio_verify', 'studio_finish']
    if (!tools || required.some((id) => !tools.list().some((tool) => tool.name === id))) {
      throw new Error('Plugin Studio tools are not fully registered.')
    }
  },
}])

function studioPrompt(): string {
  return `Use Plugin Studio to turn a natural-language requirement or a local external capability into a Dream plugin.
Choose the plugin id, type, and output directory from the requested capability. Ask the user only about what they alone can decide; when a sensible default already exists, take it and state the assumption in the final report. Use studio_create for a new plugin or studio_adapt for local source. Call one of those before inspecting example plugins or host source; its result includes the generated source and API reference, which are the working contract. Start editing that working set directly. Read an existing plugin or host file only when a named behavior is still unresolved, and state that missing fact before reading. Load plugin-build, plugin-install, plugin-profile, plugin-market, or plugin-signing with tool_catalog only when that stage is actually needed.
For a fullstack sidebar feature, pass kind=fullstack, slot=sidebar.panellist, and uiMode=feature. The generated fullstack-feature template already wires the sidebar route, browser invoke(), backend web op, and AI tool; implement business logic in the generated files instead of inspecting host source.
Write each generated file once, then change it with edit; rewriting a whole file re-emits all of its content. studio_create and studio_adapt return the plugin API quick reference, so use that instead of reading host source under packages/.
Treat external source as read-only and preserve secrets. Identify the project shape first: library, cli, http, sidecar, mcp, or ui; then choose the matching adapter.
Describe source, runtime, capabilities, compatibility, and unsupported behavior in package.json meng.adapter and adapter.manifest.yml.
Expose backend capabilities through ctx.get(name). Share host modules such as React on the frontend, mark styles with data-plugin, and keep side effects disposable.
After implementation, use studio_finish to run source validation, build, built-package validation, pack, verify, install, and frontend hot injection in one operation. Use individual studio_* tools only when studio_finish fails and staged diagnosis is needed. Verification uses mocks and does not call paid models. A successful studio_finish or studio_install returns status=installed, plugin_id, version, enabled, runtime, profile, and client_url; this is installation evidence. frontend=hot-injected means the frontend entry is active immediately. backend=restart-required means the backend entry, and therefore the overall runtime, becomes active only after Dream restarts. Inspect .meng/profile, host source, or studio_profile_list only when a concrete item remains unconfirmed. If a Todo list is already in use, update it; otherwise do not create one merely for delivery. Use studio_spec as the field-level source of truth.`
}

function spec(): string {
  return readFileSync(new URL('../PLUGIN_SPEC.md', import.meta.url), 'utf8')
}

/**
 * Show the generated source once, inside studio_create/studio_adapt.
 *
 * The old flow made the model call glob + read on the scaffold it had just
 * created. Each of those calls is another full model request. The template is
 * small and authoritative, so return it as the working set immediately.
 */
function scaffoldBriefing(created: ScaffoldResult): string {
  const sourceDir = join(created.output, 'src')
  const files = readdirSync(sourceDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith('.d.ts'))
    .map((entry) => entry.name)
    .sort()
  const source = files.map((file) => {
    const path = join(sourceDir, file)
    return `### ${join('src', file)}
\`\`\`
${readFileSync(path, 'utf8')}\`\`\``
  })
  return [
    '## Generated working set',
    'These source files are already complete and on disk. Edit them directly; do not spend a model step rereading them.',
    '',
    ...source,
    '',
    '## Fixed scaffold files',
    'README.md, package.json, tsconfig.json, vite.config.ts, meng.patch.yml, adapter.manifest.yml, and assets.d.ts are already valid. Change them only when the requested plugin changes packaging or manifest behavior.',
    '',
    '## Plugin API quick reference',
    apiRef(),
  ].join('\n')
}

/** 插件 API 速查: 建完骨架就交给模型, 免得它去翻 packages/ 宿主源码。 */
function apiRef(): string {
  return readFileSync(new URL('../PLUGIN_API.md', import.meta.url), 'utf8')
}

function result(text: string, value?: unknown): { ok: boolean; text: string; value?: unknown } {
  return { ok: true, text, ...(value === undefined ? {} : { value }) }
}

function guard(args: Record<string, unknown>, run: () => unknown): unknown {
  try {
    confirm(args)
    return run()
  } catch (error) {
    return approvalRequired(error) ?? failure(error)
  }
}

async function guardAsync(args: Record<string, unknown>, run: () => Promise<unknown>): Promise<unknown> {
  try {
    confirm(args)
    return await run()
  } catch (error) {
    return approvalRequired(error) ?? failure(error)
  }
}

/**
 * 替换没批准 ≠ 安装失败: 它是"该去问用户"。
 * 返回结构化的 needs-approval, 让上层弹窗; 用户取消就什么都不装。
 */
function approvalRequired(error: unknown): {
  ok: false
  text: string
  error: 'replaces-approval-required'
  value: { status: 'needs-approval'; packageName: string; conflicts: ReplaceConflict[] }
} | undefined {
  if (!(error instanceof ReplacesApprovalRequiredError)) return undefined
  return {
    ok: false,
    text: error.message,
    error: 'replaces-approval-required',
    value: { status: 'needs-approval', packageName: error.packageName, conflicts: error.conflicts },
  }
}

function confirm(args: Record<string, unknown>): void {
  if (args.confirm !== true) throw new Error('Explicit user confirmation is required: set confirm=true.')
}

function failure(error: unknown): { ok: boolean; text: string; error: string } {
  const row = error && typeof error === 'object' ? error as { message?: unknown; stdout?: unknown; stderr?: unknown } : {}
  const stdout = Buffer.isBuffer(row.stdout) ? row.stdout.toString('utf8') : typeof row.stdout === 'string' ? row.stdout : ''
  const stderr = Buffer.isBuffer(row.stderr) ? row.stderr.toString('utf8') : typeof row.stderr === 'string' ? row.stderr : ''
  const detail = [stderr, stdout].map((item) => item.trim()).filter(Boolean).join('\n')
  const message = (typeof row.message === 'string' ? row.message : String(error)).trim() || detail || 'Plugin Studio operation failed without a reason.'
  const full = detail && !message.includes(detail) ? `${message}\n${detail.slice(-8000)}` : message
  return { ok: false, text: full, error: full }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('String argument cannot be empty.')
  return value
}

function optional(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}
