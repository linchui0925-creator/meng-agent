import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { extract as extractTar, list as listTar } from 'tar'
import { parse as parseYaml } from 'yaml'
import { ProfileStore, type ProfilePackage } from '@meng/plugin-manifest'
import { readSignature, readTrustStore, verifyArchiveSignature } from './signing.ts'
import { validatePlugin } from './validate.ts'
import { isUnsafeArchivePath, verifyPluginPackage } from './package.ts'
import { assertReplacesApproved } from './replaces.ts'

export interface ClientInstallInfo {
  dir: string
  platforms?: string[]
  immediately?: boolean
  slots?: string[]
}

export interface BackendInstallInfo {
  entry: string
  runtime: 'restart-required'
}

export interface InstallResult {
  profile: string
  name: string
  version: string
  pluginId: string
  transactionId: string
  previousVersion?: string
  enabled: boolean
  sha256: string
  /** 前端面存在时返回运行中热注入所需信息。 */
  client?: ClientInstallInfo
  /** 后端入口存在时，必须重启后才会加载。 */
  backend?: BackendInstallInfo
}

export interface UninstallResult {
  profile: string
  name: string
  pluginId: string
  version: string
  transactionId: string
  dataPreserved: true
  backend?: BackendInstallInfo
}

export interface RollbackResult {
  profile: string
  transactionId: string
  name: string
  restored: boolean
}

interface InstallMeta {
  id: string
  name: string
  pluginId: string
  version: string
  previousVersion?: string
  previousExists: boolean
  at: number
}

const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
const execFileAsync = promisify(execFile)
const LOCK_TTL_MS = 10 * 60 * 1000

/**
 * 安装自包含插件包：不联网、不解析第三方依赖。
 *
 * 适用前提：tgz 已经包含完整运行内容（dist/client/runtime 等）。
 * 有 dependencies 的包应交给后续 package-manager installer，而不是假装装成功。
 */
export interface InstallOptions {
  expectedSha256?: string
  signature?: string
  trustStore?: string
  requireSignature?: boolean
  /**
   * 用户这一次明确确认要放行的替换键 (`kind:target`)。
   * 插件声明了 meng.replaces 而这里没有对应 key 时, 安装**不发生**并抛
   * ReplacesApprovalRequiredError —— 取消就是不装, 不会留下半个包。
   */
  approveReplaces?: string[]
  /** 冲突检测用: 运行中的状态图。缺省也能装, 只是弹窗里看不到"当前由谁提供"。 */
  graph?: ReplaceGraph
}

export interface ReplaceGraph {
  snapshot(): Array<{ id: string; name: string; provides?: string[]; status?: string }>
}

export async function installArchive(profileDir: string, archive: string, options: InstallOptions = {}): Promise<InstallResult> {
  return withProfileLock(profileDir, () => installArchiveUnlocked(profileDir, archive, options))
}

