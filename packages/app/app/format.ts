import type { QueuedFor } from '../../protocol/src/index'

const pad = (n: number) => String(n).padStart(2, '0')

/** 只显示 HH:mm（已经按天分组时用） */
export function formatClock(iso: string): string {
  const d = new Date(iso)
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 当天显示 HH:mm，其余显示 M/D HH:mm。 */
export function formatTime(iso: string, now = new Date()): string {
  const d = new Date(iso)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  return d.toDateString() === now.toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`
}

/** 距今多久，侧边栏用：刚刚 / 5m / 3h / 2d / 6w */
export function formatAgo(iso: string, now = new Date()): string {
  const m = Math.floor((now.getTime() - new Date(iso).getTime()) / 60000)
  if (m < 1) return '刚刚'
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h}h`
  const d = Math.floor(h / 24)
  return d < 14 ? `${d}d` : `${Math.floor(d / 7)}w`
}

/** 等了多久，给人看：13 小时 / 1 天 3 小时 */
export function formatWaited(iso: string, now = new Date()): string {
  const h = Math.floor((now.getTime() - new Date(iso).getTime()) / 3_600_000)
  if (h < 24) return `${h} 小时`
  const d = Math.floor(h / 24)
  return h % 24 ? `${d} 天 ${h % 24} 小时` : `${d} 天`
}

/** 是否是本地时区的今天 */
export const isToday = (iso: string, now = new Date()) => new Date(iso).toDateString() === now.toDateString()

/** 截止日期（YYYY-MM-DD，本地日期）的显示与是否逾期 */
/** 本地今天 YYYY-MM-DD */
export const todayKey = (now = new Date()) => `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`

export function formatDue(due: string, now = new Date()): { text: string; overdue: boolean } {
  const today = todayKey(now)
  const [, m, d] = due.split('-').map(Number)
  if (due === today) return { text: '今天截止', overdue: false }
  return due < today ? { text: `已逾期 ${m}/${d}`, overdue: true } : { text: `${m}/${d} 截止`, overdue: false }
}

/** 本地时间的 YYYY-MM-DDTHH:mm（日期选择器的值） */
export const localStamp = (d: Date) => `${todayKey(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`

/** 定时待办的提醒时间：今天 10:00 / 明天 10:00 / 12/21 10:00；到点了标出来 */
export function formatRemind(iso: string, now = new Date()): { text: string; due: boolean } {
  const d = new Date(iso)
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`
  const days = Math.round((new Date(todayKey(d)).getTime() - new Date(todayKey(now)).getTime()) / 86_400_000)
  const day = days === 0 ? '今天' : days === 1 ? '明天' : `${d.getMonth() + 1}/${d.getDate()}`
  return { text: `${day} ${hm}`, due: d.getTime() <= now.getTime() }
}

const WEEKDAY_NUM: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 0, 天: 0 }
/** 没说几点时默认上午 10 点提醒 */
const DEFAULT_REMIND_HOUR = 10

const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n)

/** 一段话里第一个写明的日期（2026-12-21 / 12/21 / 12月21日），没写年份按 base 的年份，早于 base 两个月以上算明年 */
function explicitDate(text: string, base: Date): { date: Date; end: number } | null {
  const full = /(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})/g
  const short = /(?<![\d/.-])(\d{1,2})\s*(?:\/|月)\s*(\d{1,2})(?:日|号)?(?![\d/])/g
  const hits: { date: Date; at: number; end: number }[] = []
  for (const m of text.matchAll(full)) hits.push({ date: new Date(+m[1], +m[2] - 1, +m[3]), at: m.index, end: m.index + m[0].length })
  for (const m of text.matchAll(short)) {
    const [mo, da] = [+m[1], +m[2]]
    if (mo < 1 || mo > 12 || da < 1 || da > 31) continue
    let date = new Date(base.getFullYear(), mo - 1, da)
    if (date.getTime() < addDays(base, -60).getTime()) date = new Date(base.getFullYear() + 1, mo - 1, da)
    hits.push({ date, at: m.index, end: m.index + m[0].length })
  }
  hits.sort((a, b) => a.at - b.at)
  return hits[0] ?? null
}

/** 今天 / 明天 / 后天 / （本|这|下）周X / 周末，相对 base 推日期；周一开头算一周 */
function relativeDate(text: string, base: Date): { date: Date; end: number } | null {
  const m = /(今天|今晚|明天|明早|明晚|后天)|(本|这|下下|下)?(?:个)?(?:周|星期|礼拜)([一二三四五六日天]|末)/.exec(text)
  if (!m) return null
  const end = m.index + m[0].length
  if (m[1]) return { date: addDays(base, m[1].startsWith('今') ? 0 : m[1].startsWith('明') ? 1 : 2), end }
  const target = m[3] === '末' ? 6 : WEEKDAY_NUM[m[3]]
  const mondayOffset = (base.getDay() + 6) % 7
  const weeks = m[2] === '下下' ? 2 : m[2] === '下' ? 1 : 0
  return { date: addDays(base, -mondayOffset + weeks * 7 + ((target + 6) % 7)), end }
}

/** 日期后面紧跟着的几点：10:30 / 下午3点 / 3点半 */
function timeAfter(text: string): [number, number] | null {
  const m = /^[^。；;\n]{0,12}?(?:(上午|早上|中午|下午|晚上)\s*)?(\d{1,2})(?:[:：](\d{2})|\s*点(半|\d{1,2}分?)?)/.exec(text)
  if (!m) return null
  let h = +m[2]
  const min = m[3] ? +m[3] : m[4] === '半' ? 30 : m[4] ? parseInt(m[4], 10) : 0
  if ((m[1] === '下午' || m[1] === '晚上') && h < 12) h += 12
  return h < 24 && min < 60 ? [h, min] : null
}

/**
 * 从一段段文字（问题、建议、背景，按先后）里猜提醒时间：每段先找写明的日期，没有再找「下周一」这类说法；
 * 已经过去的跳过。日期后面跟着几点就用，否则上午 10 点。猜不出返回 null。
 */
export function guessRemindAt(texts: (string | null | undefined)[], base: Date, now = new Date()): string | null {
  for (const text of texts) {
    if (!text) continue
    for (const found of [explicitDate(text, base), relativeDate(text, base)]) {
      if (!found) continue
      const [h, min] = timeAfter(text.slice(found.end)) ?? [DEFAULT_REMIND_HOUR, 0]
      const at = new Date(found.date.getFullYear(), found.date.getMonth(), found.date.getDate(), h, min)
      if (at.getTime() > now.getTime()) return localStamp(at)
    }
  }
  return null
}

/** 日程的时间段：全天 / HH:mm–HH:mm（跨天的结束时间带日期） */
export function formatEventTime(e: { start: string; end: string; allDay: boolean }, now = new Date()): string {
  if (e.allDay) return '全天'
  return `${formatTime(e.start, now)}–${formatTime(e.end, now)}`
}

/** 日程相对现在：未开始 / 进行中 / 已结束（全天日程算进行中） */
export function eventPhase(e: { start: string; end: string; allDay: boolean }, now = new Date()): 'upcoming' | 'ongoing' | 'ended' {
  if (e.allDay) return 'ongoing'
  const t = now.getTime()
  if (t >= new Date(e.end).getTime()) return 'ended'
  return t >= new Date(e.start).getTime() ? 'ongoing' : 'upcoming'
}

export const STATUS_TEXT: Record<string, string> = {
  queued: '排队中',
  running: '进行中',
  waiting_decision: '待你决定',
  waiting_reply: '等待回复',
  waiting_you: '待你跟进',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

/** 做完了、它所属的那件事你还没确认完成（老版本 agentd 没有 reviewedAt，按确认过算） */
export const awaitingReview = (t: { status: string; reviewedAt?: string | null }) => t.status === 'done' && t.reviewedAt === null
/** 在跑、但这一轮说完了在等后台活（监听、后台命令）回来 */
export const waitingBackground = (t: { status: string; waitingBackground?: string | null }) => t.status === 'running' && !!t.waitingBackground

/** 已完成任务的撤回按钮：说清会退回到哪（没记过完成前状态的回到「待你处理」） */
export const reopenLabel = (t: { undoStatus?: string | null }) =>
  `退回${t.undoStatus === 'waiting_reply' || t.undoStatus === 'waiting_you' ? STATUS_TEXT[t.undoStatus] : '待你处理'}`

type Queued = { objectKey?: string | null; queuedFor?: QueuedFor | null }

/** 排队的任务在等什么；还没判定、或老版本 agentd 没给时为 null */
export function queuedReason(t: Queued): string | null {
  switch (t.queuedFor) {
    case 'paused':
      return '已暂停，恢复后开跑'
    case 'asleep':
      return '等电脑唤醒'
    case 'same_object':
      return t.objectKey?.startsWith('slack:') ? '等同一会话的上一个任务' : '等同一件事的上一个任务'
    case 'limit':
      return '同时执行的任务已达上限'
    case 'compacting':
      return '正在压缩上下文'
    default:
      return null
  }
}

/** 排队状态文案：带上原因；在压缩的其实已经轮到它了，不再说「排队」 */
export function queuedText(t: Queued): string {
  const why = queuedReason(t)
  if (!why) return STATUS_TEXT.queued
  return t.queuedFor === 'compacting' ? why : `${STATUS_TEXT.queued} · ${why}`
}

/** 对话的状态文案：跑完就是「已完成」，要你确认的是它所属的那件事，不是对话 */
export const taskStatusText = (t: { status: string; waitingBackground?: string | null } & Queued) =>
  waitingBackground(t) ? '等后台' : t.status === 'queued' ? queuedText(t) : STATUS_TEXT[t.status]

const WEEK = ['日', '一', '二', '三', '四', '五', '六']

/** 本地日期键 YYYY-MM-DD，用来按天分组 */
export function dayKey(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 分组标题：今天 / 昨天 / 11月28日 周五（跨年带年份） */
export function dayLabel(iso: string, now = new Date()): string {
  const d = new Date(iso)
  const yesterday = new Date(now)
  yesterday.setDate(now.getDate() - 1)
  if (d.toDateString() === now.toDateString()) return '今天'
  if (d.toDateString() === yesterday.toDateString()) return '昨天'
  const md = `${d.getMonth() + 1}月${d.getDate()}日 周${WEEK[d.getDay()]}`
  return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}年${md}`
}

/** 任务属于哪段会话：Slack 私信按人、频道按频道，手动派的归一组 */
export function conversationOf(t: { source: string; trigger: { channel: string; channelName: string; isDm: boolean; userName: string } | null }): { key: string; label: string } {
  const tr = t.trigger
  if (tr) return tr.isDm ? { key: `slack:${tr.channel}`, label: `${tr.userName} · 私信` } : { key: `slack:${tr.channel}`, label: `#${tr.channelName}` }
  return t.source === 'adhoc' ? { key: 'adhoc', label: '手动派活' } : { key: t.source, label: t.source === 'slack' ? 'Slack' : t.source === 'meegle' ? 'Meegle 评论' : t.source }
}

/** 任务落在哪个 worktree：「仓库 · 分支」 */
export function workspaceLabel(w: { repo: string; branch: string | null }): string {
  return `${w.repo} · ${w.branch ?? 'detached HEAD'}`
}

/** 剧本 / 派活模板里点明「在做什么」的行：取冒号后的内容 */
const TOPIC_LINE = /^(?:需求|要做的事)[：:]\s*(.+)$/
const URL_ONLY = /^<?https?:\/\/\S+>?$/
/** agentd 派开发 / 换 worktree 时的开场白：「你在 <目录> 开发一件事」「你在 <目录> 接着做一件事」 */
const WORKSPACE_LEAD = /^你在 \S+ (?:开发|接着做)一件事/

/** Meegle 工作项链接里的类型和 ID：…/story/detail/123、…/issue/detail/123 */
const MEEGLE_URL = /https?:\/\/[^\s<>）)]+\/(story|issue)\/detail\/(\d+)/g
/** 文字里「缺陷 #123」「bug 123」这种写法的缺陷号 */
const BUG_MENTION = /(?:缺陷|bug|Bug|BUG)\s*#?\s*(\d{6,})/g

