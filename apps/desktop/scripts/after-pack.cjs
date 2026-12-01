const { cpSync, existsSync, mkdirSync, readdirSync, rmSync } = require('node:fs')
const { dirname, join } = require('node:path')

/**
 * pnpm 把 esbuild 的平台二进制放在 esbuild 自己的 node_modules 下；
 * electron-builder 在 pnpm 工作区里偶尔只复制 esbuild 的 JS，漏掉这个
 * optional dependency。漏掉后 tsx 会在启动时直接失败，应用只剩空窗口。
 *
 * 这里按目标平台/架构找到当前 esbuild 对应的二进制包，明确补进已打包的
 * app/node_modules，保证运行时能从 esbuild 正常解析到它。
 */
exports.default = async function afterPack(context) {
  const platform = context.electronPlatformName === 'darwin'
    ? 'darwin'
    : context.electronPlatformName === 'win32' ? 'win32' : 'linux'
  const arch = context.arch === 0
    ? 'ia32'
    : context.arch === 1 ? 'x64' : context.arch === 2 ? 'arm' : context.arch === 3 ? 'arm64' : 'universal'
  if (arch === 'universal') return

  const suffix = platform === 'win32'
    ? (arch === 'x64' ? 'win32-x64' : `win32-${arch}`)
    : platform === 'darwin'
      ? `darwin-${arch}`
      : `linux-${arch}`
  const nativePackages = [
    `@esbuild/${suffix}`,
    `@rolldown/binding-${suffix}${platform === 'win32' ? '-msvc' : ''}`,
    platform === 'win32' ? `lightningcss-${suffix}-msvc` : `lightningcss-${suffix}`,
  ]
  const resources = context.packager.getResourcesDir(context.appOutDir)
  const runtimeModules = join(resources, 'app', 'node_modules')

  // 交叉打包会把构建机自己的原生包带进来；先清掉，再放入目标平台的。
  for (const scope of ['@esbuild', '@rolldown']) {
    const scopeDir = join(runtimeModules, scope)
    if (!existsSync(scopeDir)) continue
    for (const name of readdirSync(scopeDir)) {
      if (/^(binding-)?(darwin|linux|win32)-/.test(name) && !nativePackages.includes(`${scope}/${name}`)) {
        rmSync(join(scopeDir, name), { recursive: true, force: true })
      }
    }
  }
  if (existsSync(runtimeModules)) {
    for (const name of readdirSync(runtimeModules)) {
      if (/^lightningcss-(darwin|linux|win32)-/.test(name) && !nativePackages.includes(name)) {
        rmSync(join(runtimeModules, name), { recursive: true, force: true })
      }
    }
  }

  if (platform === 'win32') {
    // fsevents 是随 chokidar 带进来的 macOS 原生模块，Windows 永远不会加载它。
    rmSync(join(runtimeModules, 'fsevents'), { recursive: true, force: true })
  }
  // web/dist 已经复制过一份插件；resources/plugins 才是运行时唯一入口，删除重复内容。
  rmSync(join(resources, 'web', 'plugins'), { recursive: true, force: true })

  for (const packageName of nativePackages) {
    let source
    try {
      source = dirname(require.resolve(`${packageName}/package.json`, {
        paths: [process.cwd(), join(__dirname, '..'), join(__dirname, '..', '..')],
      }))
    } catch (error) {
      throw new Error(`缺少目标平台原生依赖 ${packageName}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const destination = join(runtimeModules, ...packageName.split('/'))
    rmSync(destination, { recursive: true, force: true })
    mkdirSync(dirname(destination), { recursive: true })
    cpSync(source, destination, { recursive: true, dereference: true, force: true })
    console.log(`  • bundled ${packageName}`)
  }
}
