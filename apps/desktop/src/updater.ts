import { createHash, verify } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { app, Notification } from 'electron'

const DEFAULT_UPDATE_MANIFEST = 'https://cdn.jsdelivr.net/gh/linchui0925-creator/meng-agent@main/desktop/latest.json'
const RAW_UPDATE_MANIFEST = 'https://raw.githubusercontent.com/linchui0925-creator/meng-agent/main/desktop/latest.json'

const UPDATE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA24ijxUOlMHYB5HX92wv61ZMKlq4o1Kq0YGilp42kpMs=
-----END PUBLIC KEY-----`

export interface UpdateManifest {
  version: string
  download: string
  mirrors?: string[]
  sha256: string
  size?: number
  publishedAt?: number
  notes?: string
  platform?: 'darwin' | 'win32' | 'linux'
  arch?: string[]
  signature?: string
}

interface FetchedManifest {
  manifest: UpdateManifest
  allowLocal: boolean
}

interface StagedUpdate {
  platform: 'darwin' | 'win32' | 'linux'
  version: string
  sourceApp: string
  targetApp: string
  executable?: string
  workDir: string
}

let staged: StagedUpdate | undefined
let checking: Promise<{ status: string; version?: string }> | undefined

export function hasStagedUpdate(): boolean {
  return staged !== undefined
}

export async function checkForDesktopUpdate(): Promise<{ status: string; version?: string }> {
  if (!app.isPackaged || process.env['MENG_DISABLE_UPDATES'] === '1') return { status: 'disabled' }
  if (process.platform !== 'darwin' && process.platform !== 'win32') return { status: 'unsupported-platform' }
  if (staged) return { status: 'staged', version: staged.version }

  checking ??= runCheck().finally(() => { checking = undefined })
  return await checking
}

export function installStagedUpdate(): boolean {
  if (!staged) return false
  const current = staged
  if (current.platform === 'win32') {
    const script = join(current.workDir, 'install.ps1')
    writeFileSync(script, windowsInstallScript(), 'utf8')
    const child = spawn('powershell.exe', [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      script,
      '-WaitPid',
      String(process.pid),
      '-Target',
      current.targetApp,
      '-Source',
      current.sourceApp,
      '-Executable',
      current.executable ?? basename(app.getPath('exe')),
      '-Stage',
      current.workDir,
    ], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.unref()
    staged = undefined
    return true
  }

  const script = join(current.workDir, 'install.sh')
  writeFileSync(script, installScript(), { mode: 0o700 })
  const child = spawn('/bin/sh', [script, current.targetApp, current.sourceApp, current.workDir], {
    detached: true,
    stdio: 'ignore',
  })
  child.unref()
  staged = undefined
  return true
}

async function runCheck(): Promise<{ status: string; version?: string }> {
  try {
    const fetched = await fetchManifest()
    if (!fetched) return { status: 'no-manifest' }
    const manifest = fetched.manifest
    if (manifest.platform && manifest.platform !== process.platform) {
      return { status: 'incompatible-platform', version: manifest.version }
    }
    if (!isNewer(manifest.version, app.getVersion())) return { status: 'current', version: app.getVersion() }
    if (manifest.arch && manifest.arch.length > 0 && !manifest.arch.includes(process.arch)) {
      return { status: 'incompatible-arch', version: manifest.version }
    }

    const root = join(app.getPath('userData'), 'updates', safeVersion(manifest.version))
    const archive = join(root, 'update.zip')
    const extracted = join(root, 'extracted')
    rmSync(root, { recursive: true, force: true })
    mkdirSync(extracted, { recursive: true })

    await download(manifest, archive, fetched.allowLocal)
    verifySha256(archive, manifest.sha256)
    await extractZip(archive, extracted)

    let sourceApp: string | undefined
    let packedVersion: string | undefined
    let targetApp: string | undefined
    let executable: string | undefined
    if (process.platform === 'win32') {
      executable = basename(app.getPath('exe'))
      sourceApp = findWindowsAppDir(extracted, executable)
      if (!sourceApp) throw new Error('更新包中没有找到可执行的 Windows 应用')
      packedVersion = windowsBundleVersion(sourceApp)
      targetApp = dirname(app.getPath('exe'))
      accessSync(dirname(targetApp), constants.W_OK)
    } else {
      sourceApp = findAppBundle(extracted)
      if (!sourceApp) throw new Error('更新包中没有找到 .app')
      packedVersion = bundleVersion(sourceApp)
      targetApp = currentBundle()
      if (!targetApp) throw new Error('无法定位当前应用包')
      accessSync(dirname(targetApp), constants.W_OK)
    }

    if (packedVersion && packedVersion !== manifest.version) {
      throw new Error(`更新包版本不一致: 清单 ${manifest.version}, 包内 ${packedVersion}`)
    }

    staged = {
      platform: process.platform as StagedUpdate['platform'],
      version: manifest.version,
      sourceApp,
      targetApp,
      ...(executable ? { executable } : {}),
      workDir: root,
    }
    notify('梦更新已下载', `版本 ${manifest.version} 将在退出梦时自动替换并重新打开。`)
    return { status: 'staged', version: manifest.version }
  } catch (error) {
    console.warn('[desktop/update] 检查失败:', error)
    return { status: 'error' }
  }
}

async function fetchManifest(): Promise<FetchedManifest | undefined> {
  let last: unknown
  for (const url of updateManifestUrls()) {
    try {
      if (!manifestSourceAllowed(url, localUpdatesEnabled())) throw new Error('更新清单地址不受信任')
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: 'follow' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const manifest = await response.json() as UpdateManifest
      const allowLocal = localUpdatesEnabled() && isLoopbackUrl(url)
      validateManifest(manifest, allowLocal)
      if (!allowLocal || manifest.signature) verifyManifest(manifest)
      return { manifest, allowLocal }
    } catch (error) {
      last = error
    }
  }
  if (last) console.warn('[desktop/update] 所有清单地址不可用:', last)
  return undefined
}

function updateManifestUrls(): string[] {
  const explicit = process.env['MENG_UPDATE_MANIFEST']?.trim()
  if (explicit) return [explicit]
  const platformName = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'linux'
  return [
    DEFAULT_UPDATE_MANIFEST.replace('latest.json', `latest-${platformName}.json`),
    RAW_UPDATE_MANIFEST.replace('latest.json', `latest-${platformName}.json`),
    ...(process.platform === 'darwin' ? [DEFAULT_UPDATE_MANIFEST, RAW_UPDATE_MANIFEST] : []),
  ]
}

function validateManifest(value: UpdateManifest, allowLocal: boolean): void {
  if (!value || typeof value !== 'object') throw new Error('更新清单格式错误')
  if (!value.version || !value.download || !value.sha256) throw new Error('更新清单缺少字段')
  if (!allowLocal && !value.signature) throw new Error('更新清单缺少签名')
  if (!/^[a-f0-9]{64}$/i.test(value.sha256)) throw new Error('更新清单 SHA-256 非法')
  if (value.platform && !['darwin', 'win32', 'linux'].includes(value.platform)) throw new Error('更新清单平台非法')
  if (!downloadSourceAllowed(value.download, allowLocal)) throw new Error('更新地址不受信任')
  for (const mirror of value.mirrors ?? []) {
    if (!downloadSourceAllowed(mirror, allowLocal)) throw new Error('更新镜像不受信任')
  }
}

function verifyManifest(value: UpdateManifest): void {
  if (!value.signature) throw new Error('更新清单缺少签名')
  const payload = manifestPayload(value)
  if (!verify(null, Buffer.from(payload), UPDATE_PUBLIC_KEY, Buffer.from(value.signature, 'base64'))) {
    throw new Error('更新清单签名无效')
  }
}

export function manifestPayload(value: Pick<UpdateManifest, 'version' | 'download' | 'sha256' | 'size' | 'publishedAt' | 'platform' | 'arch'>): string {
  return JSON.stringify({
    version: value.version,
    download: value.download,
    sha256: value.sha256.toLowerCase(),
    size: value.size ?? null,
    publishedAt: value.publishedAt ?? null,
    ...(value.platform ? { platform: value.platform } : {}),
    arch: value.arch ?? null,
  })
}

function localUpdatesEnabled(): boolean {
  return process.env['MENG_ALLOW_LOCAL_UPDATE'] === '1'
}

function manifestSourceAllowed(source: string, allowLocal: boolean): boolean {
  if (/^https:\/\//i.test(source)) return true
  return allowLocal && isLoopbackUrl(source)
}

function downloadSourceAllowed(source: string, allowLocal: boolean): boolean {
  return manifestSourceAllowed(source, allowLocal)
}

function isLoopbackUrl(source: string): boolean {
  try {
    const url = new URL(source)
    return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]')
  } catch {
    return false
  }
}

async function download(manifest: UpdateManifest, target: string, allowLocal: boolean): Promise<void> {
  let last: unknown
  for (const source of [manifest.download, ...(manifest.mirrors ?? [])]) {
    try {
      if (!downloadSourceAllowed(source, allowLocal)) throw new Error('更新包地址不受信任')
      const headers: Record<string, string> = { 'User-Agent': 'meng-desktop-updater' }
      if (new URL(source).hostname === 'api.github.com') {
        headers['Accept'] = 'application/octet-stream'
        headers['X-GitHub-Api-Version'] = '2022-11-28'
      }
      const response = await fetch(source, { headers, signal: AbortSignal.timeout(180_000), redirect: 'follow' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = Buffer.from(await response.arrayBuffer())
      if (manifest.size !== undefined && data.byteLength !== manifest.size) {
        throw new Error(`下载大小不匹配: ${data.byteLength} != ${manifest.size}`)
      }
      writeFileSync(target, data, { mode: 0o600 })
      return
    } catch (error) {
      last = error
    }
  }
  throw last instanceof Error ? last : new Error('更新下载失败')
}

function verifySha256(file: string, expected: string): void {
  const actual = createHash('sha256').update(readFileSync(file)).digest('hex')
  if (actual.toLowerCase() !== expected.toLowerCase()) throw new Error(`SHA-256 不匹配: ${actual}`)
}

function extractZip(archive: string, target: string): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    const child = process.platform === 'win32'
      ? spawn('powershell.exe', [
          '-NoProfile',
          '-Command',
          'Expand-Archive -LiteralPath $args[0] -DestinationPath $args[1] -Force',
          archive,
          target,
        ], { stdio: 'ignore', windowsHide: true })
      : spawn('ditto', ['-x', '-k', archive, target], { stdio: 'ignore' })
    child.once('error', reject)
    child.once('exit', (code) => code === 0
      ? resolvePromise()
      : reject(new Error(`${process.platform === 'win32' ? 'PowerShell' : 'ditto'} 解压失败: ${code}`)))
  })
}

function currentBundle(): string | undefined {
  let path = app.getPath('exe')
  for (let i = 0; i < 5; i++) {
    if (path.endsWith('.app')) return path
    const parent = dirname(path)
    if (parent === path) break
    path = parent
  }
  return undefined
}

function findAppBundle(root: string): string | undefined {
  for (const name of readdirSync(root)) {
    const path = join(root, name)
    if (name.endsWith('.app')) return path
  }
  for (const name of readdirSync(root)) {
    const path = join(root, name)
    try {
      const nested = findAppBundle(path)
      if (nested) return nested
    } catch { /* 忽略非目录 */ }
  }
  return undefined
}

function bundleVersion(bundle: string): string | undefined {
  try {
    const plist = join(bundle, 'Contents', 'Info.plist')
    const version = execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return version || undefined
  } catch {
    return undefined
  }
}

function findWindowsAppDir(root: string, executable: string): string | undefined {
  if (existsSync(join(root, executable)) && existsSync(join(root, 'resources', 'app', 'package.json'))) return root
  let names: string[]
  try {
    names = readdirSync(root)
  } catch {
    return undefined
  }
  for (const name of names) {
    const nested = findWindowsAppDir(join(root, name), executable)
    if (nested) return nested
  }
  return undefined
}

function windowsBundleVersion(appDir: string): string | undefined {
  try {
    const raw = JSON.parse(readFileSync(join(appDir, 'resources', 'app', 'package.json'), 'utf8')) as { version?: unknown }
    return typeof raw.version === 'string' && raw.version ? raw.version : undefined
  } catch {
    return undefined
  }
}

function installScript(): string {
  return `#!/bin/sh
