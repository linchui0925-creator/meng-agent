import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * 插件数据目录。
 * 永远不要写插件包目录 —— 升级会把整个包换掉, 写进去的数据一起没了。
 * 不需要持久化就删掉这个文件和 index.ts 里的 store。
 */
export function dataDir(config: Record<string, unknown>): string {
  const root = typeof config.dir === 'string' && config.dir ? config.dir : process.env['MENG_DATA_DIR'] ?? '.meng'
  return join(root, '{{id}}')
}

export interface JsonStore<T> {
  read(): T
  write(next: T): T
  update(mutate: (current: T) => T): T
}

/**
 * 一个文件一份 JSON。读不到或内容坏掉时回退到 fallback, 不抛 ——
 * 首次启动本来就没有文件, 不该因为"还没有数据"而失败。
 */
export function createJsonStore<T>(dir: string, file: string, fallback: () => T): JsonStore<T> {
  const path = join(dir, file)

  function read(): T {
    try {
      return JSON.parse(readFileSync(path, 'utf8')) as T
    } catch {
      return fallback()
    }
  }

  function write(next: T): T {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`)
    return next
  }

  return { read, write, update: (mutate) => write(mutate(read())) }
}
