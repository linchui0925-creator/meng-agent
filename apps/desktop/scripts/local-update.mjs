#!/usr/bin/env node
/**
 * 本机热更新服务。只允许回环地址，不需要公网发布或更新签名。
 *
 * 用法：
 *   pnpm desktop:local-update -- --archive <zip> --version 0.2.4 --platform mac
 *   pnpm desktop:local-update -- --archive <zip> --version 0.2.4 --platform win --arch x64
 *
 * 启动后，用 MENG_ALLOW_LOCAL_UPDATE=1 和打印出的 MENG_UPDATE_MANIFEST
 * 启动当前已安装的桌面端；应用退出时会自动替换并重新打开。
 */
import { createHash } from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { basename, extname, join, resolve } from 'node:path'

const options = parseArgs(process.argv.slice(2))
if (!options.archive || !options.version || !options.platform) usage()

const archive = resolve(options.archive)
if (!existsSync(archive)) fail(`找不到更新包: ${archive}`)
if (!['mac', 'win'].includes(options.platform)) fail('--platform 只能是 mac 或 win')
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(options.version)) fail('--version 必须形如 0.2.4')

const host = options.host || '127.0.0.1'
const port = Number(options.port || 4730)
if (!Number.isInteger(port) || port < 1 || port > 65535) fail('--port 非法')
if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') fail('本地热更新只允许回环地址')

const platform = options.platform === 'win' ? 'win32' : 'darwin'
const fileName = basename(archive)
const baseUrl = `http://${host === '::1' ? '[::1]' : host}:${port}`
const data = readFileSync(archive)
const manifest = {
  version: options.version,
  download: `${baseUrl}/${encodeURIComponent(fileName)}`,
  mirrors: [],
  sha256: createHash('sha256').update(data).digest('hex'),
  size: data.byteLength,
  publishedAt: Date.now(),
  platform,
  arch: [options.arch || process.arch],
}
const manifestName = `latest-${options.platform}.json`
const manifestFile = join(resolve(options.dir || '.'), manifestName)
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`)

const server = createServer((request, response) => {
  const path = decodeURIComponent(new URL(request.url || '/', baseUrl).pathname)
  const file = path === `/${manifestName}` ? manifestFile : path === `/${fileName}` ? archive : undefined
  if (!file) {
    response.writeHead(404).end('not found')
    return
  }
  response.writeHead(200, {
    'content-type': extname(file) === '.json' ? 'application/json; charset=utf-8' : 'application/zip',
    'content-length': statSync(file).size,
    'cache-control': 'no-store',
  })
  createReadStream(file).pipe(response)
})

server.listen(port, host, () => {
  console.log(`本地更新清单: ${baseUrl}/${manifestName}`)
  console.log(`更新包: ${archive}`)
  console.log('启动命令示例:')
  console.log(`MENG_ALLOW_LOCAL_UPDATE=1 MENG_UPDATE_MANIFEST='${baseUrl}/${manifestName}' '/Applications/梦.app/Contents/MacOS/梦'`)
  console.log(`PowerShell: $env:MENG_ALLOW_LOCAL_UPDATE='1'; $env:MENG_UPDATE_MANIFEST='${baseUrl}/${manifestName}'; & 'C:/Path/To/梦.exe'`)
})

function parseArgs(args) {
  const out = {}
  for (let i = 0; i < args.length; i++) {
    const key = args[i]
    if (key === '--') continue
    if (!key.startsWith('--')) continue
    const value = args[++i]
    if (!value || value.startsWith('--')) fail(`参数 ${key} 缺值`)
    out[key.slice(2)] = value
  }
  return out
}

function usage() {
  console.error('用法: pnpm desktop:local-update -- --archive <zip> --version <semver> --platform <mac|win> [--arch arm64|x64] [--host 127.0.0.1] [--port 4730] [--dir <目录>]')
  process.exit(1)
}

function fail(message) {
  console.error(message)
  process.exit(1)
}
