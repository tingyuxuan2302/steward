import { expect, test } from 'nsh/test'
import type { ActivityItem, Decision, Task, Todo } from '../../protocol/src/index'
import type { Api } from './net/api'
import { activity, applyStream, attentionReason, attentionText, confirmTasks, decisions, followingDecisions, isAskedByCard, isOrphanTodo, laterTodos, loadSnapshot, openDecisions, resetStore, reviewTasks, waitingTasks, runningChats, sidebarGroups, slackWorking, tasks, todayAttention, todayTodos } from './store'

const item = (id: number): ActivityItem => ({ id, at: '2026-11-26T00:00:00Z', kind: 'action', taskId: null, source: null, text: `a${id}`, link: null })

test('activity from the stream is de-duplicated by id and newest first', () => {
  resetStore()
  applyStream({ type: 'activity', item: item(1) })
  applyStream({ type: 'activity', item: item(2) })
  applyStream({ type: 'activity', item: item(2) })
  expect(activity().map((a) => a.id)).toEqual([2, 1])
})

test('activity keeps at most 500 items', () => {
  resetStore()
  for (let i = 1; i <= 505; i++) applyStream({ type: 'activity', item: item(i) })
  expect(activity().length).toBe(500)
  expect(activity()[0].id).toBe(505)
  expect(activity().at(-1)!.id).toBe(6)
})

test('动作再多也不把别的流水挤掉', () => {
  resetStore()
  applyStream({ type: 'activity', item: { ...item(1), kind: 'task_done' } })
  for (let i = 2; i <= 600; i++) applyStream({ type: 'activity', item: item(i) })
  expect(activity().at(-1)!.id).toBe(1)
})

const now = () => new Date().toISOString()
const act = (id: number, kind: ActivityItem['kind'], taskId: string | null, text: string): ActivityItem => ({ id, at: now(), kind, taskId, source: 'slack', text, link: null })
const task = (id: string, status: Task['status'], o: Partial<Task> = {}): Task => ({
  id, source: 'slack', objectKey: null, prompt: 'Meegle 在 私信 给我发了一条 Slack 消息（https://example.com/x）\n详情', status, summary: null, result: null, error: null,
  sessionId: null, resumePrompt: null, trigger: null, replyTarget: null, cwd: '/', workspace: null, costUsd: null, createdAt: now(), startedAt: null, finishedAt: null, ...o,
})

test('attention leaves out tool errors the agent retried, tasks that later finished, and repeats per task', () => {
  resetStore()
  applyStream({ type: 'task', task: task('ok', 'done') })
  applyStream({ type: 'task', task: task('bad', 'failed') })
  for (const a of [
    act(1, 'action_failed', 'x', 'mcp__agent__add_todo: {"title":"太长"}（失败：too_big）'),
    act(2, 'action_failed', 'ok', 'mcp__claude-in-chrome__javascript_tool: {}（结果未知：agentd 中断）'),
    act(3, 'action_failed', 'bad', 'mcp__slack__send_message: {}（结果未知：agentd 中断）'),
    act(4, 'task_failed', 'bad', 'agentd 重启，任务中断'),
    act(5, 'task_failed', 'ok', '早先失败过'),
  ]) applyStream({ type: 'activity', item: a })
  expect(todayAttention().map((a) => a.id)).toEqual([4])
  expect(attentionText(todayAttention()[0])).toBe('Meegle 在 私信 给我发了一条 Slack 消息：agentd 重启，任务中断')
})

test('失败了没处理的任务隔天还在；从侧边栏移除的不留', () => {
  resetStore()
  const old = '2026-12-01T00:00:00.000Z'
  applyStream({ type: 'task', task: task('bad', 'failed') })
  applyStream({ type: 'task', task: task('gone', 'failed', { dismissedAt: old }) })
  for (const a of [act(1, 'task_failed', 'bad', '崩了'), act(2, 'task_failed', 'gone', '崩了')])
    applyStream({ type: 'activity', item: { ...a, at: old } })
  expect(todayAttention().map((a) => a.id)).toEqual([1])
})

test('重启打断后续上了、现在在等你回话或等别人回复的任务，不再报那次中断；被护栏拦过也不报', () => {
  resetStore()
  applyStream({ type: 'task', task: task('decide', 'waiting_decision') })
  applyStream({ type: 'task', task: task('reply', 'waiting_reply') })
  applyStream({ type: 'task', task: task('bad', 'failed') })
  for (const a of [
    act(1, 'task_failed', 'decide', 'agentd 重启，任务中断'),
    act(2, 'task_failed', 'reply', 'agentd 重启，任务中断'),
    act(3, 'task_failed', 'bad', 'agentd 重启，任务中断'),
    act(4, 'blocked', 'decide', 'Bash: x（已拦截：y）'),
  ]) applyStream({ type: 'activity', item: a })
  expect(todayAttention().map((a) => a.id)).toEqual([3])
})

