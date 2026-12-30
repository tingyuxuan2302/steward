// 终端里的网址：Terminal 组件只管画字、不认链接，也不告诉外面滚到了哪儿，这里按行列把鼠标落点换成网址。

/** 链接在屏上占的一段：第 row 行（含回滚区，从 0 数）的 [from, to) 列 */
export interface LinkSpan {
  row: number
  from: number
  to: number
}
export interface TerminalLink {
  url: string
  /** 太长折了行就不止一段 */
  spans: LinkSpan[]
}

const URL_RE = /https?:\/\/[\w\-.~:/?#[\]@!$&'()*+,;=%]+/g
/** 折行最多往上、往下各接几行 */
const WRAP_MAX = 20

/** 一个字占几列：中日韩文字、全角符号、emoji 占两列，组合符不占 */
function charWidth(ch: string): number {
  if (/^[\p{Mn}\p{Me}\p{Cf}]$/u.test(ch)) return 0
  const c = ch.codePointAt(0)!
  const wide =
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0x303e) ||
    (c >= 0x3041 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe6f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x20000 && c <= 0x3fffd) ||
    /^\p{Emoji_Presentation}$/u.test(ch)
  return wide ? 2 : 1
}

export function textWidth(s: string): number {
  let n = 0
  for (const ch of s) n += charWidth(ch)
  return n
}

/** 去掉粘在网址后面的标点；右括号只在没有左括号配对时去掉 */
export function trimUrl(url: string): string {
  let u = url
  for (;;) {
    const last = u[u.length - 1]
    if (/[.,;:!?']/.test(last)) u = u.slice(0, -1)
    else if ((last === ')' && u.split(')').length > u.split('(').length) || (last === ']' && u.split(']').length > u.split('[').length)) u = u.slice(0, -1)
    else return u
  }
}

/**
 * 第 row 行第 col 列上的网址，没有就是 null。写满整行的和下一行接起来看。
 * widths：终端用过的列数。变宽后旧内容不会重新排，仍按当时的列数折着
 */
export function linkAt(lines: readonly string[], row: number, col: number, widths: ReadonlySet<number>): TerminalLink | null {
  if (row < 0 || row >= lines.length || col < 0) return null
  const full = (r: number) => widths.has(textWidth(lines[r]))
  let first = row
  while (first > 0 && row - first < WRAP_MAX && full(first - 1)) first--
  let last = row
  while (last < lines.length - 1 && last - row < WRAP_MAX && full(last)) last++

  const joined = lines.slice(first, last + 1).join('')
  for (const m of joined.matchAll(URL_RE)) {
    const url = trimUrl(m[0])
    if (!/^https?:\/\/[^/]/.test(url)) continue
    const start = m.index!
    const end = start + url.length
    const spans: LinkSpan[] = []
    let at = 0
    for (let r = first; r <= last; r++) {
      const line = lines[r]
      const a = Math.max(start - at, 0)
      const b = Math.min(end - at, line.length)
      if (a < b) spans.push({ row: r, from: textWidth(line.slice(0, a)), to: textWidth(line.slice(0, b)) })
      at += line.length
    }
    if (spans.some((s) => s.row === row && col >= s.from && col < s.to)) return { url, spans }
  }
  return null
}

/**
 * 推算终端滚到了哪儿。组件不报滚动位置，只能从滚轮算：
 * 鼠标滚轮按格走、算得准；触控板松手后的惯性由系统接管、算不准，
 * 往回滚过以后就当位置不明（offset 返回 null，不认链接，免得点开别的网址），直到确定回到了底部。
 */
export function createScrollTracker(lineHeight: number) {
  /** null：贴着底，跟着新输出走；否则是内容顶边以上滚出去多少 */
  let offset: number | null = null
  let exact = true
  /** 离开底部最远多少；到底之后又往下滚了多少 */
  let peak = 0
  let surplus = 0
  const end = () => {
    offset = null
    exact = true
    peak = 0
    surplus = 0
  }
  return {
    /** 清屏、敲字：组件会回到底部 */
    end,
    /** delta 往下为正（点）；precise 是触控板 */
    wheel(delta: number, precise: boolean, lines: number, height: number) {
      const max = Math.max(lines * lineHeight - height, 0)
      const from = offset ?? max
      if (max === 0 || (offset === null && delta >= 0)) return
      if (precise) exact = false
      const to = from + delta
      offset = Math.min(Math.max(to, 0), max)
      peak = Math.max(peak, max - offset)
      surplus = to >= max ? surplus + (to - max) : 0
      if (offset >= max && (exact || surplus >= lineHeight * 3 + peak / 4)) end()
    },
    /** 内容往上滚出去多少（点）；贴底且内容没占满时是负的；位置不明时 null */
    offset(lines: number, height: number): number | null {
      if (offset === null) return lines * lineHeight - height
      return exact ? offset : null
    },
  }
}
