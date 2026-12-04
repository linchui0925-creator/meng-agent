/**
 * 随手记的存储层：一天一个 markdown 文件，一行一条。
 *
 * 文件长这样（纯文本，任何编辑器都能直接改）：
 *
 *   # 2026-12-04
 *
 *   - 11:09 第一条
 *   - 11:13 第二条
 *     第二条的续行（两个空格缩进，属于同一条）
 *
 * 只解析 `- HH:mm 内容` 这种行；其他行（标题、空行、用户自己加的段落）原样保留。
 * 续行规则是为了让粘贴的多行内容还是"一条"：写进去时每行缩进两个空格，
 * 读出来时再去掉这两个空格，所以来回一趟不丢字。
 */

import { randomUUID } from 'node:crypto'
import { access, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import type { Note } from './types.ts'

export type { Note } from './types.ts'

export const PLUGIN_ID = 'scratchpad'
export const DEFAULT_DAYS = 30
export const MAX_DAYS = 365
export const MAX_NOTE_LENGTH = 4000
export const MAX_QUERY_LENGTH = 200
export const DEFAULT_SEARCH_RESULTS = 50
export const MAX_SEARCH_RESULTS = 200

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const ENTRY_RE = /^- ((?:[01]\d|2[0-3]):[0-5]\d) (.*)$/
const ID_RE = /^(\d{4}-\d{2}-\d{2}):([1-9]\d*)$/
const INDENT = '  '

/** 带行号范围的内部表示，只在读写文件时用，不往外传。 */
interface ParsedNote extends Note {
  start: number
  end: number
}

export interface Store {
  readonly dir: string
  ensureDir(): Promise<void>
  add(text: unknown, now?: Date): Promise<Note>
  /** 最近 days 天，最新在前（日期倒序，同一天内也是倒序）。 */
  list(days?: number): Promise<Note[]>
  /** 全部日期里搜，最新在前。 */
  search(query: unknown, limit?: number): Promise<Note[]>
  /** 某天的全部条目，按时间正序；不给日期就取最近有笔记的一天。 */
  read(date?: string): Promise<{ date: string; notes: Note[] } | null>
  /** 有笔记的日期，最新在前。 */
  dates(): Promise<string[]>
  /** expect 是页面上看到的那段文字，对不上就拒删，免得行号漂移后删错。 */
  remove(id: string, expect?: string): Promise<Note>
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function formatDate(at: Date): string {
  return `${at.getFullYear()}-${pad2(at.getMonth() + 1)}-${pad2(at.getDate())}`
}

export function formatTime(at: Date): string {
  return `${pad2(at.getHours())}:${pad2(at.getMinutes())}`
}

export function isValidDate(date: string): boolean {
  if (!DATE_RE.test(date)) return false
  const [year = 0, month = 0, day = 0] = date.split('-').map(Number)
  const at = new Date(year, month - 1, day)
  return at.getFullYear() === year && at.getMonth() === month - 1 && at.getDate() === day
}

export function normalizeText(raw: unknown): string {
  const source = typeof raw === 'string' ? raw : ''
  const lines = source
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line.trim() !== '')
  const text = lines.join('\n').trim()
  if (!text) throw new Error('内容不能为空')
  if (text.length > MAX_NOTE_LENGTH) throw new Error(`内容太长（最多 ${MAX_NOTE_LENGTH} 个字符）`)
  return text
}

export function normalizeQuery(raw: unknown): string {
  const query = typeof raw === 'string' ? raw.trim() : ''
  if (!query) throw new Error('搜索词不能为空')
  if (query.length > MAX_QUERY_LENGTH) throw new Error(`搜索词太长（最多 ${MAX_QUERY_LENGTH} 个字符）`)
  return query
}

function plain(note: ParsedNote): Note {
  return { id: note.id, date: note.date, time: note.time, text: note.text }
}

function parse(content: string, date: string): ParsedNote[] {
  const lines = content.split('\n')
  const notes: ParsedNote[] = []
  for (let index = 0; index < lines.length; index++) {
    const match = ENTRY_RE.exec(lines[index] ?? '')
    if (!match) continue
    const parts = [match[2] ?? '']
    let end = index
    while (end + 1 < lines.length) {
      const next = lines[end + 1] ?? ''
      if (!next.startsWith(INDENT) || next.trim() === '') break
      parts.push(next.slice(INDENT.length))
      end += 1
    }
    notes.push({ id: `${date}:${index + 1}`, date, time: match[1] ?? '', text: parts.join('\n'), start: index, end })
    index = end
  }
  return notes
}

function serialize(time: string, text: string): string {
  const [first = '', ...rest] = text.split('\n')
  return [`- ${time} ${first}`, ...rest.map((line) => INDENT + line)].join('\n')
}

async function readFileOrNull(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8')
  } catch (reason) {
    if ((reason as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw reason
  }
}

/** 先写临时文件再 rename：中途失败不会留下半截笔记。 */
async function writeAtomic(file: string, content: string): Promise<void> {
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, content, 'utf8')
    await rename(tmp, file)
  } catch (reason) {
    await rm(tmp, { force: true }).catch(() => undefined)
    throw reason
  }
}

