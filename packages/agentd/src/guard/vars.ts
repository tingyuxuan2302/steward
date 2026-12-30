// 推送参数里的变量：只认同一条命令里能看清的赋值，看不清的一律当不确定。
// 目标分支要能展开成字面值；推送来源要确认是提交号（值以 + 开头等于 force push），
// 而且保证非空（空来源 `:分支` 等于删除远端分支）。
import { basename, lex, parseGit, simplify, type Seg, type Tok } from './shell.js'

type Value = { kind: 'literal'; text: string } | { kind: 'commit' } | { kind: 'unknown' }

export interface Vars {
  segs: Seg[]
  /** 每个变量在整条命令里的所有赋值，不分先后都要过关（条件分支、循环里的也算） */
  assigned: Map<string, { at: number; value: Value }[]>
  /** 被 read、for、export 之类碰过，值看不清 */
  tainted: Set<string>
  /** 有 eval / source，所有变量都看不清 */
  opaque: boolean
}

const LITERAL = /^[A-Za-z0-9_./][A-Za-z0-9_./@-]*$/
const VAR = String.raw`\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)(:\?[^}]*)?\})`

/** `$(git commit-tree …)` / `$(git rev-parse …)`：成功时输出一定是提交号 */
function printsCommit(script: string): boolean {
  const segs = lex(script)
  if (segs.length !== 1 || segs[0].op !== '') return false
  // 输出被重定向走，变量就是空的
  if (segs[0].tokens.some((t) => /^(1|&)?>/.test(t.value))) return false
  const { assigns, words } = simplify(segs[0].tokens)
  if (assigns.length || !words.length || words[0].dynamic || basename(words[0].value) !== 'git') return false
  const git = parseGit(words)
  if (git?.sub === 'commit-tree') return true
  if (git?.sub !== 'rev-parse') return false
  const opts = git.args.filter((t) => t.value.startsWith('-'))
  if (opts.some((t) => t.dynamic || !/^(--verify|--quiet|-q|--short(=\d+)?|--end-of-options)$/.test(t.value))) return false
  // 不带 --verify 时，解析不了的参数会原样输出
  if (opts.some((t) => t.value === '--verify')) return true
  return git.args.every((t) => !t.dynamic && !t.value.startsWith('+'))
}

function valueOf(text: string, dynamic: boolean): Value {
  if (!dynamic) return LITERAL.test(text) ? { kind: 'literal', text } : { kind: 'unknown' }
  const sub = text.match(/^\$\(([\s\S]*)\)$/)
  return sub && printsCommit(sub[1]) ? { kind: 'commit' } : { kind: 'unknown' }
}

export function collectVars(segs: Seg[], opaque = false): Vars {
  const vars: Vars = { segs, assigned: new Map(), tainted: new Set(), opaque }
  segs.forEach((seg, at) => {
    const { assigns, words } = simplify(seg.tokens)
    for (const a of assigns) {
      const eq = a.value.indexOf('=')
      const name = a.value.slice(0, eq)
      // `B=x cmd` 只对 cmd 生效，后面的 $B 不是它
      if (words.length) vars.tainted.add(name)
      else vars.assigned.set(name, [...(vars.assigned.get(name) ?? []), { at, value: valueOf(a.value.slice(eq + 1), a.dynamic) }])
    }
    if (words.length && ['eval', 'source', '.'].includes(words[0].value)) vars.opaque = true
    for (const w of words) {
      const name = w.value.match(/^([A-Za-z_]\w*)(?![\w./-])/)?.[1]
      if (name) vars.tainted.add(name)
    }
  })
  return vars
}

/** 到第 at 条命令时变量的所有可能值；看不清返回 null */
function valuesOf(vars: Vars, name: string, at: number): Value[] | null {
  const list = vars.assigned.get(name)
  if (vars.opaque || vars.tainted.has(name) || !list?.some((a) => a.at < at)) return null
  return list.some((a) => a.value.kind === 'unknown') ? null : list.map((a) => a.value)
}

/** 最近一次赋值失败（或没执行到）时，第 at 条命令一定不会执行：中间全用 && 连着 */
function assignedForSure(vars: Vars, name: string, at: number): boolean {
  const last = vars.assigned.get(name)?.filter((a) => a.at < at).at(-1)
  if (!last) return false
  const seg = vars.segs[last.at]
  // 单独一个赋值才由它决定退出码；`x || A=…`、`x | A=…` 里的可能没生效
  if (seg.tokens.length !== 1 || seg.op.includes('|')) return false
  if (vars.segs[last.at + 1].op !== '&&') return false
  return vars.segs.slice(last.at + 1, at + 1).every((s) => s.op === '&&' || s.op === '|')
}

/** 把变量展开成所有可能的字面值；有看不清的返回 null */
function expand(text: string, vars: Vars, at: number): string[] | null {
  const m = text.match(new RegExp(VAR))
  if (!m) return /[$`]/.test(text) ? null : [text]
  const values = valuesOf(vars, m[1] ?? m[2], at)
  const before = text.slice(0, m.index)
  if (!values || /[$`]/.test(before)) return null
  const rest = expand(text.slice(m.index! + m[0].length), vars, at)
  if (!rest) return null
  const out: string[] = []
  for (const v of values) {
    if (v.kind !== 'literal') return null
    for (const r of rest) out.push(before + v.text + r)
  }
  return out
}

export interface Refspecs {
  /** 所有可能的 refspec，目标分支都是字面值；看不清为 null */
  specs: string[] | null
  /** 来源确认是提交号或分支名，且不会为空 */
  sourceOk: boolean
}

/** 解析一个 refspec 词；at 是 push 在命令里排第几条 */
export function resolveRefspec(tok: Tok, vars: Vars, at: number): Refspecs {
  if (!tok.dynamic) return { specs: [tok.value], sourceOk: true }
  const src = tok.value.match(new RegExp(`^${VAR}(?=:|$)`))
  if (src) {
    const name = src[1] ?? src[2]
    const sourceOk = !!valuesOf(vars, name, at) && (!!src[3] || assignedForSure(vars, name, at))
    const rest = tok.value.slice(src[0].length)
    // 只写了 $B：来源和目标是同一个分支
    if (!rest) return { specs: expand(src[0], vars, at), sourceOk }
    const dst = expand(rest.slice(1), vars, at)
    return { specs: dst && dst.map((d) => `src:${d}`), sourceOk }
  }
  // 来源是 `$(cat f)` 之类：反正不放行，目标写明了就说清是来源的问题
  const colon = tok.value.lastIndexOf(':')
  if (/[$`]/.test(tok.value.slice(0, Math.max(colon, 0)))) {
    const dst = expand(tok.value.slice(colon + 1), vars, at)
    return { specs: dst && dst.map((d) => `src:${d}`), sourceOk: false }
  }
  return { specs: expand(tok.value, vars, at), sourceOk: true }
}
