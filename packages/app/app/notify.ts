import { Notifications, signal } from 'nsh'
import { focusedWindow, type WindowRef } from 'nsh/desktop'
import type { AgentState, Decision, StreamMessage, Task, Todo } from '../../protocol/src/index'
import { promptTitle, toolLabel } from './format'
import { go } from './nav'
import { closedDecisions, decisions, isNetworkError, loginsNeeded, todos } from './store'

/** 一条系统通知要做的事：弹出（同 id 会替换）或收回；force：窗口在前台也弹（你约好的提醒） */
export type Notice = { show: { id: string; title: string; body: string }; force?: boolean } | { close: string }

const TERMINAL = new Set(['done', 'waiting_you', 'failed', 'cancelled'])

const clip = (s: string, n: number) => {
  const one = s.replace(/\s+/g, ' ').trim()
  return one.length > n ? `${one.slice(0, n - 1)}…` : one
}

export const taskNoticeId = (id: string) => `task:${id}`
export const decisionNoticeId = (id: string) => `decision:${id}`
export const loginNoticeId = (key: string) => `login:${key}`
export const todoNoticeId = (id: string) => `todo:${id}`

/**
 * 推送流里的一帧该不该弹通知。只看「变化」：
 * - 新出现的待你决定 → 弹；它被处理掉（不再 pending）→ 收回
 * - claude 在终端里弹了确认框 → 弹；确认框没了 → 收回
 * - 任务从进行中变成失败 → 弹（网络错误除外，和「今日」的需要你看一眼保持一致）
 * - 你自己派的任务做完 → 弹；Slack 任务做完不弹（回复已经在 Slack 里了）
 * - 做完的你确认了、停下来的又接着跑了 → 收回
 * 取消、你手动标记完成都是你自己点的，不弹。
 * - 定时待办到点 → 弹（窗口在前台也弹）；勾掉 → 收回
 */
export function noticeFor(m: StreamMessage, prev: { task?: Task; decision?: Decision; todo?: Todo }): Notice | null {
  // 定时待办到点：agentd 记下 remindedAt 推过来，弹一次；勾掉了就收回
  if (m.type === 'todo') {
    const t = m.todo
    if (t.status !== 'open') return { close: todoNoticeId(t.id) }
    if (!t.remindedAt || t.remindedAt === prev.todo?.remindedAt) return null
    return { show: { id: todoNoticeId(t.id), title: '待办提醒', body: clip(t.title, 200) }, force: true }
  }
  if (m.type === 'decision') {
    const d = m.decision
    if (d.status !== 'pending') return { close: decisionNoticeId(d.id) }
    if (prev.decision) return null
    return { show: { id: decisionNoticeId(d.id), title: d.from ? `待你决定 · ${d.from}` : '待你决定', body: clip(d.question, 200) } }
  }
  if (m.type === 'task') {
    const t = m.task
    const before = prev.task
    // 终端里弹了确认框：不点它就一直停着，必须叫你；和任务结束的通知共用一个 id，后者会替换掉它
    if (t.pendingConfirm && t.pendingConfirm.at !== before?.pendingConfirm?.at) {
      const c = t.pendingConfirm
      return { show: { id: taskNoticeId(t.id), title: `等你确认：${toolLabel(c.tool)}`, body: clip(`${clip(promptTitle(t.prompt), 40)} · ${c.detail || c.reason}`, 200) } }
    }
    const confirmGone = !!before?.pendingConfirm && !t.pendingConfirm
    if (before && TERMINAL.has(before.status) && (!TERMINAL.has(t.status) || (!before.reviewedAt && t.reviewedAt))) return { close: taskNoticeId(t.id) }
    if (!before || TERMINAL.has(before.status) || !TERMINAL.has(t.status)) return confirmGone ? { close: taskNoticeId(t.id) } : null
    const what = clip(promptTitle(t.prompt), 60)
    if (t.status === 'failed') {
      const err = t.error ?? ''
      if (isNetworkError(err)) return null
      return { show: { id: taskNoticeId(t.id), title: `任务失败：${what}`, body: clip(err || '没有给出原因', 200) } }
    }
    if (t.status === 'waiting_you') {
      return { show: { id: taskNoticeId(t.id), title: `待你跟进：${what}`, body: clip(t.summary ?? t.result ?? '它留了事给你', 200) } }
    }
    // 没在跑就变成已完成且算你确认过的，是你自己点的
    const byYou = !!t.reviewedAt && before.status !== 'running' && before.status !== 'queued'
    if (t.status === 'done' && t.source === 'adhoc' && !byYou) {
      return { show: { id: taskNoticeId(t.id), title: `做完了，等你确认：${what}`, body: clip(t.summary ?? t.result ?? '已完成', 200) } }
    }
    if (confirmGone) return { close: taskNoticeId(t.id) }
  }
  return null
}

