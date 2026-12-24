import { expect, test } from 'nsh/test'
import type { Worktree } from '../../protocol/src/index'
import { guessWorktree, meegleIdsIn, slackChannelsIn } from './views/WorktreePicker'

const wt = (path: string, meegleId: string | null, lastCommitAt: string, main = false): Worktree => ({
  repo: 'shop-admin',
  repoPath: '/r/shop-admin',
  path,
  branch: meegleId ? `feat/m-${meegleId}-x` : 'master',
  main,
  meegleId,
  lastCommitAt,
  lastSubject: null,
  dirty: 0,
})

const LIST = [wt('/r/shop-admin', null, '2026-12-07', true), wt('/wt/m-24100004-shop-import', '24100004', '2026-12-05'), wt('/wt/m-24100005-vip', '24100005', '2026-12-06')]
const TODO = '换 商家导入「模板下载」文件\n文件：https://acme.slack.com/archives/C0EXAMPLE01/p1796641832130599'

test('从 Slack 链接里认出频道，私信不算', () => {
  expect(slackChannelsIn(`${TODO}\nhttps://x.slack.com/archives/D012345678/p1`)).toEqual(['C0EXAMPLE01'])
})

test('文字里没有需求号时，按消息所在需求群绑定的需求号找 worktree', () => {
  const bound = (c: string) => (c === 'C0EXAMPLE01' ? ['24100004'] : [])
  expect(guessWorktree(LIST, TODO, { bound })?.path).toBe('/wt/m-24100004-shop-import')
  expect(guessWorktree(LIST, TODO, { bound: () => [] })).toBeNull()
})

test('文字里直接写的需求号优先于群绑定的', () => {
  const bound = () => ['24100004']
  expect(guessWorktree(LIST, `${TODO}\n顺带看下 m-24100005`, { bound })?.path).toBe('/wt/m-24100005-vip')
})

const BUG_TODO = '缺陷 #24100019：提交、发 canary1 实测、回写评论\nhttps://acme.slack.com/archives/D0EXAMPLE02/p1796976376774529'
const none = { bound: () => [], storyOf: () => null }

test('认出「缺陷 #id」「需求 id」写法', () => {
  expect(meegleIdsIn(BUG_TODO)).toEqual(['24100019'])
  expect(meegleIdsIn('需求 24100004 的导入')).toEqual(['24100004'])
})

test('缺陷号没有对应 worktree 时，按它的关联需求找', () => {
  const storyOf = (id: string) => (id === '24100019' ? '24100004' : null)
  expect(guessWorktree(LIST, BUG_TODO, { ...none, storyOf })?.path).toBe('/wt/m-24100004-shop-import')
})

test('文字里认不出时，退到原对话所在的 worktree；原对话在主仓或已不存在的目录不算', () => {
  expect(guessWorktree(LIST, BUG_TODO, { ...none, originPath: '/wt/m-24100005-vip' })?.path).toBe('/wt/m-24100005-vip')
  expect(guessWorktree(LIST, BUG_TODO, { ...none, originPath: '/r/shop-admin' })).toBeNull()
  expect(guessWorktree(LIST, BUG_TODO, { ...none, originPath: '/wt/gone' })).toBeNull()
})

test('文字里的需求号优先于原对话的 worktree', () => {
  expect(guessWorktree(LIST, `${BUG_TODO}\nm-24100004`, { ...none, originPath: '/wt/m-24100005-vip' })?.path).toBe('/wt/m-24100004-shop-import')
})

test('缺陷关联的需求没有自己的 worktree、提交做在别的分支上时，按分支提交里写的号找；分支名命中的优先', () => {
  const host = { ...wt('/wt/m-24100024-task-center', '24100024', '2026-12-11'), relatedMeegleIds: ['24100016'] }
  const list = [...LIST, host]
  const text = 'https://project.larksuite.com/acme/issue/detail/24100032 会话结束后沟通摘要未同步回传到CRM'
  const storyOf = (id: string) => (id === '24100032' ? '24100016' : null)
  expect(guessWorktree(list, text, { ...none, storyOf })?.path).toBe('/wt/m-24100024-task-center')
  expect(guessWorktree([...list, wt('/wt/m-24100016-n2n', '24100016', '2026-12-01')], text, { ...none, storyOf })?.path).toBe('/wt/m-24100016-n2n')
})
