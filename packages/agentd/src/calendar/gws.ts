// 通过本机 gws（Google Workspace CLI，自带 OAuth 与令牌刷新）读 Google 日历。只读：只调 events list。
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { CalendarEvent } from '@personal-agent/protocol'

export type GwsExec = (args: string[]) => Promise<string>

/** gws 报的错；auth 表示没登录或令牌失效 */
export class GwsError extends Error {
  constructor(
    message: string,
    public auth: boolean,
  ) {
    super(message)
  }
}

/** 找 gws：PATH 里的，或 ~/.local/bin/gws */
export function findGws(): string | null {
  for (const dir of (process.env.PATH ?? '').split(':').concat(join(homedir(), '.local', 'bin'))) {
    const p = join(dir, 'gws')
    if (dir && existsSync(p)) return p
  }
  return null
}

export function gwsExec(bin: string): GwsExec {
  return (args) =>
    new Promise((resolve, reject) => {
      // gws 读 ~/.config/gws；cwd 设成 home，避免它在仓库目录里找配置
      execFile(bin, args, { timeout: 30000, maxBuffer: 20 * 1024 * 1024, cwd: homedir() }, (err, stdout, stderr) => {
        if (!err) return resolve(stdout)
        let message = ''
        let auth = false
        try {
          const e = (
            JSON.parse(stdout) as {
              error?: { code?: number; message?: string; reason?: string }
            }
          ).error
          message = e?.message ?? ''
          auth = e?.code === 401 || e?.reason === 'authError'
        } catch {
          // 不是 JSON，用 stderr
        }
        message ||= (stderr || err.message).trim().split('\n')[0]
        reject(new GwsError(message, auth || /auth login|credentials/i.test(message)))
      })
    })
}

type Json = Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' ? v : '')

/** Google Calendar events 资源 → CalendarEvent；取消的、我已拒绝的、工作地点之类的标记返回 null */
export function toCalendarEvent(e: Json, calendarId: string): CalendarEvent | null {
  if (e.status === 'cancelled') return null
  if (e.eventType === 'workingLocation' || e.eventType === 'birthday') return null
  const start = (e.start ?? {}) as Json
  const end = (e.end ?? {}) as Json
  const allDay = !start.dateTime
  const self = ((e.attendees ?? []) as Json[]).find((a) => a.self)
  const rs = str(self?.responseStatus)
  if (rs === 'declined') return null
  const entry = ((e.conferenceData as Json | undefined)?.entryPoints ?? []) as Json[]
  const meetUrl = str(e.hangoutLink) || str(entry.find((p) => p.entryPointType === 'video')?.uri) || null
  return {
    id: str(e.id),
    calendarId,
    title: str(e.summary) || '（无标题）',
    start: allDay ? str(start.date) : str(start.dateTime),
    end: allDay ? str(end.date) : str(end.dateTime),
    allDay,
    location: str(e.location) || null,
    meetUrl,
    htmlLink: str(e.htmlLink) || null,
    response: self && !self.organizer && (rs === 'accepted' || rs === 'tentative' || rs === 'needsAction') ? rs : null,
  }
}

export class GwsCalendar {
  constructor(private exec: GwsExec) {}

  /** [timeMin, timeMax) 内的日程，展开循环日程、按开始时间排 */
  async listEvents(calendarId: string, timeMin: Date, timeMax: Date): Promise<CalendarEvent[]> {
    const params = {
      calendarId,
      timeMin: timeMin.toISOString(),
      timeMax: timeMax.toISOString(),
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 250,
    }
    const out = await this.exec(['calendar', 'events', 'list', '--params', JSON.stringify(params)])
    const d = JSON.parse(out) as { items?: Json[] }
    return (d.items ?? []).map((e) => toCalendarEvent(e, calendarId)).filter((e): e is CalendarEvent => e !== null)
  }
}