async function installArchiveUnlocked(profileDir: string, archive: string, options: InstallOptions): Promise<InstallResult> {
  const profile = resolve(profileDir)
  const file = resolve(archive)
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`插件包不存在: ${file}`)
  const sha256 = verifyDigest(file, options.expectedSha256)
  verifySignatureIfNeeded(file, options)

  const verified = await verifyPluginPackage(file)
  if (!verified.ok) throw new Error(`插件包校验失败:\n${verified.details.join('\n')}`)

  const unpack = mkdtempSync(join(tmpdir(), 'meng-install-'))
  let transaction: string | undefined
  try {
    const packageDir = await extractPackage(file, unpack)
    const pkg = readPackage(packageDir)
    const name = String(pkg.name ?? '')
    const version = String(pkg.version ?? '')
    if (!PACKAGE_NAME.test(name)) throw new Error(`插件包名非法: ${name || '(空)'}`)
    if (!version.trim()) throw new Error('插件包缺少 version')
    const pluginId = pluginIdOf(pkg)
    const dependencies = pkg.dependencies && typeof pkg.dependencies === 'object'
      ? Object.keys(pkg.dependencies as Record<string, unknown>)
      : []
    if (dependencies.length > 0) {
      throw new Error(`插件包含运行依赖 [${dependencies.join(', ')}]；请使用 package-manager installer，不能按自包含包安装`)
    }

    // 审批闸门必须在**任何写入之前**: store.init() 会建 profile, 事务会备份文件。
    // 用户取消 = 这里抛错 = 一个字节都没动过。
    const conflicts = assertReplacesApproved({
      profileDir: profile,
      packageDir,
      packageName: name,
      pluginId,
      ...(options.approveReplaces ? { approveReplaces: options.approveReplaces } : {}),
      ...(options.graph ? { graph: options.graph } : {}),
    })
    const approvedKeys = conflicts.map((item) => item.key)

    const store = new ProfileStore(profile)
    store.init()
    assertToolNamesAvailable(profile, packageDir, name, approvedKeys)
    const before = store.list().find((item) => item.name === name)
    transaction = createTransaction(profile, {
      id: `${Date.now()}-${pluginId}`,
      name,
      pluginId,
      version,
      ...(before ? { previousVersion: before.version } : {}),
      previousExists: existsSync(targetOf(profile, name)),
      at: Date.now(),
    })
    backupProfile(profile, transaction)
    const target = targetOf(profile, name)
    if (existsSync(target)) renameSync(target, join(transaction, 'previous-package'))

    const staging = join(dirname(target), `.${basename(target)}.installing-${process.pid}-${Date.now()}`)
    mkdirSync(dirname(staging), { recursive: true })
    cpSync(packageDir, staging, { recursive: true })
    renameSync(staging, target)
    store.add(name, version, {
      enabled: true,
      ...(approvedKeys.length ? { replacesApproved: approvedKeys } : {}),
    })
    const client = clientInfoOf(target, pkg)
    const backend = backendInfoOf(target, pkg)
    return {
      profile,
      name,
      version,
      pluginId,
      transactionId: basename(transaction),
      ...(before ? { previousVersion: before.version } : {}),
      enabled: true,
      sha256,
      ...(client ? { client } : {}),
      ...(backend ? { backend } : {}),
    }
  } catch (error) {
    if (transaction) restoreTransaction(profile, transaction)
    throw error
  } finally {
    rmSync(unpack, { recursive: true, force: true })
  }
}

export interface PackageInstallOptions {
  allowNetwork?: boolean
  npmCache?: string
  packageManager?: 'npm' | 'pnpm'
  registry?: string
  expectedSha256?: string
  signature?: string
  trustStore?: string
  requireSignature?: boolean
  /** 同 InstallOptions.approveReplaces: 没批准就抛错, 什么都不装。 */
  approveReplaces?: string[]
  graph?: ReplaceGraph
}

/**
 * 包管理器安装：适合带 dependencies 的自包含产物。
 * 依赖先写入 profile，再交给 npm 安装；任何失败都恢复事务备份。
 */
export async function installPackage(
  profileDir: string,
  archive: string,
  options: PackageInstallOptions = {},
): Promise<InstallResult> {
  return withProfileLock(profileDir, () => installPackageUnlocked(profileDir, archive, options))
}

