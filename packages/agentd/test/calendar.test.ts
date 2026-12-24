import { expect, test } from 'vitest'
import type { CalendarEvent } from '@personal-agent/protocol'
import { GwsCalendar, GwsError, toCalendarEvent } from '../src/calendar/gws.js'
import { CalendarPoller, todayRange } from '../src/calendar/poller.js'
import { classify, isGwsWrite } from '../src/guard/classify.js'

const timed = (id: string, start: string, extra: Record<string, unknown> = {}) => ({
  id,
  status: 'confirmed',
  summary: `会 ${id}`,
  start: { dateTime: start },
  end: { dateTime: start.replace('T10', 'T11') },
  htmlLink: `https://calendar.google.com/event?eid=${id}`,
  ...extra,
})

test('toCalendarEvent maps a timed meeting with Meet link and my response', () => {
  const e = toCalendarEvent(
    timed('a', '2026-12-01T10:00:00+08:00', {
      location: '3F 会议室',
      hangoutLink: 'https://meet.google.com/xyz',
      attendees: [
        { email: 'x', self: true, responseStatus: 'tentative' },
        { email: 'y', responseStatus: 'accepted' },
      ],
    }),
    'primary',
  )
  expect(e).toEqual({
    id: 'a',
    calendarId: 'primary',
    title: '会 a',
    start: '2026-12-01T10:00:00+08:00',
    end: '2026-12-01T11:00:00+08:00',
    allDay: false,
    location: '3F 会议室',
    meetUrl: 'https://meet.google.com/xyz',
    htmlLink: 'https://calendar.google.com/event?eid=a',
    response: 'tentative',
  })
})

test('toCalendarEvent handles all-day, conference entry points, and drops noise', () => {
  const allDay = toCalendarEvent({ id: 'd', start: { date: '2026-12-01' }, end: { date: '2026-12-02' } }, 'primary')!
  expect(allDay).toMatchObject({
    allDay: true,
    start: '2026-12-01',
    end: '2026-12-02',
    title: '（无标题）',
    response: null,
  })
  const zoom = toCalendarEvent(
    timed('z', '2026-12-01T10:00:00+08:00', {
      conferenceData: {
        entryPoints: [
          { entryPointType: 'phone', uri: 'tel:1' },
          { entryPointType: 'video', uri: 'https://zoom.us/j/1' },
        ],
      },
    }),
    'primary',
  )!
  expect(zoom.meetUrl).toBe('https://zoom.us/j/1')
  const organizer = toCalendarEvent(
    timed('o', '2026-12-01T10:00:00+08:00', {
      attendees: [{ self: true, organizer: true, responseStatus: 'accepted' }],
    }),
    'primary',
  )!
  expect(organizer.response).toBeNull()
  expect(toCalendarEvent(timed('c', '2026-12-01T10:00:00+08:00', { status: 'cancelled' }), 'primary')).toBeNull()
  expect(
    toCalendarEvent(
      timed('n', '2026-12-01T10:00:00+08:00', {
        attendees: [{ self: true, responseStatus: 'declined' }],
      }),
      'primary',
    ),
  ).toBeNull()
  expect(toCalendarEvent(timed('w', '2026-12-01T10:00:00+08:00', { eventType: 'workingLocation' }), 'primary')).toBeNull()
})

test('GwsCalendar asks gws for single events in the window, sorted by start', async () => {
  const calls: string[][] = []
  const cal = new GwsCalendar(async (args) => {
    calls.push(args)
    return JSON.stringify({
      items: [timed('a', '2026-12-01T10:00:00+08:00'), timed('b', '2026-12-01T10:00:00+08:00', { status: 'cancelled' })],
    })
  })
  const list = await cal.listEvents('primary', new Date('2026-11-30T16:00:00Z'), new Date('2026-12-01T16:00:00Z'))
  expect(list.map((e) => e.id)).toEqual(['a'])
  expect(calls[0].slice(0, 4)).toEqual(['calendar', 'events', 'list', '--params'])
  expect(JSON.parse(calls[0][4])).toEqual({
    calendarId: 'primary',
    timeMin: '2026-11-30T16:00:00.000Z',
    timeMax: '2026-12-01T16:00:00.000Z',
    singleEvents: true,
    orderBy: 'startTime',
    maxResults: 250,
  })
})

