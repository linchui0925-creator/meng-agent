import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, rmdirSync, symlinkSync, unlinkSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import type { BuildResult } from './types.ts'
import { validatePlugin } from './validate.ts'

const exec = promisify(execFile)
const require = createRequire(import.meta.url)

export async function buildPlugin(directory: string): Promise<BuildResult> {
  const dir = resolve(directory)
  assertValid(dir, false)
  const hostDependencies = [
    '@meng/core',
    '@meng/ui',
    '@meng/modules',
    '@types/node',
    '@types/react',
    'react',
    'react-dom',
  ]
  const linked = hostDependencies.flatMap((id) => linkHostDependencyIfMissing(dir, id))
  try {
    await exec(process.execPath, [require.resolve('typescript/lib/tsc.js'), '-p', join(dir, 'tsconfig.json')], {
      cwd: dir,
      env: {
        ...process.env,
        CI: '1',
        // Electron 的 process.execPath 是应用本体；不加这个开关会重新启动梦，而不是执行 tsc。
        ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      },
      maxBuffer: 4 * 1024 * 1024,
    })
  } catch (error) {
    throw commandFailure('TypeScript 构建失败', error)
  } finally {
    for (const off of linked.reverse()) off()
  }

  const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as {
    meng?: { client?: unknown }
  }
  if (pkg.meng?.client) {
    try {
      await buildClient(dir)
    } catch (error) {
      throw commandFailure('前端构建失败', error)
    }
  }
  assertValid(dir, true)
  return { output: dir, backend: true, client: Boolean(pkg.meng?.client) }
}

async function buildClient(dir: string): Promise<void> {
  const { build } = await importLocal<{ build(options: Record<string, unknown>): Promise<unknown> }>('vite')
  const { default: react } = await importLocal<{ default(): unknown }>('@vitejs/plugin-react')
  const { PLATFORM_MODULES } = await importLocal<{ PLATFORM_MODULES: readonly string[] }>('@meng/modules')
  await build({
    root: dir,
    configFile: false,
    publicDir: false,
    plugins: [react()],
    build: {
      outDir: 'client',
      emptyOutDir: true,
      minify: false,
      rollupOptions: {
        input: join(dir, 'src/client-entry.tsx'),
        external: [...PLATFORM_MODULES],
        output: {
          format: 'iife',
          entryFileNames: 'client.js',
          globals: Object.fromEntries(PLATFORM_MODULES.map((id: string) => [id, `__MENG_REQUIRE__(${JSON.stringify(id)})`])),
        },
      },
    },
  })
}

async function importLocal<T>(id: string): Promise<T> {
  return import(pathToFileURL(resolveBuildDependency(id)).href) as Promise<T>
}

function resolvePackage(req: NodeRequire, id: string): string | undefined {
  try {
    return req.resolve(id)
  } catch {
    try {
      return req.resolve(`${id}/package.json`)
    } catch {
      return undefined
    }
  }
}

function resolveBuildDependency(id: string): string {
  const own = resolvePackage(require, id)
  if (own) return own
  let dir = import.meta.dirname
  while (true) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) {
      const web = createRequire(join(dir, 'apps/web/package.json'))
      const found = resolvePackage(web, id)
      if (found) return found
      break
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  throw new Error(`找不到宿主依赖: ${id}`)
}

function linkHostDependencyIfMissing(dir: string, id: string): Array<() => void> {
  const targetRequire = createRequire(join(dir, 'package.json'))
  if (resolvePackage(targetRequire, id)) return []
  let entry = resolveBuildDependency(id)
  while (!existsSync(join(entry, 'package.json'))) {
    const parent = dirname(entry)
    if (parent === entry) throw new Error(`找不到宿主 ${id}`)
    entry = parent
  }
  const dest = join(dir, 'node_modules', ...id.split('/'))
  mkdirSync(dirname(dest), { recursive: true })
  // Windows 普通目录符号链接需要开发者模式；junction 普通用户即可创建。
  symlinkSync(entry, dest, process.platform === 'win32' ? 'junction' : 'dir')
  return [() => {
    unlinkSync(dest)
    try { rmdirSync(dirname(dest)) } catch {}
    try { rmdirSync(join(dir, 'node_modules')) } catch {}
  }]
}

function assertValid(dir: string, built: boolean): void {
  const report = validatePlugin(dir, { built })
  if (!report.ok) throw new Error(report.errors.join('\n'))
}


function commandFailure(prefix: string, error: unknown): Error {
  const row = error && typeof error === 'object' ? error as { message?: unknown; stdout?: unknown; stderr?: unknown } : {}
  const message = typeof row.message === 'string' ? row.message : String(error)
  const stdout = Buffer.isBuffer(row.stdout) ? row.stdout.toString('utf8') : typeof row.stdout === 'string' ? row.stdout : ''
  const stderr = Buffer.isBuffer(row.stderr) ? row.stderr.toString('utf8') : typeof row.stderr === 'string' ? row.stderr : ''
  const detail = [stderr, stdout].map((item) => item.trim()).filter(Boolean).join('\n')
  return new Error(`${prefix}: ${message}${detail ? `\n${detail.slice(-8000)}` : ''}`)
}
