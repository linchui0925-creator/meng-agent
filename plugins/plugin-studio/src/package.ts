import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { create as createTar, extract as extractTar, list as listTar } from 'tar'
import { parse as parseYaml } from 'yaml'
import { createContext, runInvariants, StatusGraph, type ToolServiceLike } from './runtime.ts'
import { declaredKeysOf } from './replaces.ts'
import { buildPlugin } from './build.ts'
import type { PackResult, VerifyResult } from './types.ts'
import { validatePlugin } from './validate.ts'

const nodeRequire = createRequire(import.meta.url)
const packlist = nodeRequire('npm-packlist') as (options: {
  path: string
  package: Record<string, unknown>
  edgesOut: Map<string, unknown>
  workspaces: string[]
  prefix: string
}) => Promise<string[]>

export async function packPlugin(directory: string, destination: string): Promise<PackResult> {
  const dir = resolve(directory)
  await buildPlugin(dir)
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { name: string; version: string }
  const outDir = resolve(destination)
  mkdirSync(outDir, { recursive: true })
  const file = join(outDir, `${pkg.name.replace(/^@/, '').replaceAll('/', '-')}-${pkg.version}.tgz`)
  if (existsSync(file)) throw new Error(`分发包已存在: ${file}`)
  const restore = sanitizeWorkspaceProtocols(dir)
  const stage = mkdtempSync(join(tmpdir(), 'meng-plugin-pack-'))
  try {
    await writePackageArchive(dir, file, stage)
  } catch (error) {
    rmSync(file, { force: true })
    throw new Error(`插件打包失败: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    restore()
    rmSync(stage, { recursive: true, force: true })
  }
  return { file, name: pkg.name, version: pkg.version }
}

/**
 * 用打包库直接生成 npm 兼容的 tgz，不再依赖用户电脑安装 pnpm。
 * npm-packlist 负责 files/.npmignore 等规则；tar 负责压缩，Windows 和 macOS 走同一套代码。
 */
async function writePackageArchive(dir: string, file: string, stage: string): Promise<void> {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>
  const files = await packlist({
    path: dir,
    package: pkg,
    edgesOut: new Map(),
    workspaces: [],
    prefix: dir,
  })
  if (!files.includes('package.json')) files.push('package.json')
  files.sort()
  const packageDir = join(stage, 'package')
  mkdirSync(packageDir, { recursive: true })
  for (const raw of files) {
    const rel = raw.split('\\').join('/')
    if (isUnsafeArchivePath(rel)) throw new Error(`插件包包含非法路径: ${raw}`)
    const source = resolve(dir, rel)
    const inside = relative(dir, source)
    if (inside === '..' || inside.startsWith(`..${sep}`) || pathIsAbsolute(inside)) {
      throw new Error(`插件包包含越界路径: ${raw}`)
    }
    const target = resolve(packageDir, rel)
    const targetInside = relative(packageDir, target)
    if (targetInside === '..' || targetInside.startsWith(`..${sep}`) || pathIsAbsolute(targetInside)) {
      throw new Error(`插件包包含越界路径: ${raw}`)
    }
    mkdirSync(dirname(target), { recursive: true })
    cpSync(source, target, { recursive: true, force: true, dereference: true })
  }
  await createTar({ gzip: true, file, cwd: stage, portable: true }, ['package'])
}

export function isUnsafeArchivePath(value: string): boolean {
  const normalized = value.replace(/\\/g, '/')
  return !normalized || normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized) || normalized.split('/').includes('..')
}

function pathIsAbsolute(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
}

/**
 * 隔离校验里的替换批准。
 *
 * 这里的 ctx 是全新的, 没有任何"原主"可顶; 校验要回答的是"这个包自己能不能干净地装起来",
 * 不是"用户批没批准"。批准由安装闸门 (`assertReplacesApproved`) 和真实装载负责。
 * 声明写错 / 自己顶自己 / 同一个资源键声明两次, 装载器照样会拒 —— 那些跟批准无关。
 */
function isolationApprovals(dir: string, packageName: string, pluginId: string): Record<string, string[]> {
  const keys = [...declaredKeysOf(dir)]
  if (keys.length === 0) return {}
  const owners = new Set<string>([packageName, pluginId].filter((item) => typeof item === 'string' && item.trim() !== ''))
  try {
    collectRowKeys(parseYaml(readFileSync(join(dir, 'meng.patch.yml'), 'utf8')), owners)
  } catch {
    // 清单读不到就只按包名 / 插件 id 给; 装载器自己会报清单错误。
  }
  const approvals: Record<string, string[]> = {}
  for (const owner of owners) approvals[owner] = keys
  return approvals
}

/** 把清单里出现过的所有 id / name 收进集合 (多给几个键无害: 只有这份清单的行会用到)。 */
function collectRowKeys(value: unknown, out: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectRowKeys(item, out)
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if ((key === 'id' || key === 'name') && typeof item === 'string' && item.trim()) out.add(item.trim())
    else collectRowKeys(item, out)
  }
}

export async function verifyPlugin(directory: string): Promise<VerifyResult> {
  const dir = resolve(directory)
  const report = validatePlugin(dir)
  if (!report.ok) return { ok: false, details: report.errors }
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    name?: string
    main: string
    meng: { plugin: { id: string } }
  }
  const ctx = createContext('plugin-studio-verify')
  const graph = new StatusGraph()
  const tools = new Map<string, unknown>()
  ctx.set('graph', graph)
  ctx.set('tools', {
    register(def: { name: string }) {
      if (tools.has(def.name)) throw new Error(`工具重复: ${def.name}`)
      tools.set(def.name, def)
      return () => { tools.delete(def.name) }
    },
    list: () => [...tools.keys()].map((name) => ({ name })),
  } satisfies ToolServiceLike)
  ctx.set('prompt', { section: () => () => {} })
  const webOps = new Map<string, unknown>()
  ctx.set('web', {
    op(name: string, handler: unknown) {
      if (webOps.has(name)) throw new Error(`op 重复: ${name}`)
      webOps.set(name, handler)
      return () => { webOps.delete(name) }
    },
  })
  const details: string[] = []
  try {
    const { loadPatch } = await import('@meng/core/loader')
    await loadPatch(ctx, graph, join(dir, 'meng.patch.yml'), {
      approvals: isolationApprovals(dir, pkg.name ?? '', pkg.meng.plugin.id),
    })
    const status = graph.get(pkg.meng.plugin.id)
    details.push(`装载状态: ${status?.status ?? 'missing'}`)
    if (status?.status !== 'active') return { ok: false, details: [...details, status?.error ?? '插件未激活'] }
    const mod = await import(pathToFileURL(join(dir, pkg.main)).href)
    if (mod.invariant) {
      const health = await runInvariants(ctx, [mod.invariant])
      details.push(...health.results.map((item) => `${item.id}: ${item.ok ? 'ok' : item.message}`))
      if (!health.ok) return { ok: false, details }
    }
    return {
      ok: true,
      details: [
        ...details,
        `工具: ${[...tools.keys()].join(', ') || '无'}`,
        `网页 op: ${[...webOps.keys()].join(', ') || '无'}`,
      ],
    }
  } catch (error) {
    return { ok: false, details: [...details, error instanceof Error ? error.message : String(error)] }
  } finally {
    await ctx.rollback(0)
  }
}

export async function verifyPluginPackage(archive: string): Promise<VerifyResult> {
  const file = resolve(archive)
  const root = mkdtempSync(join(tmpdir(), 'meng-plugin-verify-'))
  try {
    const entries: string[] = []
    await listTar({ file, onReadEntry: (entry) => { entries.push(entry.path) } })
    if (!entries.length || entries.some(isUnsafeArchivePath)) {
      throw new Error('压缩包包含不安全路径')
    }
    await extractTar({ file, cwd: root, strict: true })
    const dir = join(root, 'package')
    if (!existsSync(join(dir, 'package.json'))) throw new Error('压缩包缺少 package/package.json')
    linkDependencies(dir)
    return await verifyPlugin(dir)
  } catch (error) {
    return { ok: false, details: [error instanceof Error ? error.message : String(error)] }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

function sanitizeWorkspaceProtocols(dir: string): () => void {
  const file = join(dir, 'package.json')
  const original = readFileSync(file, 'utf8')
  const pkg = JSON.parse(original) as Record<string, unknown>
  let changed = false
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const deps = pkg[field]
    if (!deps || typeof deps !== 'object') continue
    const record = deps as Record<string, unknown>
    for (const [name, value] of Object.entries(record)) {
      if (typeof value !== 'string' || !value.startsWith('workspace:')) continue
      record[name] = packageVersion(name)
      changed = true
    }
  }
  if (changed) writeFileSync(file, `${JSON.stringify(pkg, null, 2)}
`)
  return () => {
    if (changed) writeFileSync(file, original)
  }
}

function packageVersion(id: string): string {
  const entry = resolveDependencyEntry(id)
  const pkg = JSON.parse(readFileSync(join(entry, 'package.json'), 'utf8')) as { version?: unknown }
  if (typeof pkg.version !== 'string' || !pkg.version) throw new Error(`依赖没有版本: ${id}`)
  return pkg.version
}

function resolveDependencyEntry(id: string): string {
  let entry: string
  try {
    entry = nodeRequire.resolve(id)
  } catch (original) {
    let dir = import.meta.dirname
    while (true) {
      if (existsSync(join(dir, 'pnpm-workspace.yaml'))) {
        try {
          entry = createRequire(join(dir, 'apps/web/package.json')).resolve(id)
          break
        } catch {
          throw original
        }
      }
      const parent = dirname(dir)
      if (parent === dir) throw original
      dir = parent
    }
  }
  while (!existsSync(join(entry, 'package.json'))) {
    const parent = dirname(entry)
    if (parent === entry) throw new Error(`找不到依赖: ${id}`)
    entry = parent
  }
  return entry
}

function linkDependencies(dir: string): void {
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    peerDependencies?: Record<string, string>
    peerDependenciesMeta?: Record<string, { optional?: boolean }>
  }
  const required = new Set(Object.keys(pkg.dependencies ?? {}))
  const ids = new Set([...required, ...Object.keys(pkg.peerDependencies ?? {})])
  for (const id of ids) {
    try {
      linkPeer(dir, id)
    } catch (error) {
      if (required.has(id) || !pkg.peerDependenciesMeta?.[id]?.optional) throw error
    }
  }
}

function linkPeer(dir: string, id: string): void {
  let entry = resolveDependencyEntry(id)
  while (!existsSync(join(entry, 'package.json'))) {
    const parent = dirname(entry)
    if (parent === entry) throw new Error(`找不到宿主依赖: ${id}`)
    entry = parent
  }
  const dest = join(dir, 'node_modules', id)
  mkdirSync(dirname(dest), { recursive: true })
  symlinkSync(entry, dest, process.platform === 'win32' ? 'junction' : 'dir')
}