/**
 * agentd 状态变化时，哪些服务的登录要提醒：新出现登录失效 → 弹（同一服务的 id 固定，不会刷屏）；重新登上 → 收回。
 * 登录失效一直挂着时 agentd 每次推状态都不再弹，界面顶部的横幅会一直在。
 */
export function loginNotices(prev: AgentState | null, next: AgentState): Notice[] {
  const before = new Map(loginsNeeded(prev).map((l) => [l.key, l]))
  const after = loginsNeeded(next)
  const out: Notice[] = []
  for (const l of after) {
    if (before.has(l.key)) continue
    out.push({ show: { id: loginNoticeId(l.key), title: `${l.name} 登录已失效`, body: `数据停在上次拉取的结果。打开 Steward 点顶部的「去登录」` } })
  }
  const still = new Set(after.map((l) => l.key))
  for (const key of before.keys()) if (!still.has(key)) out.push({ close: loginNoticeId(key) })
  return out
}

/** 窗口在前台时你看得到界面上的变化，不再弹；拿不到焦点信息时照常弹 */
function appInFront(): boolean {
  try {
    return focusedWindow() !== null
  } catch {
    return false
  }
}

/**
 * 刚来的、你还没理会的提醒（通知 id）：客户端右上角弹卡片，点了、关了、处理掉了就拿掉。
 * 登录失效不算，顶部有常驻横幅。
 */
export const fresh = signal<ReadonlySet<string>>(new Set())
export function clearFresh(ids: readonly string[]): void {
  if (!ids.some((id) => fresh().has(id))) return
  fresh.update((s) => new Set([...s].filter((id) => !ids.includes(id))))
}

/** 没在看这个窗口：Dock 图标跳一下。系统通知只有签名的 app 弹得出来，`nsh run` 开的靠它叫你 */
let mainWindow: WindowRef | null = null
export const setMainWindow = (w: WindowRef): void => {
  mainWindow = w
}
function bounceDock(): void {
  try {
    mainWindow?.requestAttention()
  } catch {
    // 平台不支持
  }
}

/** 应用内的卡片总会有；窗口不在前台时再交给系统通知并跳 Dock。没权限 / 平台不支持时静默失败 */
export function deliver(n: Notice): void {
  if ('close' in n) clearFresh([n.close])
  else if (!n.show.id.startsWith('login:')) fresh.update((s) => new Set(s).add(n.show.id))
  if ('show' in n && !appInFront()) bounceDock()
  try {
    if ('close' in n) void Notifications.close(n.close).catch(() => {})
    else if (n.force || !appInFront()) void Notifications.show(n.show).catch(() => {})
  } catch {
    // 没有 notifications 能力
  }
}

/** 第一次启动时问一次权限；之后由系统设置决定 */
export async function ensurePermission(): Promise<void> {
  try {
    if ((await Notifications.permission()) === 'default') await Notifications.requestPermission()
  } catch {
    // 没有 notifications 能力或平台不支持
  }
}

/** 待办对应的对话：交给它做过就是干活的那条，否则是留下这条待办的那条；手动加的没有 */
export const todoTaskId = (t: Todo): string | null => t.work?.taskId ?? t.taskId

/** 点通知：直接进对应的任务对话（待你决定的卡片也在对话里）；找不到对话的回「今日」 */
export function openNotice(id: string): void {
  const i = id.indexOf(':')
  const kind = id.slice(0, i)
  const key = id.slice(i + 1)
  if (kind !== 'task' && kind !== 'decision' && kind !== 'todo') return
  const todo = kind === 'todo' ? todos().find((t) => t.id === key) : undefined
  const taskId =
    kind === 'task'
      ? key
      : kind === 'decision'
        ? [...decisions(), ...closedDecisions()].find((d) => d.id === key)?.taskId
        : todo && todoTaskId(todo)
  go(taskId ? { name: 'task', id: taskId } : { name: 'today' })
}

/** Dock 角标 = 提醒里的条数 */
export function setBadge(count: number): void {
  try {
    void Notifications.setBadge(count).catch(() => {})
  } catch {
    // 没有 notifications 能力
  }
}

/** 监听通知点击，返回取消函数 */
export function onNoticePress(): () => void {
  try {
    return Notifications.on('press', (p) => openNotice(p.id))
  } catch {
    return () => {}
  }
}
