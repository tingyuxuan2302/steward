import { Storage, signal } from 'nsh'
import type { Task } from '../../protocol/src/index'

const KEY = 'sidebar.hiddenRepos'

/**
 * 侧边栏里右键隐藏的项目（仓库目录名 → 隐藏的时间）：只是不显示，不改 config、不动磁盘，
 * Slack / Meegle 照样会用这个仓库。之后有新任务落在它里面就自动重新出现；设置页也能恢复。
 */
export const hiddenRepos = signal<ReadonlyMap<string, string>>(new Map())

const save = () => void Storage.setItem(KEY, JSON.stringify([...hiddenRepos()])).catch(() => {})

export function hideRepo(repo: string): void {
  const next = new Map(hiddenRepos())
  next.set(repo, new Date().toISOString())
  hiddenRepos.set(next)
  save()
}

export function unhideRepo(repo: string): void {
  if (!hiddenRepos().has(repo)) return
  const next = new Map(hiddenRepos())
  next.delete(repo)
  hiddenRepos.set(next)
  save()
}

/** 隐藏之后才建的任务落在这个仓库里：把它放回侧边栏 */
export function unhideForNewTasks(list: Task[]): void {
  const hidden = hiddenRepos()
  if (hidden.size === 0) return
  for (const t of list) {
    const repo = t.workspace?.repo
    const at = repo ? hidden.get(repo) : undefined
    if (repo && at && !t.dismissedAt && t.createdAt > at) unhideRepo(repo)
  }
}

export async function restoreHiddenRepos(): Promise<void> {
  try {
    const raw = await Storage.getItem(KEY)
    const list = raw ? (JSON.parse(raw) as unknown) : []
    if (Array.isArray(list)) hiddenRepos.set(new Map(list.filter((x): x is [string, string] => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'string')))
  } catch {
    // 存储不可用或内容坏了：都不隐藏
  }
}