async function installPackageUnlocked(
  profileDir: string,
  archive: string,
  options: PackageInstallOptions,
): Promise<InstallResult> {
  const profile = resolve(profileDir)
  const file = resolve(archive)
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`插件包不存在: ${file}`)
  const sha256 = verifyDigest(file, options.expectedSha256)
  verifySignatureIfNeeded(file, options)
  const unpack = mkdtempSync(join(tmpdir(), 'meng-install-pm-'))
  let transaction: string | undefined
  try {
    const packageDir = await extractPackage(file, unpack)
    const pkg = readPackage(packageDir)
    const name = String(pkg.name ?? '')
    const version = String(pkg.version ?? '')
    if (!PACKAGE_NAME.test(name)) throw new Error(`插件包名非法: ${name || '(空)'}`)
    if (!version.trim()) throw new Error('插件包缺少 version')
    const pluginId = pluginIdOf(pkg)
    const deps = pkg.dependencies && typeof pkg.dependencies === 'object'
      ? Object.entries(pkg.dependencies as Record<string, unknown>)
      : []
    const needsNetwork = deps.some(([, spec]) => {
      const text = String(spec)
      return !text.startsWith('file:') && !text.startsWith('link:') && !text.startsWith('.') && !text.startsWith('/')
    })
    if (needsNetwork && options.allowNetwork !== true) {
      throw new Error('插件依赖需要联网安装；请显式设置 allowNetwork=true')
    }

    const conflicts = assertReplacesApproved({
      profileDir: profile,
      packageDir,
      packageName: name,
      pluginId,
      ...(options.approveReplaces ? { approveReplaces: options.approveReplaces } : {}),
      ...(options.graph ? { graph: options.graph } : {}),
    })
    const approvedKeys = conflicts.map((item) => item.key)

    const store = new ProfileStore(profile)
    store.init()
    assertToolNamesAvailable(profile, packageDir, name, approvedKeys)
    const before = store.list().find((item) => item.name === name)
    transaction = createTransaction(profile, {
      id: `${Date.now()}-pm-${pluginId}`,
      name,
      pluginId,
      version,
      ...(before ? { previousVersion: before.version } : {}),
      previousExists: existsSync(targetOf(profile, name)),
      at: Date.now(),
    })
    backupProfile(profile, transaction)
    const target = targetOf(profile, name)
    if (existsSync(target)) renameSync(target, join(transaction, 'previous-package'))

    const spec = `file:${file}`
    store.add(name, spec, { enabled: true, version, ...(approvedKeys.length ? { replacesApproved: approvedKeys } : {}) })
    const env = { ...process.env, ...(options.npmCache ? { npm_config_cache: options.npmCache } : {}) }
    const manager = options.packageManager ?? 'npm'
    const args = manager === 'pnpm'
      ? ['--ignore-workspace', 'install', '--ignore-scripts', '--no-frozen-lockfile', '--reporter=silent', '--config.auto-install-peers=false']
      : ['install', '--ignore-scripts', '--no-audit', '--no-fund', '--legacy-peer-deps']
    if (options.registry) args.push(`--registry=${options.registry}`)
    const invocation = packageManagerInvocation(manager, args)
    await execFileAsync(invocation.command, invocation.args, {
      cwd: profile,
      env,
      maxBuffer: 8 * 1024 * 1024,
      timeout: 180_000,
      windowsHide: true,
    })
    const installedPkg = readPackage(target)
    if (installedPkg.name !== name || installedPkg.version !== version) {
      throw new Error(`安装结果不匹配: 期望 ${name}@${version}，实际 ${String(installedPkg.name)}@${String(installedPkg.version)}`)
    }
    store.add(name, spec, { enabled: true, version, ...(approvedKeys.length ? { replacesApproved: approvedKeys } : {}) })
    const client = clientInfoOf(target, installedPkg)
    const backend = backendInfoOf(target, installedPkg)
    return {
      profile,
      name,
      version,
      pluginId,
      transactionId: basename(transaction),
      ...(before ? { previousVersion: before.version } : {}),
      enabled: true,
      sha256,
      ...(client ? { client } : {}),
      ...(backend ? { backend } : {}),
    }
  } catch (error) {
    if (transaction) restoreTransaction(profile, transaction)
    throw error
  } finally {
    rmSync(unpack, { recursive: true, force: true })
  }
}

export function uninstallPlugin(profileDir: string, name: string): UninstallResult {
  return withProfileLockSync(profileDir, () => uninstallPluginUnlocked(profileDir, name))
}