test('attention speaks plainly about unknown results and leaves out blocks', () => {
  resetStore()
  applyStream({ type: 'activity', item: act(1, 'blocked', null, 'Bash: git push origin master（已拦截：禁止推送到受保护分支 master）') })
  applyStream({ type: 'activity', item: act(2, 'action_failed', 'gone', 'mcp__slack__send_message: {}（结果未知：agentd 中断）') })
  expect(todayAttention().map(attentionText)).toEqual(['agentd 重启时有个 Slack 操作还没返回，不确定生效没有'])
})

test('结果未知的告警写明是哪类操作', () => {
  const reason = (tool: string) => attentionReason(act(1, 'action_failed', null, `${tool}: {"a":"b: c"}（结果未知：agentd 中断）`))
  expect(reason('Bash')).toContain('有个命令还没返回')
  expect(reason('mcp__claude-in-chrome__javascript_tool')).toContain('有个浏览器操作还没返回')
  expect(reason('mcp__agent__send_slack_message')).toContain('Slack 操作还没返回')
  expect(reason('mcp__agent__add_todo')).toContain('Steward 操作还没返回')
  expect(reason('mcp__acme__acme_menu_submit')).toContain('acme 操作还没返回')
  expect(reason('别的')).toContain('有个对外操作还没返回')
})

const instructedDecision = (id: string, taskId: string, answeredAt: string): Decision => ({
  id, taskId, source: 'adhoc', question: id, context: '', suggestion: null, replyTarget: null, workspace: null, openQuestions: [],
  status: 'answered', from: null, answer: { action: 'instruct', text: '继续' }, createdAt: answeredAt, answeredAt,
})

test('following shows one row per task: the latest instruction', () => {
  resetStore()
  applyStream({ type: 'task', task: task('t1', 'running') })
  applyStream({ type: 'decision', decision: instructedDecision('first', 't1', '2026-12-11T07:17:55Z') })
  applyStream({ type: 'decision', decision: instructedDecision('second', 't1', '2026-12-11T07:42:07Z') })
  expect(followingDecisions().map((d) => d.id)).toEqual(['second'])
})

test('Meegle 评论派的任务和 Slack 消息一样算自动处理的，不算你开的对话', () => {
  resetStore()
  applyStream({ type: 'task', task: task('t1', 'running', { source: 'meegle' }) })
  expect(slackWorking().map((t) => t.id)).toEqual(['t1'])
  expect(runningChats()).toEqual([])
})

test('Slack 来的任务点了「确认开发」：算你交代的，进「它在做」，不再归到自动处理的 Slack 消息', () => {
  resetStore()
  applyStream({ type: 'task', task: task('t1', 'running', { source: 'slack' }) })
  expect(slackWorking().map((t) => t.id)).toEqual(['t1'])
  const d = instructedDecision('dev', 't1', '2026-12-24T02:22:11Z')
  applyStream({ type: 'decision', decision: { ...d, answer: { action: 'develop', text: '按方案改' } } })
  expect(followingDecisions().map((x) => x.id)).toEqual(['dev'])
  expect(slackWorking()).toEqual([])
  applyStream({ type: 'task', task: task('t1', 'done', { source: 'slack' }) })
  expect(followingDecisions()).toEqual([])
})

test('「确认开发」另起了任务：跟着新任务走，原任务收尾了也还在「它在做」', () => {
  resetStore()
  applyStream({ type: 'task', task: task('origin', 'done', { source: 'slack' }) })
  applyStream({ type: 'task', task: task('dev', 'running') })
  const d = instructedDecision('d1', 'origin', '2026-12-24T02:22:11Z')
  applyStream({ type: 'decision', decision: { ...d, answer: { action: 'develop', text: '按方案改', devTaskId: 'dev' } } })
  expect(followingDecisions().map((x) => x.id)).toEqual(['d1'])
  applyStream({ type: 'task', task: task('dev', 'done') })
  expect(followingDecisions()).toEqual([])
})

