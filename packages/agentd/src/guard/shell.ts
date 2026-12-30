// 足够判断「这条命令会不会推送 / 写外部系统」的 shell 词法分析。不求完整，求保守：
// 看不懂的地方（变量、命令替换）标成 dynamic，交给上层按「无法确定」处理。

export interface Tok {
  /** 去掉引号后的字面值 */
  value: string
  /** 含未展开的变量、命令替换或反引号 */
  dynamic: boolean
}

export interface Seg {
  raw: string
  tokens: Tok[]
  /** 和上一条命令之间的分隔符（&&、||、|、; 等，&& 后换行算 &&），第一条为空 */
  op: string
}

const SEP_CHARS = new Set([';', '\n', '|', '&', '(', ')'])

/** 把命令按 ; && || | & 换行 和子 shell 括号拆成简单命令，并切出词。 */
export function lex(input: string): Seg[] {
  const cmd = input.replace(/\\\r?\n/g, ' ')
  const segs: Seg[] = []
  let tokens: Tok[] = []
  let segStart = 0
  let op = ''
  let value = ''
  let dynamic = false
  let inToken = false

  const endToken = () => {
    if (inToken) tokens.push({ value, dynamic })
    value = ''
    dynamic = false
    inToken = false
  }
  const endSeg = (end: number) => {
    endToken()
    const raw = cmd.slice(segStart, end).trim()
    if (tokens.length) {
      segs.push({ raw, tokens, op: op.replace(/^(&&|\|\|?)\n+$/, '$1') })
      op = ''
    }
    tokens = []
  }

  /** 从 i（指向开括号后）读到配对的右括号，返回右括号下标。 */
  const skipParens = (i: number): number => {
    let depth = 1
    for (; i < cmd.length; i++) {
      if (cmd[i] === '(') depth++
      else if (cmd[i] === ')' && --depth === 0) return i
    }
    return cmd.length - 1
  }

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (ch === "'") {
      const end = cmd.indexOf("'", i + 1)
      const stop = end < 0 ? cmd.length : end
      value += cmd.slice(i + 1, stop)
      inToken = true
      i = stop
      continue
    }
    if (ch === '"') {
      inToken = true
      for (i++; i < cmd.length && cmd[i] !== '"'; i++) {
        if (cmd[i] === '\\' && i + 1 < cmd.length) {
          value += cmd[++i]
        } else if (cmd[i] === '$' && cmd[i + 1] === '(') {
          const close = skipParens(i + 2)
          value += cmd.slice(i, close + 1)
          dynamic = true
          i = close
        } else if (cmd[i] === '`' || (cmd[i] === '$' && /[A-Za-z_{0-9@*#?!$-]/.test(cmd[i + 1] ?? ''))) {
          value += cmd[i]
          dynamic = true
        } else value += cmd[i]
      }
      continue
    }
    if (ch === '\\') {
      value += cmd[i + 1] ?? ''
      inToken = true
      i++
      continue
    }
    if (ch === '$' && cmd[i + 1] === '(') {
      const close = skipParens(i + 2)
      value += cmd.slice(i, close + 1)
      dynamic = true
      inToken = true
      i = close
      continue
    }
    if (ch === '`') {
      const end = cmd.indexOf('`', i + 1)
      const stop = end < 0 ? cmd.length : end
      value += cmd.slice(i, stop + 1)
      dynamic = true
      inToken = true
      i = stop
      continue
    }
    if (ch === '$' && /[A-Za-z_{0-9@*#?!$-]/.test(cmd[i + 1] ?? '')) {
      value += ch
      dynamic = true
      inToken = true
      continue
    }
    if (ch === '&' && (cmd[i + 1] === '>' || cmd[i - 1] === '>')) {
      // &> 与 >& 属于重定向，不是后台运行
      value += ch
      inToken = true
      continue
    }
    if (SEP_CHARS.has(ch)) {
      endSeg(i)
      op += ch
      segStart = i + 1
      continue
    }
    if (/\s/.test(ch)) {
      endToken()
      continue
    }
    value += ch
    inToken = true
  }
  endSeg(cmd.length)
  return segs
}

const REDIRECT = /^\d*(>>?|<<?<?|&>>?|>&)/
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/

/** 去掉重定向、花括号、取反符，拆出前置的环境变量赋值。 */
export function simplify(tokens: Tok[]): { assigns: Tok[]; words: Tok[] } {
  const words: Tok[] = []
  for (let i = 0; i < tokens.length; i++) {
    const v = tokens[i].value
    if (['{', '}', '!'].includes(v)) continue
    if (REDIRECT.test(v)) {
      if (/^\d*(>>?|<<?<?|&>>?|>&)$/.test(v)) i++ // 目标在下一个词
      continue
    }
    words.push(tokens[i])
  }
  const assigns: Tok[] = []
  while (words.length && ASSIGN.test(words[0].value)) assigns.push(words.shift()!)
  return { assigns, words }
}

export const basename = (p: string) => p.slice(p.lastIndexOf('/') + 1)

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh'])
const XARGS_OPTS_WITH_VALUE = new Set(['-n', '-I', '-L', '-P', '-E', '-d', '-s', '-a', '-R', '-S', '-J'])

export type Unwrapped = { kind: 'script'; script: string } | { kind: 'xargs'; words: Tok[] } | null

/** 识别 `bash -c '...'`、`eval ...`、`xargs cmd`，返回被包住的命令。 */
export function unwrap(words: Tok[]): Unwrapped {
  if (!words.length) return null
  const head = basename(words[0].value)
  if (SHELLS.has(head)) {
    const at = words.findIndex((t, i) => i > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t.value))
    if (at > 0 && words[at + 1]) return { kind: 'script', script: words[at + 1].value }
    return null
  }
  if (head === 'eval') return { kind: 'script', script: words.slice(1).map((t) => t.value).join(' ') }
  if (head === 'xargs') {
    let i = 1
    while (i < words.length && words[i].value.startsWith('-')) i += XARGS_OPTS_WITH_VALUE.has(words[i].value) ? 2 : 1
    return { kind: 'xargs', words: words.slice(i) }
  }
  return null
}

export interface ParsedGit {
  /** 依次出现的 -C 目录 */
  dirs: Tok[]
  /** -c 设置的配置键（小写） */
  configKeys: string[]
  /** 用 --git-dir / --work-tree 指定了仓库 */
  gitDirSet: boolean
  sub: string | null
  args: Tok[]
}

/** 在词里找 git（任意位置、任意路径），解析全局选项与子命令。 */
export function parseGit(words: Tok[]): ParsedGit | null {
  const at = words.findIndex((t) => !t.dynamic && basename(t.value) === 'git')
  if (at < 0) return null
  const g: ParsedGit = { dirs: [], configKeys: [], gitDirSet: false, sub: null, args: [] }
  let i = at + 1
  while (i < words.length) {
    const v = words[i].value
    if (v === '-C') {
      if (words[i + 1]) g.dirs.push(words[i + 1])
      i += 2
    } else if (v === '-c') {
      g.configKeys.push((words[i + 1]?.value ?? '').split('=')[0].toLowerCase())
      i += 2
    } else if (v.startsWith('--git-dir') || v.startsWith('--work-tree')) {
      g.gitDirSet = true
      i += v.includes('=') ? 1 : 2
    } else if (v === '--namespace' || v === '--exec-path' || v === '--config-env') {
      if (v === '--config-env') g.configKeys.push((words[i + 1]?.value ?? '').split('=')[0].toLowerCase())
      i += 2
    } else if (v.startsWith('-')) {
      if (v.startsWith('--config-env=')) g.configKeys.push(v.slice('--config-env='.length).split('=')[0].toLowerCase())
      i++
    } else {
      g.sub = v
      g.args = words.slice(i + 1)
      break
    }
  }
  return g
}