set -eu
sleep 1
target="$1"
source="$2"
stage="$3"
backup="\${target}.old-$$"
rm -rf "$backup"
if [ -e "$target" ]; then mv "$target" "$backup"; fi
if ditto "$source" "$target"; then
  rm -rf "$backup"
  xattr -dr com.apple.quarantine "$target" 2>/dev/null || true
  open "$target"
  rm -rf "$stage"
  exit 0
fi
rm -rf "$target"
if [ -e "$backup" ]; then mv "$backup" "$target"; fi
open "$target" 2>/dev/null || true
exit 1
`
}

function windowsInstallScript(): string {
  return `param(
  [Parameter(Mandatory=$true)][int]$WaitPid,
  [Parameter(Mandatory=$true)][string]$Target,
  [Parameter(Mandatory=$true)][string]$Source,
  [Parameter(Mandatory=$true)][string]$Executable,
  [Parameter(Mandatory=$true)][string]$Stage
)
$ErrorActionPreference = 'Stop'
try {
  Wait-Process -Id $WaitPid -Timeout 90 -ErrorAction SilentlyContinue
} catch {}
Start-Sleep -Milliseconds 800
$new = "$Target.new-$WaitPid"
$backup = "$Target.old-$WaitPid"
Remove-Item -LiteralPath $new -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $new -Force | Out-Null
& robocopy $Source $new /E /R:2 /W:1 | Out-Null
if ($LASTEXITCODE -ge 8) { throw "复制更新文件失败: $LASTEXITCODE" }
$moved = $false
try {
  if (Test-Path -LiteralPath $Target) {
    Rename-Item -LiteralPath $Target -NewName (Split-Path -Leaf $backup)
    $moved = $true
  }
  Rename-Item -LiteralPath $new -NewName (Split-Path -Leaf $Target)
  Start-Process -FilePath (Join-Path $Target $Executable)
  Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $Stage -Recurse -Force -ErrorAction SilentlyContinue
} catch {
  if (-not (Test-Path -LiteralPath $Target) -and $moved -and (Test-Path -LiteralPath $backup)) {
    Rename-Item -LiteralPath $backup -NewName (Split-Path -Leaf $Target)
  }
  throw
}
`
}

function safeVersion(version: string): string {
  return version.replace(/[^0-9A-Za-z._-]/g, '_')
}

function isNewer(candidate: string, current: string): boolean {
  const a = parseVersion(candidate)
  const b = parseVersion(current)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const left = a[i] ?? 0
    const right = b[i] ?? 0
    if (left !== right) return left > right
  }
  return false
}

function parseVersion(value: string): number[] {
  return value.replace(/^v/, '').split('-')[0]?.split('.').map((part) => Number(part) || 0) ?? []
}

function notify(title: string, body: string): void {
  if (!Notification.isSupported()) return
  new Notification({ title, body }).show()
}