async function listDates(dir: string): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(dir)
  } catch (reason) {
    if ((reason as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw reason
  }
  return names
    .filter((name) => name.endsWith('.md'))
    .map((name) => name.slice(0, -'.md'.length))
    .filter(isValidDate)
    .sort()
    .reverse()
}

/**
 * 目录可写吗？目录还不存在就看它最近的存在祖先——能写就等于能建出来。
 * 不创建任何东西：健康检查不该在工作区里留下痕迹。
 */
export async function assertWritable(dir: string): Promise<void> {
  let current = resolve(dir)
  for (;;) {
    try {
      await access(current, constants.R_OK | constants.W_OK)
      return
    } catch (reason) {
      const code = (reason as NodeJS.ErrnoException).code
      if (code !== 'ENOENT') throw new Error(`随手记目录不可用：${current}（${code ?? String(reason)}）`)
      const parent = dirname(current)
      if (parent === current) throw new Error(`随手记目录不存在且无法创建：${dir}`)
      current = parent
    }
  }
}

export function createStore(dataDir: string): Store {
  const dir = join(resolve(dataDir), PLUGIN_ID)
  let queue: Promise<unknown> = Promise.resolve()

  // 读-改-写必须排队：两个页面同时记一条，不排队会互相覆盖。
  function serial<T>(job: () => Promise<T>): Promise<T> {
    const next = queue.then(job, job)
    queue = next.then(() => undefined, () => undefined)
    return next
  }

  return {
    dir,

    async ensureDir() {
      await mkdir(dir, { recursive: true })
      await access(dir, constants.R_OK | constants.W_OK)
    },

    add(text, now = new Date()) {
      const clean = normalizeText(text)
      const date = formatDate(now)
      const time = formatTime(now)
      return serial(async () => {
        const file = join(dir, `${date}.md`)
        const existing = await readFileOrNull(file)
        const head = existing ?? `# ${date}\n\n`
        const body = head.endsWith('\n') ? head : `${head}\n`
        await mkdir(dir, { recursive: true })
        await writeAtomic(file, `${body}${serialize(time, clean)}\n`)
        return { id: `${date}:${body.split('\n').length}`, date, time, text: clean }
      })
    },

    async list(days = DEFAULT_DAYS) {
      const span = Number.isFinite(days) && days >= 1 ? Math.min(Math.floor(days), MAX_DAYS) : DEFAULT_DAYS
      const dates = (await listDates(dir)).slice(0, span)
      const notes: Note[] = []
      for (const date of dates) {
        const content = await readFileOrNull(join(dir, `${date}.md`))
        if (content === null) continue
        notes.push(...parse(content, date).reverse().map(plain))
      }
      return notes
    },

    async search(query, limit = DEFAULT_SEARCH_RESULTS) {
      const needle = normalizeQuery(query).toLowerCase()
      const cap = Number.isFinite(limit) && limit >= 1
        ? Math.min(Math.floor(limit), MAX_SEARCH_RESULTS)
        : DEFAULT_SEARCH_RESULTS
      const found: Note[] = []
      for (const date of await listDates(dir)) {
        const content = await readFileOrNull(join(dir, `${date}.md`))
        if (content === null) continue
        for (const note of parse(content, date).reverse()) {
          if (!note.text.toLowerCase().includes(needle)) continue
          found.push(plain(note))
          if (found.length >= cap) return found
        }
      }
      return found
    },

    async read(date) {
      let target: string | undefined
      if (date === undefined) {
        target = (await listDates(dir))[0]
        if (!target) return null
      } else {
        if (!isValidDate(date)) throw new Error(`日期格式不对：${date}（应为 YYYY-MM-DD）`)
        target = date
      }
      const content = await readFileOrNull(join(dir, `${target}.md`))
      if (content === null) return { date: target, notes: [] }
      return { date: target, notes: parse(content, target).map(plain) }
    },

    dates() {
      return listDates(dir)
    },

    remove(id, expect) {
      const match = ID_RE.exec(id)
      const date = match?.[1] ?? ''
      const line = Number(match?.[2] ?? 0)
      if (!isValidDate(date) || line < 1) throw new Error('条目 id 不合法')
      return serial(async () => {
        const file = join(dir, `${date}.md`)
        const content = await readFileOrNull(file)
        if (content === null) throw new Error('这条随手记已经不在了，请刷新')
        const lines = content.split('\n')
        const note = parse(content, date).find((item) => item.start === line - 1)
        if (!note) throw new Error('这条随手记已经不在了，请刷新')
        if (expect !== undefined && expect !== note.text) throw new Error('这条随手记已经变了，请刷新后重试')

        const rest = [...lines.slice(0, note.start), ...lines.slice(note.end + 1)]
        // 只剩空行和标题就整份删掉，免得留一堆空文件；用户自己写的东西一律保留。
        const keepsUserContent = rest.some((item) => item.trim() !== '' && !item.startsWith('#'))
        if (keepsUserContent) await writeAtomic(file, rest.join('\n'))
        else await rm(file, { force: true })
        return plain(note)
      })
    },
  }
}
