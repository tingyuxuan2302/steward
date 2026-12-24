import { expect, test } from 'nsh/test'
import { formatRemind, formatResetIn, guessRemindAt, promptTitle, taskMeegle } from './format'

test('斜杠命令开头的派活取「需求：」行当标题，去掉括号里的编号和排期', () => {
  const p = '/bo-meegle-dev-kickstart https://project.larksuite.com/acme/story/detail/24100021\n\n需求：门店大屏适配（Meegle 24100021，前端排期 12-09 ~ 12-09 · 节点未开始）\n\n这一轮只出计划'
  expect(promptTitle(p)).toBe('门店大屏适配')
})

test('只有斜杠命令和链接时退回 Meegle 需求号', () => {
  expect(promptTitle('/bo-meegle-dev-kickstart https://project.larksuite.com/acme/story/detail/24100022')).toBe('需求 24100022')
})

test('斜杠命令后有正文时取第一行正文', () => {
  expect(promptTitle('/foo\nhttps://x.com/a\n看一下这个页面的报错')).toBe('看一下这个页面的报错')
})

test('「要做的事：」优先于首行', () => {
  expect(promptTitle('你在 /a/b 开发一件事（已有 worktree）。\n\n要做的事：把空结果合成一种')).toBe('把空结果合成一种')
})

test('普通 prompt 取首行', () => {
  expect(promptTitle('我的待办：看接口\n\n说明：xx')).toBe('我的待办：看接口')
})

test('「需求：」后面只是链接时不拿来当标题', () => {
  expect(promptTitle('我的待办：看用户中心接口\n\n说明：\n需求：https://project.larksuite.com/acme/story/detail/24100020')).toBe('我的待办：看用户中心接口')
})

test('派缺陷的列表行去掉列表符号、链接和关联需求', () => {
  const p = '/bo-meegle-bug-fix 下面 2 条缺陷一起处理：\n- https://project.larksuite.com/acme/issue/detail/24100023 P1 【CRM】下拉为暂无数据（关联需求 【CRM】任务中心 m-24100024）\n- https://x.com/2 P2 别的'
  expect(promptTitle(p)).toBe('P1 【CRM】下拉为暂无数据')
})

test('formatResetIn', () => {
  const now = new Date('2026-12-09T03:00:00Z')
  expect(formatResetIn('2026-12-09T03:48:30Z', now)).toBe('48m')
  expect(formatResetIn('2026-12-09T05:10:00Z', now)).toBe('2h10m')
  expect(formatResetIn('2026-12-14T12:00:00Z', now)).toBe('5d 9h')
  expect(formatResetIn('2026-12-09T02:00:00Z', now)).toBe('0m')
  expect(formatResetIn(null, now)).toBe('')
})

test('换 worktree 接着做的任务取原来交代的事', () => {
  const p = '你在 /a/wt 接着做一件事（已有 worktree，fe · 分支 feat/x）。\n这件事之前在 /a 做过一轮（任务 t1），我把它换到这里继续。\n\n原来交代的事：\n修一下导出按钮的文案\n\n规则：'
  expect(promptTitle(p)).toBe('修一下导出按钮的文案')
})

test('taskMeegle：objectKey / 分支名认需求，提示词里的链接和「缺陷 #id」认缺陷，两个都有就都列', () => {
  const base = 'https://project.larksuite.com/acme'
  const ws = (branch: string) => ({ branch })
  expect(taskMeegle({ prompt: 'x', objectKey: 'meegle:111', workspace: null }, [], base)).toEqual([{ id: '111', kind: 'story', url: `${base}/story/detail/111`, title: null }])
  expect(taskMeegle({ prompt: 'x', objectKey: null, workspace: ws('feat/m-24100009-store-text') }, [{ id: '24100009', url: 'https://m/s/24100009', title: '营业时间' }], base)).toEqual([{ id: '24100009', kind: 'story', url: 'https://m/s/24100009', title: '营业时间' }])
  expect(taskMeegle({ prompt: '/bo-meegle-bug-fix\n- https://project.larksuite.com/acme/issue/detail/24100023 P1 x', objectKey: null, workspace: null }, [], null)).toEqual([{ id: '24100023', kind: 'issue', url: 'https://project.larksuite.com/acme/issue/detail/24100023', title: null }])
  // 在需求分支上修缺陷：需求和缺陷都列，需求在前
  expect(taskMeegle({ prompt: '我的待办：缺陷 #24100019：提交、发 canary1', objectKey: null, workspace: ws('m-24100004-shop-import') }, [], base)).toEqual([
    { id: '24100004', kind: 'story', url: `${base}/story/detail/24100004`, title: null },
    { id: '24100019', kind: 'issue', url: `${base}/issue/detail/24100019`, title: null },
  ])
  // 同一缺陷链接 + 文字各提一次只算一个
  expect(taskMeegle({ prompt: '缺陷 #24100023 https://p/acme/issue/detail/24100023', objectKey: null, workspace: null }, [], null)).toEqual([{ id: '24100023', kind: 'issue', url: 'https://p/acme/issue/detail/24100023', title: null }])
  expect(taskMeegle({ prompt: 'x', objectKey: null, workspace: ws('feat/other') }, [], base)).toEqual([])
  expect(taskMeegle({ prompt: 'x', objectKey: 'meegle:1', workspace: null }, [], null)).toEqual([])
})


// 2026-12-15 是周二
const BASE = new Date(2026, 11, 15, 11, 45)

test('提醒时间优先用写明的日期，没说几点就上午 10 点', () => {
  const q = '阿哲提出：门店去旧字段（m-24100018）本周末上线，后台前端下周一（12/21）发布，你同意这个发布排期吗？'
  expect(guessRemindAt([q, '最近提交 2026-12-14「门店」'], BASE, BASE)).toBe('2026-12-21T10:00')
})

test('写明的日期后面跟着几点', () => {
  expect(guessRemindAt(['周四 12月17日 下午3点半 评审'], BASE, BASE)).toBe('2026-12-17T15:30')
  expect(guessRemindAt(['2026-12-18 14:00 发 sit'], BASE, BASE)).toBe('2026-12-18T14:00')
})

test('相对说法按卡片创建的那天推，已经过去的跳过', () => {
  expect(guessRemindAt(['下周一发布'], BASE, BASE)).toBe('2026-12-21T10:00')
  expect(guessRemindAt(['这周五 18:00 前给个结论'], BASE, BASE)).toBe('2026-12-18T18:00')
  expect(guessRemindAt(['明天'], BASE, BASE)).toBe('2026-12-16T10:00')
  expect(guessRemindAt(['周一已经发了', '12/14 提交过'], BASE, BASE)).toBeNull()
  expect(guessRemindAt(['没有时间', null], BASE, BASE)).toBeNull()
})

test('提醒时间的显示', () => {
  expect(formatRemind(new Date(2026, 11, 15, 16, 0).toISOString(), BASE)).toEqual({ text: '今天 16:00', due: false })
  expect(formatRemind(new Date(2026, 11, 16, 9, 5).toISOString(), BASE)).toEqual({ text: '明天 09:05', due: false })
  expect(formatRemind(new Date(2026, 11, 21, 10, 0).toISOString(), BASE)).toEqual({ text: '12/21 10:00', due: false })
  expect(formatRemind(new Date(2026, 11, 15, 9, 0).toISOString(), BASE).due).toBe(true)
})