function uninstallPluginUnlocked(profileDir: string, name: string): UninstallResult {
  if (!PACKAGE_NAME.test(name)) throw new Error(`不是合法 npm 包名: ${name}`)
  const profile = resolve(profileDir)
  const store = new ProfileStore(profile)
  const installed = store.list().find((item) => item.name === name)
  if (!installed) throw new Error(`profile 未安装插件: ${name}`)
  const target = targetOf(profile, name)
  const pkg = existsSync(join(target, 'package.json')) ? readPackage(target) : undefined
  const pluginId = pkg ? pluginIdOf(pkg) : name
  const backend = pkg ? backendInfoOf(target, pkg) : undefined
  const transaction = createTransaction(profile, {
    id: `${Date.now()}-uninstall-${pluginId}`,
    name,
    pluginId,
    version: installed.version,
    previousExists: existsSync(target),
    at: Date.now(),
  })
  backupProfile(profile, transaction)
  if (existsSync(target)) renameSync(target, join(transaction, 'previous-package'))
  store.remove(name)
  return {
    profile,
    name,
    pluginId,
    version: installed.version,
    transactionId: basename(transaction),
    dataPreserved: true,
  }
}

export function rollbackLast(profileDir: string, transactionId?: string): RollbackResult {
  return withProfileLockSync(profileDir, () => rollbackLastUnlocked(profileDir, transactionId))
}

function rollbackLastUnlocked(profileDir: string, transactionId?: string): RollbackResult {
  const profile = resolve(profileDir)
  const root = transactionsOf(profile)
  if (!existsSync(root)) throw new Error('没有可回滚的插件安装事务')
  const candidates = readdirSync(root).sort().reverse()
  const id = transactionId ?? candidates[0]
  if (!id) throw new Error('没有可回滚的插件安装事务')
  const transaction = join(root, id)
  if (!existsSync(transaction)) throw new Error(`事务不存在: ${id}`)
  const meta = readMeta(transaction)
  restoreTransaction(profile, transaction)
  if (meta.previousExists && existsSync(join(transaction, 'previous-package'))) {
    rmSync(transaction, { recursive: true, force: true })
  }
  return { profile, transactionId: id, name: meta.name, restored: true }
}

export async function withProfileLock<T>(profileDir: string, fn: () => Promise<T> | T): Promise<T> {
  const release = acquireLock(profileDir)
  try { return await fn() } finally { release() }
}

export function withProfileLockSync<T>(profileDir: string, fn: () => T): T {
  const release = acquireLock(profileDir)
  try { return fn() } finally { release() }
}

function acquireLock(profileDir: string): () => void {
  const dir = resolve(profileDir)
  const lockDir = join(dir, '.meng')
  const file = join(lockDir, 'plugin-install.lock')
  mkdirSync(lockDir, { recursive: true })
  try {
    const fd = openSync(file, 'wx')
    try {
      writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    const e = error as NodeJS.ErrnoException
    if (e.code !== 'EEXIST') throw error
    let stale = false
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { at?: number }
      stale = typeof raw.at !== 'number' || Date.now() - raw.at > LOCK_TTL_MS
    } catch {
      stale = true
    }
    if (!stale) throw new Error('profile 正在执行另一个安装事务，请稍后重试')
    rmSync(file, { force: true })
    return acquireLock(dir)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    rmSync(file, { force: true })
  }
}

function verifySignatureIfNeeded(
  file: string,
  options: { signature?: string; trustStore?: string; requireSignature?: boolean },
): void {
  if (!options.requireSignature && !options.signature && !options.trustStore) return
  if (!options.signature || !options.trustStore) {
    throw new Error('强制签名安装需要同时提供 signature 与 trustStore')
  }
  verifyArchiveSignature(file, readSignature(options.signature), readTrustStore(options.trustStore))
}