export type TaskMeegleLink = { id: string; kind: 'story' | 'issue'; url: string; title: string | null }

/**
 * 任务关联的 Meegle 工作项，需求在前、缺陷在后（修需求分支上的缺陷时两个都有）：
 * - 需求：objectKey 是 meegle:<id>（「开始开发」派出的），或 worktree 分支名带 m-<id>；提示词里的需求链接
 * - 缺陷：提示词里的缺陷链接，或「缺陷 #<id>」这种写法
 * 链接优先用 Meegle 列表里这一条的（顺带拿标题），没有就用 base 拼；拼不出的略过
 */
export function taskMeegle(
  t: { prompt: string; objectKey: string | null; workspace: { branch: string | null } | null },
  items: { id: string; url: string; title: string }[],
  base: string | null | undefined,
): TaskMeegleLink[] {
  const found = new Map<string, { kind: 'story' | 'issue'; url: string | null }>()
  const add = (id: string, kind: 'story' | 'issue', url: string | null) => {
    const had = found.get(id)
    if (!had) found.set(id, { kind, url })
    else if (!had.url && url) had.url = url
  }
  const fromKey = t.objectKey?.match(/^meegle:(\d+)$/)?.[1] ?? t.workspace?.branch?.match(/(?:^|\/)m-(\d+)(?:-|$)/)?.[1] ?? null
  if (fromKey) add(fromKey, 'story', null)
  for (const m of t.prompt.matchAll(MEEGLE_URL)) add(m[2], m[1] as 'story' | 'issue', m[0])
  for (const m of t.prompt.matchAll(BUG_MENTION)) add(m[1], 'issue', null)
  const out: TaskMeegleLink[] = []
  for (const [id, f] of found) {
    const item = items.find((i) => i.id === id)
    const url = item?.url ?? f.url ?? (base ? `${base}/${f.kind}/detail/${id}` : null)
    if (url) out.push({ id, kind: f.kind, url, title: item?.title ?? null })
  }
  return out.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'story' ? -1 : 1))
}

