import type { ActionKind } from '@personal-agent/protocol'
import { basename, lex, parseGit, simplify, unwrap, type Tok } from './shell.js'

export interface Classification {
  external: boolean
  kind: ActionKind | null
  summary: string
}

export interface ClassifyOptions {
  /** 额外算作对外写动作的命令（来自 config.yaml 的 writeCommandPatterns） */
  writeCommandPatterns?: RegExp[]
}

// —— MCP 与浏览器：默认算写，只有明确只读的放行 ——
const READ_WORDS = new Set([
  'get', 'list', 'read', 'search', 'query', 'find', 'fetch', 'view', 'describe', 'show', 'count', 'check', 'preview',
  'index', 'lookup', 'resolve', 'export', 'summary', 'info', 'detail', 'details', 'history', 'status', 'snapshot',
  'context', 'outline', 'timeline', 'whoami', 'me', 'diff', 'profile', 'guide', 'explore', 'inspect',
])
const WRITE_WORDS = new Set([
  'send', 'create', 'update', 'delete', 'del', 'post', 'add', 'remove', 'complete', 'publish', 'submit', 'save', 'upload',
  'approve', 'reject', 'transition', 'reply', 'comment', 'confirm', 'deploy', 'bind', 'unbind', 'import', 'apply', 'call',
  'run', 'cancel', 'set', 'enable', 'disable', 'translate', 'schedule', 'write', 'edit', 'patch', 'put', 'move', 'rename',
  'merge', 'close', 'navigate', 'batch', 'click', 'type', 'press', 'fill', 'drop', 'revoke', 'regenerate', 'grant',
  'certify', 'uncertify', 'share', 'unshare', 'pin', 'unpin', 'react', 'upsert', 'retry', 'execute', 'trigger', 'invite',
])
const COMPUTER_READ_ACTIONS = new Set(['screenshot', 'zoom', 'wait'])

export function nameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_\-.]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean)
}

function isMcpRead(name: string): boolean {
  const words = nameWords(name)
  return words.some((w) => READ_WORDS.has(w)) && !words.some((w) => WRITE_WORDS.has(w))
}

// —— Bash ——
const GH_WRITE: Record<string, Set<string>> = {
  pr: new Set(['create', 'merge', 'comment', 'edit', 'close', 'review', 'ready', 'reopen', 'lock', 'unlock']),
  issue: new Set(['create', 'comment', 'edit', 'close', 'reopen', 'delete', 'transfer', 'lock', 'unlock', 'pin', 'unpin']),
  release: new Set(['create', 'delete', 'edit', 'upload', 'delete-asset']),
  repo: new Set(['create', 'delete', 'edit', 'rename', 'archive', 'unarchive', 'fork', 'sync']),
  workflow: new Set(['run', 'enable', 'disable']),
  run: new Set(['rerun', 'cancel', 'delete']),
  secret: new Set(['set', 'delete', 'remove']),
  variable: new Set(['set', 'delete']),
  label: new Set(['create', 'edit', 'delete']),
  gist: new Set(['create', 'edit', 'delete']),
}
const GLAB_WRITE: Record<string, Set<string>> = {
  mr: new Set(['create', 'merge', 'note', 'update', 'approve', 'close', 'reopen', 'revoke']),
  issue: new Set(['create', 'note', 'update', 'close', 'reopen', 'delete']),
  release: new Set(['create', 'delete', 'upload']),
  ci: new Set(['run', 'retry', 'cancel', 'delete']),
}

function apiIsWrite(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    const method = a === '-X' || a === '--method' ? args[i + 1] : a.startsWith('--method=') ? a.slice(9) : a.startsWith('-X') && a.length > 2 ? a.slice(2) : null
    if (method && method.toUpperCase() !== 'GET') return true
    if (['-f', '-F', '--field', '--raw-field', '--input'].includes(a) || /^--(raw-)?field=/.test(a)) return true
  }
  return false
}

function curlIsWrite(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a.startsWith('--')) {
      if (/^--(data|form|json|upload-file)/.test(a)) return true
      if (a === '--request' && (args[i + 1] ?? '').toUpperCase() !== 'GET') return true
      if (a.startsWith('--request=') && a.slice(10).toUpperCase() !== 'GET') return true
      continue
    }
    if (/^-[A-Za-z]+/.test(a)) {
      const flags = a.slice(1)
      const x = flags.indexOf('X')
      if (x >= 0) {
        const method = flags.slice(x + 1) || args[i + 1] || ''
        if (method.toUpperCase() !== 'GET') return true
      }
      if (/[dFT]/.test(x >= 0 ? flags.slice(0, x) : flags)) return true
    }
  }
  return false
}

const SLACKCTL_WRITE: Record<string, Set<string>> = {
  message: new Set(['send', 'edit', 'delete', 'react']),
  file: new Set(['upload', 'delete']),
  channel: new Set(['new', 'invite', 'mark']),
}
export function isSlackctlWrite(group?: string, action?: string): boolean {
  return Boolean(group && action && SLACKCTL_WRITE[group]?.has(action))
}

