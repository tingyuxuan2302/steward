import { Storage, signal } from 'nsh'

const KEY = 'search.recent'
/** 最多记几条 */
const MAX = 8
/** 停下来这么久没再改字，才算真搜过这个词 */
const SETTLE_MS = 1500

/** 最近搜过的词，新的在前；⌘K 和「任务历史」共用一份，只存在本机 */
export const recentSearches = signal<readonly string[]>([])

const clean = (list: readonly string[]) => [...new Set(list.map((s) => s.trim()).filter(Boolean))].slice(0, MAX)

/** 记一条：搜过的提到最前；刚记的那条只是它的前半截（「自定」→「自定义」）就换掉，不留半截词 */
export function addRecentSearch(list: readonly string[], raw: string): string[] {
  const q = raw.trim()
  if (!q) return [...list]
  const rest = list[0] && q.startsWith(list[0]) ? list.slice(1) : list
  return clean([q, ...rest])
}

export function rememberSearch(q: string): void {
  if (!q.trim() || recentSearches()[0] === q.trim()) return
  recentSearches.set(addRecentSearch(recentSearches(), q))
  void Storage.setItem(KEY, JSON.stringify(recentSearches())).catch(() => {})
}

/** 边输边搜的框用：停下来才记；按回车、点开结果时直接调 rememberSearch */
export function createSearchRecorder() {
  let timer: ReturnType<typeof setTimeout> | undefined
  const stop = () => clearTimeout(timer)
  return {
    typing: (q: string) => {
      stop()
      if (q.trim()) timer = setTimeout(() => rememberSearch(q), SETTLE_MS)
    },
    stop,
  }
}

export async function restoreRecentSearches(): Promise<void> {
  try {
    const raw = await Storage.getItem(KEY)
    const list = raw ? (JSON.parse(raw) as unknown) : []
    // 读回来之前已经搜过的排在前面
    if (Array.isArray(list)) recentSearches.set(clean([...recentSearches(), ...list.filter((x): x is string => typeof x === 'string')]))
  } catch {
    // 存储不可用或内容坏了：当没有记录
  }
}