/**
 * 任务的一句话标题，给列表、侧边栏、通知用。
 * prompt 首行常是 `/skill <链接>` 这种看不出内容的命令，所以：
 * 1. 有「需求：xxx」「要做的事：xxx」行就用它（去掉末尾括号里的 Meegle 编号、排期）
 * 2. 首行是斜杠命令时跳过它和纯链接行，取下一行正文；没有正文就退回命令参数里的 Meegle 需求号
 * 3. 其余取首行；都去掉括号包着的链接
 */
export function promptTitle(prompt: string): string {
  const lines = prompt.split('\n').map((l) => l.trim()).filter(Boolean)
  const clean = (s: string) => s.replace(/[（(]https?:\/\/[^）)]*[）)]/g, '').replace(/[：:，,。\s]+$/, '').trim()
  for (const line of lines) {
    const m = line.match(TOPIC_LINE)
    if (m && !URL_ONLY.test(m[1])) return clean(m[1].replace(/\s*[（(][^（()）]*[）)]\s*$/, '')) || clean(m[1])
  }
  const first = lines[0] ?? ''
  // 换 worktree 接着做的任务：首行只是「你在 <目录> 接着做一件事」，取原来交代的事
  if (WORKSPACE_LEAD.test(first)) {
    const at = lines.findIndex((l) => l.startsWith('原来交代的事'))
    if (at >= 0) {
      const rest = lines.slice(at + 1).join('\n')
      if (rest) return promptTitle(rest)
    }
  }
  if (!first.startsWith('/')) return clean(first)
  const text = lines.slice(1).find((l) => !URL_ONLY.test(l))
  if (text) {
    // 派缺陷的「- <链接> P1 【xx】标题（关联需求 …）」：去掉列表符号、打头的链接和末尾的关联需求
    const item = text.replace(/^[-*•]\s+/, '').replace(/^<?https?:\/\/\S+>?\s*/, '').replace(/\s*[（(]关联需求[^（()）]*[）)]\s*$/, '')
    return clean(item) || clean(text)
  }
  const story = first.match(/\/story\/detail\/(\d+)/)
  if (story) return `需求 ${story[1]}`
  return first
}