function verifyDigest(file: string, expected?: string): string {
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex')
  const wanted = expected?.trim().toLowerCase()
  if (wanted && wanted !== digest) {
    throw new Error(`插件包 SHA-256 不匹配: 期望 ${wanted}，实际 ${digest}`)
  }
  return digest
}

function targetOf(profile: string, name: string): string {
  const parts = name.split('/')
  return join(profile, 'node_modules', ...parts)
}

function declaredTools(directory: string): string[] {
  const file = join(directory, 'adapter.manifest.yml')
  if (!existsSync(file)) return []
  const manifest = parseYaml(readFileSync(file, 'utf8')) as {
    capabilities?: { tools?: unknown }
  }
  return Array.isArray(manifest.capabilities?.tools)
    ? manifest.capabilities.tools.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
    : []
}

function assertToolNamesAvailable(
  profile: string,
  packageDir: string,
  packageName: string,
  approvedKeys: readonly string[] = [],
): void {
  const requested = declaredTools(packageDir)
  if (requested.length === 0) return
  const duplicate = requested.find((name, index) => requested.indexOf(name) !== index)
  if (duplicate) throw new Error(`插件声明了重复工具名: ${duplicate}`)
  // 用户已经确认"这个工具名让给它" = 不再当冲突拦。装载期还有第二道闸。
  const approved = new Set(approvedKeys)

  for (const installed of new ProfileStore(profile).list()) {
    if (!installed.enabled || installed.name === packageName) continue
    const installedDir = targetOf(profile, installed.name)
    if (!existsSync(installedDir)) continue
    const occupied = new Set(declaredTools(installedDir))
    const conflict = requested.find((name) => occupied.has(name) && !approved.has(`tool:${name}`))
    if (conflict) {
      throw new Error(
        `插件工具名冲突: ${conflict} 已被 ${installed.name} 使用。` +
        '工具名在整个 Dream 中唯一；请给新工具加插件前缀，例如 <plugin-id>_<action>。',
      )
    }
  }
}

function transactionsOf(profile: string): string {
  return join(profile, '.meng', 'plugin-transactions')
}

