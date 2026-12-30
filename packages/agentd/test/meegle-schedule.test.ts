import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import type { MeegleItem, Task } from '@personal-agent/protocol'
import { Ledger } from '../src/ledger/ledger.js'
import { meegleKey } from '../src/meegle/develop.js'
import { meegleScheduleKey, startMeegleSchedule } from '../src/meegle/schedule.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'

let ledger: Ledger
beforeEach(async () => {
  const p = resolvePaths(join(await mkdtemp(join(tmpdir(), 'pa-ms-')), 'data'))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
})

const item = (id: string, kind: MeegleItem['kind'], o: Partial<MeegleItem> = {}): MeegleItem => ({
  id, kind, title: `需求${id}`, url: `https://meegle.example/proj/story/detail/${id}`, tag: null, due: null, detail: null, ...o,
})
const items = [
  item('1', 'unscheduled', { title: '【会员】积分兑换问卷', detail: '服务端排期 12-10 ~ 12-11' }),
  item('2', 'untested', { title: '会员画像管理后台', detail: '前端排期 12-14 ~ 12-16 · 节点未开始' }),
  item('3', 'bug'),
]
const deps = (enqueued: Task[]) => ({
  ledger,
  queue: { enqueue: (t: Task) => enqueued.push(t) },
  items: () => items,
  options: { projectKey: 'proj', frontendNode: 'Admin Frontend Development', serverNode: 'Server Development' },
  today: '2026-12-11',
})

test('排期：派一个挂在需求上的任务，提示词带节点、服务端排期、要避开的已排期和写入方式', () => {
  const enqueued: Task[] = []
  const t = startMeegleSchedule('1', deps(enqueued))
  expect(enqueued).toEqual([t])
  expect(t.objectKey).toBe(meegleScheduleKey('1'))
  for (const s of [
    '「【会员】积分兑换问卷」的「Admin Frontend Development」节点排期，直接写进 Meegle',
    '服务端排期 12-10 ~ 12-11',
    '今天是 2026-12-11',
    'meegle workflow get-node --work-item-id 1 --project-key proj',
    '会员画像管理后台：前端排期 12-14 ~ 12-16',
    '代码由 AI 写，估的是我要投入的时间',
    '最小 0.5',
    '每条需求再加 0.5 人天',
    '--schedules',
    '--node-schedule',
    '读一遍',
  ])
    expect(t.prompt).toContain(s)
})

test('排期：不是漏排期、不在列表、已经有任务在跑的都不派', () => {
  const enqueued: Task[] = []
  expect(() => startMeegleSchedule('2', deps(enqueued))).toThrow('不是漏排期')
  expect(() => startMeegleSchedule('9', deps(enqueued))).toThrow('不在 Meegle 列表')
  // 「开始开发」出的计划在等确认：不挡排期
  const dev = ledger.createTask({ source: 'adhoc', objectKey: meegleKey('1'), prompt: 'kickstart', cwd: '/' })
  ledger.updateTask(dev.id, { status: 'waiting_decision' })
  startMeegleSchedule('1', deps(enqueued))
  expect(() => startMeegleSchedule('1', deps(enqueued))).toThrow('已经在排期了')
  expect(enqueued).toHaveLength(1)
})
