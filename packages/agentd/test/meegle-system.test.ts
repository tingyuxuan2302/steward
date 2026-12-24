import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { MeegleItem } from '@personal-agent/protocol'
import { SystemPins, guessSystem } from '../src/meegle/system.js'

const PATTERNS = { new: '新后台|console', old: 'CRM|老后台|【后台】' }

const bug = (id: string, title: string, story: string | null = null): MeegleItem => ({
  id, kind: 'bug', title, url: '', tag: 'P1', due: null, detail: null, story: story ? { id: '9', name: story } : null,
})

test('guess: 按配置的正则认新 / 老系统，新的优先，都不像或没配为 null', () => {
  expect(guessSystem(bug('1', '【新后台订单撤销】新建弹窗不回撤'), PATTERNS)).toBe('new')
  expect(guessSystem(bug('2', '表单校验不对', '新后台优化-订单需求'), PATTERNS)).toBe('new')
  expect(guessSystem(bug('3', '【CRM】客户列表筛选失效'), PATTERNS)).toBe('old')
  expect(guessSystem(bug('4', '【商家导入】【后台】模板下载失败'), PATTERNS)).toBe('old')
  // 新系统的关键词优先
  expect(guessSystem(bug('5', '【后台】新后台 列表页'), PATTERNS)).toBe('new')
  expect(guessSystem(bug('7', '【CRM】x'), {})).toBeNull()
  expect(guessSystem(bug('6', 'App 端行情刷新慢'), PATTERNS)).toBeNull()
})

test('pins override the guess, persist to disk, and null restores the guess', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'pa-sys-')), 'meegle-system.json')
  const pins = new SystemPins(file, PATTERNS)
  const items = [bug('1', '【新后台】a'), bug('2', 'App 端'), { ...bug('3', 'x'), kind: 'untested' as const }]
  expect(pins.apply(items).map((i) => [i.system, i.systemPinned])).toEqual([['new', false], [null, false], [undefined, undefined]])
  await pins.set(['1', '2'], 'old')
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ 1: 'old', 2: 'old' })
  // 重开读得回来
  const again = new SystemPins(file, PATTERNS)
  expect(again.apply(items).slice(0, 2).map((i) => [i.system, i.systemPinned])).toEqual([['old', true], ['old', true]])
  await again.set(['1'], null)
  expect(again.apply(items)[0]).toMatchObject({ system: 'new', systemPinned: false })
})

test('apply tags each bug with the main repo of its system; unknown system or unconfigured repo is null', () => {
  const pins = new SystemPins(join(tmpdir(), 'pa-sys-none', 'meegle-system.json'), PATTERNS)
  const items = [bug('1', '【新后台】a'), bug('2', '【CRM】b'), bug('3', 'App 端')]
  expect(pins.apply(items, { new: 'shop-console-1', old: 'shop-admin' }).map((i) => i.repo)).toEqual(['shop-console-1', 'shop-admin', null])
  expect(pins.apply(items, { new: 'shop-console-1' }).map((i) => i.repo)).toEqual(['shop-console-1', null, null])
})