function createTransaction(profile: string, meta: InstallMeta): string {
  const root = transactionsOf(profile)
  mkdirSync(root, { recursive: true })
  let id = meta.id
  let n = 1
  while (existsSync(join(root, id))) id = `${meta.id}-${n++}`
  const dir = join(root, id)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`)
  return dir
}

function backupProfile(profile: string, transaction: string): void {
  for (const name of ['package.json', 'package-lock.json', 'meng.patch.yml']) {
    const from = join(profile, name)
    if (existsSync(from)) cpSync(from, join(transaction, name))
  }
}

function restoreTransaction(profile: string, transaction: string): void {
  const meta = readMeta(transaction)
  for (const name of ['package.json', 'package-lock.json', 'meng.patch.yml']) {
    const backup = join(transaction, name)
    const target = join(profile, name)
    if (existsSync(backup)) {
      rmSync(target, { recursive: true, force: true })
      cpSync(backup, target)
    } else {
      rmSync(target, { force: true })
    }
  }
  const target = targetOf(profile, meta.name)
  rmSync(target, { recursive: true, force: true })
  const previous = join(transaction, 'previous-package')
  if (existsSync(previous)) {
    mkdirSync(dirname(target), { recursive: true })
    cpSync(previous, target, { recursive: true })
  }
}

function readMeta(transaction: string): InstallMeta {
  const file = join(transaction, 'meta.json')
  if (!existsSync(file)) throw new Error(`事务缺少 meta.json: ${transaction}`)
  return JSON.parse(readFileSync(file, 'utf8')) as InstallMeta
}

interface PackageShape extends Record<string, unknown> {
  dependencies?: Record<string, unknown>
  exports?: unknown
  meng?: {
    client?: {
      entry?: unknown
      platforms?: unknown
      immediately?: unknown
      slots?: unknown
    }
  }
}

function readPackage(dir: string): PackageShape {
  const file = join(dir, 'package.json')
  if (!existsSync(file)) throw new Error(`插件包缺少 package.json: ${dir}`)
  return JSON.parse(readFileSync(file, 'utf8')) as PackageShape
}

function backendInfoOf(root: string, pkg: PackageShape): BackendInstallInfo | undefined {
  const entryRaw = typeof pkg.main === 'string'
    ? pkg.main
    : exportEntry(pkg.exports, '.')
  if (!entryRaw) return undefined
  const entry = resolve(root, entryRaw)
  const rel = relative(root, entry)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return undefined
  if (!existsSync(entry) || !statSync(entry).isFile()) return undefined
  return { entry: rel.split(sep).join('/'), runtime: 'restart-required' }
}

function clientInfoOf(root: string, pkg: PackageShape): ClientInstallInfo | undefined {
  const client = pkg.meng?.client
  if (!client) return undefined
  const entryRaw = typeof client.entry === 'string'
    ? client.entry
    : exportEntry(pkg.exports, './client') ?? './client/client.js'
  const entry = resolve(root, entryRaw)
  const rel = relative(root, entry)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`前端入口越界: ${entryRaw}`)
  }
  if (!existsSync(entry) || !statSync(entry).isFile()) throw new Error(`前端入口不存在: ${entryRaw}`)
  if (basename(entry) !== 'client.js') throw new Error(`前端入口必须命名为 client.js: ${entryRaw}`)
  return {
    dir: dirname(entry),
    ...(Array.isArray(client.platforms) ? { platforms: client.platforms.filter((item): item is string => typeof item === 'string') } : {}),
    ...(typeof client.immediately === 'boolean' ? { immediately: client.immediately } : {}),
    ...(Array.isArray(client.slots) ? { slots: client.slots.filter((item): item is string => typeof item === 'string') } : {}),
  }
}

function exportEntry(exportsField: unknown, key: string): string | undefined {
  if (!exportsField || typeof exportsField !== 'object' || Array.isArray(exportsField)) return undefined
  const value = (exportsField as Record<string, unknown>)[key]
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const row = value as Record<string, unknown>
  for (const field of ['import', 'default', 'require']) {
    if (typeof row[field] === 'string') return row[field] as string
  }
  return undefined
}


export function packageManagerInvocation(
  manager: 'npm' | 'pnpm',
  args: string[],
  platform: NodeJS.Platform = process.platform,
  comspec: string | undefined = process.env['ComSpec'],
): { command: string; args: string[] } {
  // Windows 的 npm / pnpm 是 .cmd 脚本，execFile 不能直接启动；必须经 cmd.exe。
  if (platform === 'win32') return { command: comspec || 'cmd.exe', args: ['/d', '/s', '/c', manager, ...args] }
  return { command: manager, args }
}

function pluginIdOf(pkg: Record<string, unknown>): string {
  const meng = pkg.meng && typeof pkg.meng === 'object' ? pkg.meng as Record<string, unknown> : undefined
  const plugin = meng?.plugin && typeof meng.plugin === 'object' ? meng.plugin as Record<string, unknown> : undefined
  const id = typeof plugin?.id === 'string' ? plugin.id.trim() : ''
  if (!id) throw new Error('插件包缺少 meng.plugin.id')
  return id
}

async function extractPackage(archive: string, output: string): Promise<string> {
  const listing: string[] = []
  await listTar({ file: archive, onReadEntry: (entry) => { listing.push(entry.path) } })
  if (!listing.length || listing.some(isUnsafeArchivePath)) {
    throw new Error('插件包包含不安全路径')
  }
  await extractTar({ file: archive, cwd: output, strict: true })
  const dir = join(output, 'package')
  if (!existsSync(join(dir, 'package.json'))) throw new Error('插件包缺少 package/package.json')
  const built = validatePlugin(dir)
  if (!built.ok) throw new Error(`插件包结构校验失败:\n${built.errors.join('\n')}`)
  return dir
}
