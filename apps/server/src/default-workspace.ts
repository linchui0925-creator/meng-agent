/**
 * 默认工作区：梦没有绑定项目时，进入一个专门的“本机电脑”目录。
 *
 * 这不是源码仓库，也不是整个家目录。源码仓库会把项目规则和文件搜索范围
 * 带进普通任务；整个家目录又会让搜索、权限和上下文范围失控。dsh 的
 * launch-root 采用的就是前一种更窄、更稳定的做法。
 */

import { mkdirSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'

export interface DefaultWorkspaceOptions {
  /** 应用数据目录；未显式给 launchRoot 时，用它下面的 launch-root。 */
  dataDir?: string
  /** 桌面端可以直接指定 app userData 下的 launch-root。 */
  launchRoot?: string
}

let autoWorkspace: string | undefined
let autoLaunchRoot: string | undefined

function cleanEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim()
  return raw ? resolve(raw) : undefined
}

/**
 * 选出并落定本次进程的默认工作区。
 *
 * 优先级：
 *   1. 用户已有的 MENG_DEFAULT_WORKSPACE / MENG_WORKSPACE —— 不覆盖
 *   2. MENG_LAUNCH_ROOT —— 允许部署指定“电脑工作区”
 *   3. 应用数据目录旁的 launch-root —— 桌面端和网页端共用同一个“本机电脑”
 *
 * 选出的根只负责填“缺省值”；设置页里的 sandbox.root 仍然优先于环境变量。
 */
export function adoptDefaultWorkspace(options: DefaultWorkspaceOptions = {}): string {
  // 同一进程重复 boot（测试、热重启）时，先清掉上次自动写的值；
  // 用户后来自己改过的 env 不会被误删。
  if (autoWorkspace) {
    if (cleanEnv('MENG_WORKSPACE') === autoWorkspace) delete process.env['MENG_WORKSPACE']
    if (cleanEnv('MENG_DEFAULT_WORKSPACE') === autoWorkspace) delete process.env['MENG_DEFAULT_WORKSPACE']
  }
  if (autoLaunchRoot && cleanEnv('MENG_LAUNCH_ROOT') === autoLaunchRoot) {
    delete process.env['MENG_LAUNCH_ROOT']
  }

  const explicitLaunchRoot = cleanEnv('MENG_LAUNCH_ROOT')
  const dataDir = resolve(
    options.dataDir?.trim()
      || cleanEnv('MENG_DATA_DIR')
      || '.meng',
  )
  // 桌面端的数据目录是 <userData>/data；网页端沿用同一个 userData。
  // 把 launch-root 放在 data 的旁边，避免桌面和网页各有一个“本机电脑”。
  const launchBase = basename(dataDir) === 'data' ? dirname(dataDir) : dataDir
  const launchRoot = resolve(
    options.launchRoot?.trim()
      || explicitLaunchRoot
      || join(launchBase, 'launch-root'),
  )
  process.env['MENG_LAUNCH_ROOT'] = launchRoot
  autoLaunchRoot = explicitLaunchRoot && !options.launchRoot?.trim() ? undefined : launchRoot

  const explicitDefault = cleanEnv('MENG_DEFAULT_WORKSPACE')
  const explicitWorkspace = cleanEnv('MENG_WORKSPACE')
  const explicit = explicitDefault ?? explicitWorkspace
  if (explicit) {
    if (!explicitDefault) process.env['MENG_DEFAULT_WORKSPACE'] = explicit
    if (!explicitWorkspace) process.env['MENG_WORKSPACE'] = explicit
    autoWorkspace = undefined
    return explicit
  }

  mkdirSync(launchRoot, { recursive: true })
  process.env['MENG_DEFAULT_WORKSPACE'] = launchRoot
  process.env['MENG_WORKSPACE'] = launchRoot
  autoWorkspace = launchRoot
  return launchRoot
}
