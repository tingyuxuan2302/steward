import type { TextViewClasses } from 'nsh/base'

/** 给用户看的 Markdown 文本（任务结果、待办说明等）统一用这套样式渲染 */
export const MD_CLASSES = {
  root: 'text-sm text-foreground',
  heading: 'text-sm font-semibold text-foreground',
  list: 'gap-1',
  code: 'rounded bg-muted px-1 font-mono text-xs',
  blockquote: 'border-l-2 border-border pl-3 text-muted-foreground',
  link: 'text-primary',
} satisfies TextViewClasses

/** 网址到空白、尖括号或中文 / 全角字符为止（「链接（看变更日志）」这种紧贴的括号不算进链接） */
const URL_RE = /https?:\/\/[^\s<>"'　-〿一-鿿＀-￯]+/g
/** 网址末尾的英文标点多半是句子的，不是链接的 */
const TRAILING_PUNCT_RE = /[.,;:!?)\]]+$/
/**
 * agent 写的 Markdown（待办详情等）：照常渲染列表、加粗；裸网址包成 `<url>` 才可点（已在 `[文字](url)` / `<url>` 里的不动），
 * 代码块外的单换行补成硬换行，免得几行说明挤成一段
 */
export function linkifyMarkdown(text: string): string {
  let fenced = false
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (/^\s*(```|~~~)/.test(line)) {
        fenced = !fenced
        return line
      }
      if (fenced) return line
      const linked = line.replace(URL_RE, (raw, at: number) => {
        const url = raw.replace(TRAILING_PUNCT_RE, '')
        const before = line.slice(Math.max(0, at - 2), at)
        if (before.endsWith('<') || before === '](' || !url.includes('.', url.indexOf('//') + 2)) return raw
        return `<${url}>${raw.slice(url.length)}`
      })
      return linked.trim() ? `${linked}  ` : linked
    })
    .join('\n')
}

/** 待办详情：Markdown 渲染，正文保持灰色小字 */
export const DETAIL_CLASSES = { ...MD_CLASSES, root: 'text-sm text-muted-foreground' } satisfies TextViewClasses