/** meegle <域> <动作>：动作里带写的词就算写，例如 comment add、workflow transition、workitem update */
export function isMeegleWrite(values: string[]): boolean {
  const at = values.findIndex((v) => basename(v) === 'meegle')
  if (at < 0) return false
  const [group, action] = values.slice(at + 1).filter((v) => !v.startsWith('-'))
  return group !== 'inspect' && nameWords(action ?? '').some((w) => WRITE_WORDS.has(w))
}

/** gws（Google Workspace CLI）：方法名在服务、资源之后、第一个 -- 参数之前；只认得出的读方法放行，其余都算对外写 */
const GWS_READ = /^(list|get|query|instances|export|\+agenda|\+triage|\+read)$|^(list|get|batchGet)[A-Z]/
export function isGwsWrite(args: string[]): boolean {
  const positional: string[] = []
  for (const v of args) {
    if (v.startsWith('--') || (v.startsWith('-') && v !== '-')) break
    positional.push(v)
  }
  const [service] = positional
  if (!service || ['schema', 'auth', 'help', '--help', '-h'].includes(service)) return false
  if (positional.length < 2) return false
  return !GWS_READ.test(positional[positional.length - 1])
}

/** 这条简单命令是否对外写。unknownArgs 表示 xargs 会追加看不到的参数。 */
export function isWriteWords(words: Tok[], raw: string, opts: ClassifyOptions): boolean {
  const values = words.map((t) => t.value)
  if (opts.writeCommandPatterns?.some((re) => re.test(raw))) return true
  const git = parseGit(words)
  if (git?.sub === 'push') return true
  const at = (name: string) => values.findIndex((v) => basename(v) === name)
  const gh = at('gh')
  if (gh >= 0) {
    const [a, b] = [values[gh + 1], values[gh + 2]]
    if (a === 'api') return apiIsWrite(values.slice(gh + 2))
    if (a && b && GH_WRITE[a]?.has(b)) return true
  }
  const glab = at('glab')
  if (glab >= 0) {
    const [a, b] = [values[glab + 1], values[glab + 2]]
    if (a === 'api') return apiIsWrite(values.slice(glab + 2))
    if (a && b && GLAB_WRITE[a]?.has(b)) return true
  }
  const curl = at('curl')
  if (curl >= 0 && curlIsWrite(values.slice(curl + 1))) return true
  const wget = at('wget')
  if (wget >= 0 && values.slice(wget + 1).some((v) => /^--(post-data|post-file|body-data|body-file)/.test(v) || (/^--method=/.test(v) && !/=GET$/i.test(v)))) return true
  for (const pm of ['npm', 'pnpm', 'yarn']) {
    const p = at(pm)
    if (p >= 0 && ['publish', 'unpublish', 'deprecate', 'owner', 'dist-tag'].includes(values[p + 1] ?? '')) return true
  }
  if (['scp', 'ssh', 'sftp'].some((c) => at(c) === 0)) return true
  const sctl = at('slackctl')
  if (sctl >= 0 && isSlackctlWrite(values[sctl + 1], values[sctl + 2])) return true
  const gws = at('gws')
  if (gws >= 0 && isGwsWrite(values.slice(gws + 1))) return true
  if (at('rsync') === 0 && values.slice(1).some((v) => /^[^/\s-][^/\s]*:/.test(v))) return true
  return false
}

/** 递归展开后，返回所有对外写的简单命令原文。 */
export function bashWrites(command: string, opts: ClassifyOptions, depth = 0): string[] {
  if (depth > 5) return []
  const out: string[] = []
  for (const seg of lex(command)) {
    const { words } = simplify(seg.tokens)
    const inner = unwrap(words)
    if (inner?.kind === 'script') {
      out.push(...bashWrites(inner.script, opts, depth + 1))
      continue
    }
    const target = inner?.kind === 'xargs' ? inner.words : words
    if (isWriteWords(target, seg.raw, opts)) out.push(seg.raw)
  }
  return out
}

function summarize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 120)
}

export function classify(tool: string, input: unknown, opts: ClassifyOptions = {}): Classification {
  const obj = (input ?? {}) as Record<string, unknown>
  if (tool === 'Bash') {
    const command = typeof obj.command === 'string' ? obj.command : ''
    const writes = bashWrites(command, opts)
    const external = writes.length > 0
    return { external, kind: external ? 'bash' : null, summary: summarize(external ? writes.join(' && ') : command) }
  }
  if (tool.startsWith('mcp__')) {
    const name = tool.split('__').at(-1) ?? ''
    const summary = summarize(JSON.stringify(obj))
    if (tool.startsWith('mcp__claude-in-chrome__')) {
      const external = name === 'computer' ? !COMPUTER_READ_ACTIONS.has(String(obj.action ?? '')) : !isMcpRead(name)
      return { external, kind: external ? 'browser' : null, summary }
    }
    const external = !isMcpRead(name)
    return { external, kind: external ? 'mcp' : null, summary }
  }
  return { external: false, kind: null, summary: summarize(JSON.stringify(obj)) }
}