test('拉快照的过程中推来的卡片和任务比快照新：不被盖掉，刚答完的也不会又冒出来', async () => {
  resetStore()
  const card = (id: string, status: Decision['status']): Decision => ({
    id, taskId: 't', source: 'adhoc', from: null, question: id, context: '', suggestion: null, replyTarget: null, status, answer: null, createdAt: now(), answeredAt: null, workspace: null, openQuestions: [],
  })
  let release = () => {}
  const slow = new Promise<never[]>((r) => (release = () => r([])))
  const confirm = { tool: 'Bash', toolUseId: 'u1', reason: 'r', detail: 'd', at: now() }
  const api = {
    state: async () => ({}), activity: async () => [], tasks: async () => [task('t', 'running')],
    decisions: async (s?: string) => (s === 'answered' ? [] : [card('answered-meanwhile', 'pending'), card('untouched', 'pending')]),
    todos: async () => [], calendar: async () => null, meegle: async () => null, sidebarTasks: async () => null,
    branches: () => slow, openFailures: async () => [], taskActivity: async () => [], unreviewedTasks: async () => [],
  } as unknown as Api
  const loading = loadSnapshot(api)
  applyStream({ type: 'decision', decision: card('new', 'pending') })
  applyStream({ type: 'decision', decision: card('answered-meanwhile', 'answered') })
  applyStream({ type: 'task', task: task('t', 'running', { pendingConfirm: confirm } as Partial<Task>) })
  release()
  await loading
  expect(decisions().map((d) => d.id).sort()).toEqual(['new', 'untouched'])
  expect(tasks().get('t')?.pendingConfirm).toEqual(confirm)
})

test('全局任务（不挂 worktree 和需求）和普通任务一样显示：在跑、做完待确认都平铺在侧边栏（不归项目），确认后不占行；Slack 的不进', () => {
  resetStore()
  const t = task('disk', 'running', { source: 'adhoc', prompt: '优化下磁盘空间' })
  applyStream({ type: 'task', task: t })
  applyStream({ type: 'task', task: task('dm', 'running') })
  const rows = () => sidebarGroups().map((g) => [g.repo, g.title, g.tasks.map((x) => x.id)])
  expect(rows()).toEqual([['', '优化下磁盘空间', ['disk']]])
  expect(runningChats().map((x) => x.id)).toEqual(['disk'])
  applyStream({ type: 'task', task: { ...t, status: 'done', reviewedAt: null } })
  expect(rows()).toEqual([['', '优化下磁盘空间', ['disk']]])
  applyStream({ type: 'task', task: { ...t, status: 'done', reviewedAt: now() } })
  expect(rows()).toEqual([])
})

test('从侧边栏移除了的对话：做完的、在等的、卡片、待办都不列；还有别的对话留着、手动加的待办照常', () => {
  resetStore()
  const removedAt = now()
  const gone = { dismissedAt: removedAt }
  for (const t of [
    task('done-gone', 'done', { reviewedAt: null, ...gone }), task('done', 'done', { reviewedAt: null }),
    task('wait-gone', 'waiting_reply', gone), task('wait', 'waiting_reply'),
    task('ask-gone', 'waiting_decision', gone), task('ask', 'waiting_decision'),
  ]) applyStream({ type: 'task', task: t })
  for (const id of ['ask-gone', 'ask'])
    applyStream({ type: 'decision', decision: { id, taskId: id, source: 'adhoc', from: null, question: id, context: '', suggestion: null, replyTarget: null, status: 'pending', answer: null, createdAt: now(), answeredAt: null, workspace: null, openQuestions: [] } })
  expect(reviewTasks().map((t) => t.id)).toEqual(['done'])
  expect(waitingTasks().map((t) => t.id)).toEqual(['wait'])
  expect(openDecisions().map((d) => d.id)).toEqual(['ask'])

  const todo = (taskId: string | null, work: string | null, due: string | null = null) =>
    ({ id: `${taskId}-${work}`, taskId, title: '看效果', detail: null, link: null, due, status: 'open', createdAt: removedAt, work: work ? { taskId: work, status: 'done' } : null }) as Todo
  expect(isOrphanTodo(todo('done-gone', null))).toBe(true)
  // 移除之后你又从回溯点进去标记的待办：照常列
  expect(isOrphanTodo({ ...todo('done-gone', null), createdAt: '2999-01-01T00:00:00.000Z' })).toBe(false)
  expect(isOrphanTodo(todo('done-gone', 'wait-gone'))).toBe(true)
  expect(isOrphanTodo(todo('done-gone', 'done'))).toBe(false)
  expect(isOrphanTodo(todo('done', 'done-gone'))).toBe(false)
  expect(isOrphanTodo(todo(null, 'done-gone'))).toBe(false)
  applyStream({ type: 'todo', todo: todo('done-gone', null, '2999-01-01') })
  expect(laterTodos()).toEqual([])

  // 又跑起来（agentd 会清掉移除标记）、再做完：重新列出来
  applyStream({ type: 'task', task: task('done-gone', 'done', { reviewedAt: null, dismissedAt: null }) })
  expect(reviewTasks().map((t) => t.id).sort()).toEqual(['done', 'done-gone'])
  expect(laterTodos().length).toBe(1)
})

