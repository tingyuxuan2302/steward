import { expect, test } from 'nsh/test'
import type { ActivityItem, Decision, Task } from '../../protocol/src/index'
import { activity, applyStream, attentionText, followingDecisions, resetStore, slackWorking, todayAttention } from './store'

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

test('失败了没处理的任务隔天还在；从侧边栏移除的、昨天的拦截不留', () => {
  resetStore()
  const old = '2026-12-01T00:00:00.000Z'
  applyStream({ type: 'task', task: task('bad', 'failed') })
  applyStream({ type: 'task', task: task('gone', 'failed', { dismissedAt: old }) })
  applyStream({ type: 'task', task: task('wait', 'waiting_decision') })
  for (const a of [act(1, 'task_failed', 'bad', '崩了'), act(2, 'task_failed', 'gone', '崩了'), act(3, 'blocked', 'wait', 'Bash: x（已拦截：y）')])
    applyStream({ type: 'activity', item: { ...a, at: old } })
  expect(todayAttention().map((a) => a.id)).toEqual([1])
})

test('attention speaks plainly about blocks and unknown results', () => {
  resetStore()
  applyStream({ type: 'activity', item: act(1, 'blocked', null, 'Bash: git push origin master（已拦截：禁止推送到受保护分支 master）') })
  applyStream({ type: 'activity', item: act(2, 'action_failed', 'gone', 'mcp__slack__send_message: {}（结果未知：agentd 中断）') })
  expect(todayAttention().map(attentionText)).toEqual(['agentd 重启时有个对外操作还没返回，不确定生效没有', '被拦截：禁止推送到受保护分支 master'])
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
