import { expect, test } from 'vitest'
import { UsagePoller, parseUsage } from '../src/usage.js'

const RAW = {
  five_hour: { utilization: 20.6, resets_at: '2026-12-09T06:49:59+00:00' },
  seven_day: { utilization: 37, resets_at: '2026-12-13T20:59:59+00:00' },
  limits: [
    { kind: 'session', percent: 21, resets_at: '2026-12-09T06:49:59+00:00', scope: null },
    { kind: 'weekly_scoped', percent: 2, resets_at: '2026-12-13T20:59:59+00:00', scope: { model: { display_name: 'Fable' } } },
  ],
}
const NOW = new Date('2026-12-09T03:00:00Z')

test('parseUsage 取 5h / 7d 和按模型的周额度', () => {
  expect(parseUsage(RAW, NOW)).toEqual({
    fiveHour: { percent: 21, resetsAt: '2026-12-09T06:49:59+00:00' },
    sevenDay: { percent: 37, resetsAt: '2026-12-13T20:59:59+00:00' },
    models: [{ name: 'Fable', percent: 2, resetsAt: '2026-12-13T20:59:59+00:00' }],
    fetchedAt: NOW.toISOString(),
    error: null,
  })
})

test('拉取失败时保留上一次数字、标出错因；数字没变不算变化', async () => {
  let fail = false
  const p = new UsagePoller({
    token: async () => 't',
    fetchUsage: async () => {
      if (fail) throw new Error('boom')
      return RAW
    },
    now: () => NOW,
  })
  expect(await p.tick()).toBe(true)
  expect(await p.tick()).toBe(false)
  fail = true
  expect(await p.tick()).toBe(true)
  expect(p.usage()).toMatchObject({ fiveHour: { percent: 21 }, error: 'boom' })
})

test('没有登录凭据', async () => {
  const p = new UsagePoller({ token: async () => null, now: () => NOW })
  await p.tick()
  expect(p.usage()).toMatchObject({ fiveHour: null, models: [], error: '本机没有 Claude Code 登录凭据' })
})