test('以后才截止、但活已经停在 worktree 里等你接的待办：今天就列；它接着跑、或没有 worktree 的仍收起', () => {
  resetStore()
  const workspace = { path: '/wt/m-24100025-preview', repo: 'fe', repoPath: '/fe', branch: 'feat/m-24100025-preview', exists: true } as Task['workspace']
  const todo = (id: string, taskId: string) =>
    ({ id, taskId, title: '看效果', detail: null, link: null, due: '2999-01-01', status: 'open', createdAt: now(), work: null }) as Todo
  applyStream({ type: 'task', task: task('dev', 'waiting_you', { workspace }) })
  applyStream({ type: 'task', task: task('note', 'waiting_you') })
  applyStream({ type: 'todo', todo: todo('t-dev', 'dev') })
  applyStream({ type: 'todo', todo: todo('t-note', 'note') })
  expect(todayTodos().map((t) => t.id)).toEqual(['t-dev'])
  expect(laterTodos().map((t) => t.id)).toEqual(['t-note'])
  applyStream({ type: 'task', task: task('dev', 'running', { workspace }) })
  expect(todayTodos()).toEqual([])
})

test('待办交给的对话正拿卡片问你：待办不另列一项；卡片答完、或是别的对话留的待办，照常列', () => {
  resetStore()
  const todo = (o: Partial<Todo>) => ({ id: 'x', taskId: 't', title: '跟进：环境已建好', work: null, status: 'open', createdAt: now(), ...o }) as unknown as Todo
  const mine = todo({ work: { taskId: 't', status: 'waiting_decision' } as Todo['work'] })
  const card = { id: 'd', taskId: 't', question: '走哪个方向？', status: 'pending', createdAt: now() } as unknown as Decision
  applyStream({ type: 'task', task: task('t', 'waiting_decision') })
  applyStream({ type: 'decision', decision: card })
  expect(isAskedByCard(mine)).toBe(true)
  // 还没交给它做、要你自己动手的，和卡片是两件事
  expect(isAskedByCard(todo({}))).toBe(false)
  applyStream({ type: 'decision', decision: { ...card, status: 'answered' } })
  expect(isAskedByCard(mine)).toBe(false)
})

test('按你的指示在做的对话弹了确认框：只在「待你处理」列一行等你确认，不再同时算「它在做」；点完接着做再回来', () => {
  resetStore()
  const t = task('t1', 'running')
  applyStream({ type: 'task', task: t })
  applyStream({ type: 'decision', decision: instructedDecision('d1', 't1', '2026-12-30T03:08:45Z') })
  expect(followingDecisions().map((d) => d.id)).toEqual(['d1'])
  const pendingConfirm = { tool: 'mcp__agent__send_slack_message', detail: 'message: hi', at: now() } as unknown as Task['pendingConfirm']
  applyStream({ type: 'task', task: { ...t, pendingConfirm } })
  expect(followingDecisions()).toEqual([])
  expect(confirmTasks().map((x) => x.id)).toEqual(['t1'])
  applyStream({ type: 'task', task: t })
  expect(followingDecisions().map((d) => d.id)).toEqual(['d1'])
})

test('定了提醒的待办和加它的那张卡片：到点前收起，到点都回来；之后新发的卡片、交给它在做的、会议不受影响', () => {
  resetStore()
  const card = { id: 'd', taskId: 't', question: '接口从哪拿？', status: 'pending', createdAt: '2026-12-30T07:00:00.000Z' } as unknown as Decision
  const todo = (o: Partial<Todo> = {}) =>
    ({ id: 'x', taskId: 't', title: '看接口', detail: null, link: null, due: null, status: 'open', work: null, createdAt: '2026-12-30T08:00:00.000Z', remindAt: '2999-01-08T02:00:00.000Z', remindedAt: null, ...o }) as unknown as Todo
  applyStream({ type: 'task', task: task('t', 'waiting_decision') })
  applyStream({ type: 'decision', decision: card })
  applyStream({ type: 'todo', todo: todo() })
  expect(openDecisions()).toEqual([])
  expect(todayTodos()).toEqual([])
  expect(laterTodos().map((t) => t.id)).toEqual(['x'])
  applyStream({ type: 'decision', decision: { ...card, id: 'new', createdAt: '2026-12-30T09:00:00.000Z' } })
  expect(openDecisions().map((d) => d.id)).toEqual(['new'])
  applyStream({ type: 'todo', todo: todo({ work: { taskId: 'w', status: 'running' } as Todo['work'] }) })
  expect(todayTodos().map((t) => t.id)).toEqual(['x'])
  applyStream({ type: 'todo', todo: todo({ title: '参加需求评审会' }) })
  expect(todayTodos().map((t) => t.id)).toEqual(['x'])
  applyStream({ type: 'todo', todo: todo({ remindedAt: '2999-01-08T02:00:01.000Z' }) })
  expect(openDecisions().map((d) => d.id).sort()).toEqual(['d', 'new'])
  expect(todayTodos().map((t) => t.id)).toEqual(['x'])
  expect(laterTodos()).toEqual([])
})
