// 对话、卡片、结果里的文字：网址和「MR !1915」这种编号都变成可点的链接。
import { trimUrl } from './terminal-links'

/** MR 编号 → 网址；不知道是哪个仓库的就是 null，照旧显示成普通文字 */
export type MrUrl = (iid: number) => string | null

/** 网址到空白、引号、尖括号、Markdown 记号或中文 / 全角字符为止 */
const URL = 'https?:\\/\\/[^\\s<>"\'`|*\\u3000-\\u303f\\u4e00-\\u9fff\\uff00-\\uffef]+'
/** 带「MR」的几位都认；光一个 !N 至少三位，免得把「注意!3 个」当成编号。前面粘着别的仓库名（group/proj!12）的不认 */
const MR = '\\bMR\\s*!\\d+(?!\\w)|(?<![\\w/!\\\\])!\\d{3,}(?!\\w)'
const PLAIN_RE = new RegExp(`${URL}|${MR}`, 'g')
/** 前三种原样跳过：行内代码、已写好的链接 / 图片、尖括号里的网址或标签 */
const MD_RE = new RegExp(
  '(?<code>(?<tick>`+)(?!`).*?(?<!`)\\k<tick>(?!`))' +
    '|!?\\[(?:[^\\[\\]]|\\[[^\\]]*\\])*\\]\\((?:[^()]|\\([^)]*\\))*\\)' +
    '|<\\/?[a-zA-Z][^>]*>' +
    `|${URL}|${MR}`,
  'g',
)

export interface LinkPart {
  text: string
  url: string | null
}

/** 纯文字切成普通段和链接段，接起来就是原文 */
export function linkParts(text: string, mrUrl?: MrUrl): LinkPart[] {
  const out: LinkPart[] = []
  let at = 0
  for (const m of text.matchAll(PLAIN_RE)) {
    const isUrl = m[0].startsWith('http')
    const label = isUrl ? trimUrl(m[0]) : m[0]
    const url = isUrl ? (/^https?:\/\/[^/]/.test(label) ? label : null) : (mrUrl?.(Number(label.slice(label.indexOf('!') + 1))) ?? null)
    if (!url) continue
    if (m.index! > at) out.push({ text: text.slice(at, m.index), url: null })
    out.push({ text: label, url })
    at = m.index! + label.length
  }
  if (at < text.length) out.push({ text: text.slice(at), url: null })
  return out
}

/** Markdown 原文里补上链接；代码块和已有的链接不动，整段行内代码就是网址或编号的也能点 */
export function linkMarkdown(text: string, mrUrl?: MrUrl): string {
  let fence = ''
  return text
    .split('\n')
    .map((line) => {
      const mark = line.match(/^[\s>]*(```|~~~)/)?.[1]
      if (mark && (!fence || fence === mark)) {
        fence = fence ? '' : mark
        return line
      }
      if (fence || /^\s*\[[^\]]+\]:\s/.test(line)) return line
      return line.replace(MD_RE, (raw: string, ...args: unknown[]) => {
        const { code } = args[args.length - 1] as { code?: string }
        if (code) {
          const parts = linkParts(code.replace(/^`+\s*|\s*`+$/g, ''), mrUrl)
          return parts.length === 1 && parts[0].url ? `[${raw}](<${parts[0].url}>)` : raw
        }
        if (raw.startsWith('<') || raw.startsWith('[') || raw.startsWith('![')) return raw
        return linkParts(raw, mrUrl)
          .map((p) => (!p.url ? p.text : p.url === p.text ? `<${p.url}>` : `[${p.text}](<${p.url}>)`))
          .join('')
      })
    })
    .join('\n')
}

const MR_URL_RE = /(https?:\/\/[^\s<>"'`|*()]+\/-\/merge_requests\/)(\d+)/g

/** 文字里出现过的 MR 网址，去重（`<前缀><编号>`） */
export function mrUrlsIn(texts: Iterable<string>): string[] {
  const seen = new Set<string>()
  for (const t of texts) if (t.includes('/-/merge_requests/')) for (const m of t.matchAll(MR_URL_RE)) seen.add(m[0])
  return [...seen]
}

/**
 * 编号怎么换成网址：先找对话里给过的完整网址；没给过的按所在仓库拼。
 * 几个仓库都有这个编号、又分不出是哪个时不给，免得点开别人的 MR
 */
export function mrResolver(mentioned: readonly string[], repoMrUrl: string | null): MrUrl {
  const baseOf = (u: string) => u.replace(/\d+$/, '')
  const bases = new Set(mentioned.map(baseOf))
  const home = repoMrUrl ? (mrUrlsIn([repoMrUrl]).map(baseOf)[0] ?? null) : null
  const base = home ?? (bases.size === 1 ? [...bases][0] : null)
  return (iid) => {
    const hits = mentioned.filter((u) => u.endsWith(`/${iid}`))
    if (hits.length === 1) return hits[0]
    if (hits.length > 1 && (!base || !hits.includes(`${base}${iid}`))) return null
    return base ? `${base}${iid}` : null
  }
}
