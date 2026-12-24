// 日历来源：定时拉今天（本机时区 0 点到次日 0 点）的日程，只放内存；变了才通知客户端。
import type { AgentState, CalendarEvent } from '@personal-agent/protocol'
import { GwsError, type GwsCalendar } from './gws.js'

export interface CalendarPollerDeps {
  /** 没装 gws 时为 null */
  calendar: GwsCalendar | null
  calendarIds: string[]
  onChange: (events: CalendarEvent[]) => void
  now?: () => Date
}

const LOGIN_CMD = 'gws auth login -s calendar --readonly'
const LOGIN_HINT = `运行 ${LOGIN_CMD} 登录`

/** 本机时区的今天 0 点和明天 0 点 */
export function todayRange(now: Date): [Date, Date] {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)
  return [start, end]
}

const sortKey = (e: CalendarEvent) => (e.allDay ? `0${e.start}` : `1${new Date(e.start).toISOString()}`)

export class CalendarPoller {
  private list: CalendarEvent[] = []
  private state: AgentState['calendar']

  constructor(private deps: CalendarPollerDeps) {
    this.state = deps.calendar ? { status: 'off', detail: '正在读取' } : { status: 'off', detail: '本机没有 gws' }
  }

  private disabled = false

  /** 配置里关掉：不再拉取 */
  disable(reason: string): void {
    this.disabled = true
    this.state = { status: 'off', detail: reason }
  }

  events(): CalendarEvent[] {
    return this.list
  }

  status(): AgentState['calendar'] {
    return this.state
  }

  async tick(): Promise<void> {
    const { calendar, calendarIds } = this.deps
    if (!calendar || this.disabled) return
    const [from, to] = todayRange((this.deps.now ?? (() => new Date()))())
    try {
      const all = (await Promise.all(calendarIds.map((id) => calendar.listEvents(id, from, to)))).flat()
      // 同一场会议可能同时出现在几个日历里
      const seen = new Set<string>()
      const next = all
        .filter((e) => {
          const k = `${e.id}|${e.start}`
          if (seen.has(k)) return false
          seen.add(k)
          return true
        })
        .sort((a, b) => sortKey(a).localeCompare(sortKey(b)))
      this.state = { status: 'ok', detail: `今天 ${next.length} 个日程` }
      if (JSON.stringify(next) !== JSON.stringify(this.list)) {
        this.list = next
        this.deps.onChange(next)
      }
    } catch (e) {
      // 出错时保留上一次拉到的日程
      if (e instanceof GwsError && e.auth) this.state = { status: 'off', detail: `gws 未登录，${LOGIN_HINT}`, login: LOGIN_CMD }
      else
        this.state = {
          status: 'error',
          detail: e instanceof Error ? e.message : String(e),
        }
    }
  }
}