test('todayRange is local midnight to next local midnight', () => {
  const [a, b] = todayRange(new Date(2026, 11, 1, 15, 30))
  expect(a).toEqual(new Date(2026, 11, 1))
  expect(b).toEqual(new Date(2026, 11, 2))
})

function fakeCalendar(byId: Record<string, CalendarEvent[] | Error>) {
  return {
    listEvents: async (id: string) => {
      const r = byId[id]
      if (r instanceof Error) throw r
      return r ?? []
    },
  } as unknown as GwsCalendar
}
const ev = (id: string, start: string, allDay = false): CalendarEvent => ({
  id,
  calendarId: 'primary',
  title: id,
  start,
  end: start,
  allDay,
  location: null,
  meetUrl: null,
  htmlLink: null,
  response: null,
})

test('poller merges calendars, dedupes, puts all-day first, and notifies only on change', async () => {
  const changes: CalendarEvent[][] = []
  const shared = ev('m', '2026-12-01T09:00:00+08:00')
  const p = new CalendarPoller({
    calendar: fakeCalendar({
      primary: [ev('late', '2026-12-01T15:00:00+08:00'), shared],
      team: [shared, ev('holiday', '2026-12-01', true)],
    }),
    calendarIds: ['primary', 'team'],
    onChange: (e) => changes.push(e),
  })
  expect(p.status().status).toBe('off')
  await p.tick()
  expect(p.events().map((e) => e.id)).toEqual(['holiday', 'm', 'late'])
  expect(p.status()).toEqual({ status: 'ok', detail: '今天 3 个日程' })
  await p.tick()
  expect(changes).toHaveLength(1)
})

test('poller reports missing gws, login problems, and errors while keeping last events', async () => {
  expect(
    new CalendarPoller({
      calendar: null,
      calendarIds: ['primary'],
      onChange: () => {},
    }).status(),
  ).toEqual({ status: 'off', detail: '本机没有 gws' })

  const byId: Record<string, CalendarEvent[] | Error> = {
    primary: [ev('a', '2026-12-01T10:00:00+08:00')],
  }
  const p = new CalendarPoller({
    calendar: fakeCalendar(byId),
    calendarIds: ['primary'],
    onChange: () => {},
  })
  await p.tick()
  byId.primary = new GwsError('Access denied. No credentials provided.', true)
  await p.tick()
  expect(p.status().status).toBe('off')
  expect(p.status().detail).toContain('gws auth login')
  expect(p.status().login).toBe('gws auth login -s calendar --readonly')
  expect(p.events().map((e) => e.id)).toEqual(['a'])
  byId.primary = new GwsError('Rate limit exceeded', false)
  await p.tick()
  expect(p.status()).toEqual({
    status: 'error',
    detail: 'Rate limit exceeded',
  })

  p.disable('config.yaml 里关掉了')
  byId.primary = []
  await p.tick()
  expect(p.status()).toEqual({ status: 'off', detail: 'config.yaml 里关掉了' })
})

test('guard: gws reads pass, writes count as external', () => {
  expect(isGwsWrite(['calendar', 'events', 'list', '--params', '{}'])).toBe(false)
  expect(isGwsWrite(['calendar', '+agenda'])).toBe(false)
  expect(isGwsWrite(['gmail', 'users', 'messages', 'get', '--params', '{}'])).toBe(false)
  expect(isGwsWrite(['auth', 'login', '-s', 'calendar'])).toBe(false)
  expect(isGwsWrite(['schema', 'calendar.events.insert'])).toBe(false)
  expect(isGwsWrite(['calendar', '+insert', '--summary', 'x'])).toBe(true)
  expect(isGwsWrite(['calendar', 'events', 'insert', '--json', '{}'])).toBe(true)
  expect(isGwsWrite(['calendar', 'events', 'watch', '--json', '{}'])).toBe(true)
  expect(isGwsWrite(['gmail', 'users', 'messages', 'send'])).toBe(true)
  expect(isGwsWrite(['drive', 'files', 'delete', '--params', '{}'])).toBe(true)
  expect(
    classify('Bash', {
      command: "cd ~ && gws calendar events list --params '{}'",
    }).external,
  ).toBe(false)
  expect(
    classify('Bash', {
      command: '~/.local/bin/gws calendar events delete --params \'{"eventId":"1"}\'',
    }).external,
  ).toBe(true)
})
