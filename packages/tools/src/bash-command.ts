/**
 * Classify shell commands that are safe to treat as research/inspection.
 *
 * Tool registration has one `mutates` flag per tool. `bash` must stay mutating
 * because it can run anything, but most real research uses read-only commands.
 * This classifier gives the loop and runtime projection a shared, conservative
 * answer without pretending all bash calls are safe.
 */

const SIMPLE_READ_COMMANDS = new Set([
  'cd', 'pwd', 'ls', 'find', 'rg', 'grep', 'egrep', 'fgrep',
  'cat', 'head', 'tail', 'wc', 'stat', 'file', 'tree', 'sed',
  'sort', 'uniq', 'cut', 'tr', 'nl', 'basename', 'dirname', 'realpath',
  'readlink', 'which', 'type', 'test', '[', 'true', 'false', 'echo', 'printf',
  'jq', 'diff', 'cmp', 'md5', 'md5sum', 'shasum', 'sha256sum', 'git',
])

const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'grep', 'blame', 'describe',
  'rev-parse', 'rev-list', 'ls-files', 'ls-tree', 'cat-file', 'show-ref',
  'remote', 'worktree',
])

const GIT_OPTIONS_WITH_VALUE = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path',
])

const UNSAFE_FIND_TOKENS = new Set([
  '-exec', '-execdir', '-ok', '-okdir', '-delete',
  '-fprint', '-fprint0', '-fprintf', '-fls',
])

const UNSAFE_OUTPUT_OPTIONS = new Set([
  '-o', '--output', '--output-file', '-i', '--in-place',
])

export function isReadOnlyBashCommand(command: string): boolean {
  const text = command.trim()
  if (!text) return false
  if (hasUnsafeShellSyntax(text)) return false
  const segments = splitShellSegments(text)
  if (!segments || segments.length === 0) return false
  return segments.every((segment) => isReadOnlySegment(segment))
}

function isReadOnlySegment(raw: string): boolean {
  const tokens = shellWords(raw)
  if (!tokens || tokens.length === 0) return false
  const command = basename(tokens[0]!)
  if (!SIMPLE_READ_COMMANDS.has(command)) return false

  if (command === 'find' && tokens.some((token) => UNSAFE_FIND_TOKENS.has(token))) return false
  if (command === 'sed' && tokens.some((token) => token === '-i' || token.startsWith('-i') || token === '--in-place' || token.startsWith('--in-place='))) return false
  if (command === 'rg' && tokens.some((token) => token === '--pre' || token.startsWith('--pre=') || token === '--pre-glob' || token.startsWith('--pre-glob='))) return false
  if ((command === 'sort' || command === 'jq') && tokens.some((token) => UNSAFE_OUTPUT_OPTIONS.has(token) || token.startsWith('--output='))) return false
  if (command === 'git') return isReadOnlyGit(tokens.slice(1))
  return true
}

function isReadOnlyGit(tokens: readonly string[]): boolean {
  let index = 0
  while (index < tokens.length) {
    const token = tokens[index]!
    if (GIT_OPTIONS_WITH_VALUE.has(token)) {
      index += 2
      continue
    }
    if (token === '--no-pager' || token === '--paginate' || token.startsWith('--no-pager=')) {
      index += 1
      continue
    }
    if (token.startsWith('-')) return false
    break
  }
  const subcommand = tokens[index]
  if (!subcommand || !READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) return false
  if (tokens.some((token) => token === '--output' || token.startsWith('--output='))) return false
  const args = tokens.slice(index + 1)
  if (subcommand === 'remote') {
    const action = args.find((token) => !token.startsWith('-'))
    return action === undefined || action === 'show'
  }
  if (subcommand === 'worktree') {
    const action = args.find((token) => !token.startsWith('-'))
    return action === undefined || action === 'list'
  }
  return true
}

function basename(value: string): string {
  const clean = value.replace(/^['"]|['"]$/g, '')
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  return (slash >= 0 ? clean.slice(slash + 1) : clean).toLowerCase()
}

function hasUnsafeShellSyntax(command: string): boolean {
  let quote: "'" | '"' | undefined
  let escaped = false
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!
    if (escaped) {
      escaped = false
      continue
    }
    if (char === '\\') {
      escaped = true
      continue
    }
    if (quote) {
      if (char === quote) quote = undefined
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === '`' || char === '>') return true
    if (char === '<') {
      // `2<&1` is a descriptor duplication, not a file read, but rejecting it
      // keeps the classifier simple and conservative.
      return true
    }
    if (char === '(' || char === ')') return true
    if (char === '$' && command[i + 1] === '(') return true
    if (char === '&') {
      if (command[i + 1] === '&') {
        i += 1
        continue
      }
      return true
    }
  }
  return false
}

function splitShellSegments(command: string): string[] | undefined {
  const parts: string[] = []
  let current = ''
  let quote: "'" | '"' | undefined
  let escaped = false
  for (let i = 0; i < command.length; i++) {
    const char = command[i]!
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (char === '\\') {
      current += char
      escaped = true
      continue
    }
    if (quote) {
      current += char
      if (char === quote) quote = undefined
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      current += char
      continue
    }
    if (char === ';' || char === '\n') {
      if (!pushSegment(parts, current)) return undefined
      current = ''
      continue
    }
    if (char === '&' && command[i + 1] === '&') {
      if (!pushSegment(parts, current)) return undefined
      current = ''
      i += 1
      continue
    }
    if (char === '|') {
      if (!pushSegment(parts, current)) return undefined
      current = ''
      if (command[i + 1] === '|') i += 1
      continue
    }
    current += char
  }
  if (quote || escaped) return undefined
  if (!pushSegment(parts, current)) return undefined
  return parts
}

function pushSegment(parts: string[], segment: string): boolean {
  const trimmed = segment.trim()
  if (trimmed) parts.push(trimmed)
  return true
}

function shellWords(segment: string): string[] | undefined {
  const words: string[] = []
  let current = ''
  let quote: "'" | '"' | undefined
  let escaped = false
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i]!
    if (escaped) {
      current += char
      escaped = false
      continue
    }
    if (char === '\\') {
      escaped = true
      continue
    }
    if (quote) {
      if (char === quote) quote = undefined
      else current += char
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) {
        words.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (quote || escaped) return undefined
  if (current) words.push(current)
  return words
}
