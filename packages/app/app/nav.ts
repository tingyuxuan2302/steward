import { signal } from 'nsh'

/**
 * 主页面在侧边栏切换：今日 TODO（今天的会议、今天要跟的 Meegle 需求、还在等你的事）、
 * Meegle 需求（缺陷按关联需求 / 新老系统分组，可多选批量让它修）、任务历史（以前的事，按天、按会话归拢，可搜索）、
 * 终端（不挂任务的 shell，在家目录开）。
 * 任务详情从这几处进入，「返回」回到来处。
 */
/** worktree：侧边栏点一个还没有对话的 worktree，在里面开新对话 */
export type Route =
  | { name: 'today' }
  | { name: 'meegle' }
  | { name: 'history' }
  | { name: 'terminal' }
  | { name: 'settings' }
  | { name: 'task'; id: string }
  | { name: 'worktree'; path: string }

/** 侧边栏上的主页面（详情页「返回」能回去的那几个） */
export type PageRoute = Exclude<Route, { name: 'task' } | { name: 'worktree' }>

export const route = signal<Route>({ name: 'today' })
/** 进任务详情前所在的页面，详情页「返回」回到这里；从 worktree 新对话进来的不算，返回仍回原来的主页面 */
export const backTo = signal<PageRoute>({ name: 'today' })
export const go = (r: Route) => {
  const cur = route()
  if ((r.name === 'task' || r.name === 'worktree') && cur.name !== 'task' && cur.name !== 'worktree') backTo.set(cur)
  route.set(r)
}

/** 详情页正在看的对话落在哪个 worktree：从任务历史、搜索打开的旧对话不在全局 store 里，侧边栏靠它认出是哪一行 */
export const viewedWorktree = signal<{ taskId: string; path: string } | null>(null)

/** 刚新开的会话：进它的详情页时把光标放进输入框，接着就能打字；进页时取走，只生效一次 */
let freshTask: string | null = null
export const markFreshTask = (id: string) => {
  freshTask = id
}
export const takeFreshTask = (id: string): boolean => {
  if (freshTask !== id) return false
  freshTask = null
  return true
}