/** 距重置还有多久：48m / 2h10m / 5d 9h；已过或没给时间为空串 */
export function formatResetIn(iso: string | null, now = new Date()): string {
  if (!iso) return ''
  const s = Math.max(0, Math.floor((new Date(iso).getTime() - now.getTime()) / 1000))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (d > 0) return `${d}d ${h}h`
  if (h > 0) return `${h}h${m}m`
  return `${m}m`
}

/** token 数给人看：850 / 12k / 109.9k / 1.2M（十万以下取整，和 Claude Code 的上下文面板一致保留一位小数） */
export function formatTokens(n: number): string {
  const trim = (x: number) => x.toFixed(1).replace(/\.0$/, '')
  if (n >= 1_000_000) return `${trim(n / 1_000_000)}M`
  if (n >= 1000) return `${trim(n / 1000)}k`
  return String(n)
}

/**
 * 模型的上下文总量：带 [1m] 的是 100 万；Haiku 20 万；其余（Opus / Sonnet / Fable 5 系）按 Claude Code 面板显示的 40 万。
 * 已用超过推算的总量时说明推算错了，按 100 万算
 */
export function contextWindowOf(model: string | null | undefined, used = 0): number {
  const m = (model ?? '').toLowerCase()
  const w = m.includes('[1m]') ? 1_000_000 : m.includes('haiku') ? 200_000 : 400_000
  return used > w ? 1_000_000 : w
}

/** 续跑前会不会先压缩（和 agentd 的 needsCompact 一致：用到总量一半） */
export const needsCompact = (model: string | null | undefined, used: number | null | undefined): boolean => (used ?? 0) >= contextWindowOf(model) * 0.5

/** 上下文占用的颜色档：过半提醒该清理，过 75% 快到自动压缩 */
export const contextTone = (ratio: number): 'normal' | 'warn' | 'danger' => (ratio >= 0.75 ? 'danger' : ratio >= 0.5 ? 'warn' : 'normal')

/** 工具名给人看：mcp__plugin_slack_slack__slack_send_message → slack_send_message */
export const toolLabel = (tool: string) => (tool.startsWith('mcp__') ? (tool.split('__').at(-1) ?? tool) : tool)
