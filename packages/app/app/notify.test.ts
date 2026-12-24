import { expect, test } from 'nsh/test'
import type { AgentState, Decision, Task, Todo } from '../../protocol/src/index'
import { route } from './nav'
import { loginNotices, noticeFor, openNotice, type Notice } from './notify'
import { applyStream, resetStore, setNoticeSink } from './store'

const task = (o: Partial<Task> = {}): Task => ({
  id: 't1', source: 'adhoc', objectKey: null, prompt: '总结今天的 MR', status: 'running', summary: null, result: null, error: null,
  sessionId: null, resumePrompt: null, trigger: null, replyTarget: null, cwd: '/', workspace: null, costUsd: null, createdAt: '2026-12-01T00:00:00Z', startedAt: null, finishedAt: null, ...o,
})
const decision = (o: Partial<Decision> = {}): Decision => ({
  id: 'd1', taskId: 't1', source: 'slack', question: '要不要答应周五上线？', context: '', suggestion: null, replyTarget: null, workspace: null, openQuestions: [],
  status: 'pending', from: '产品', answer: null, createdAt: '2026-12-01T00:00:00Z', answeredAt: null, ...o,
})

test('a task you dispatched finishing shows its summary', () => {
  const n = noticeFor({ type: 'task', task: task({ status: 'done', summary: '列了 3 个 MR' }) }, { task: task() })
  expect(n).toEqual({ show: { id: 'task:t1', title: '做完了，等你确认：总结今天的 MR', body: '列了 3 个 MR' } })
})

test('a failed task shows its error, any source', () => {
  const n = noticeFor({ type: 'task', task: task({ source: 'slack', status: 'failed', error: 'exit 1' }) }, { task: task({ source: 'slack' }) })
  expect(n).toEqual({ show: { id: 'task:t1', title: '任务失败：总结今天的 MR', body: 'exit 1' } })
})

test('no notice for slack tasks done, cancels, network errors, repeats or unknown tasks', () => {
  expect(noticeFor({ type: 'task', task: task({ source: 'slack', status: 'done' }) }, { task: task({ source: 'slack' }) })).toBe(null)
  expect(noticeFor({ type: 'task', task: task({ status: 'cancelled' }) }, { task: task() })).toBe(null)
  expect(noticeFor({ type: 'task', task: task({ status: 'failed', error: 'fetch failed' }) }, { task: task() })).toBe(null)
  expect(noticeFor({ type: 'task', task: task({ status: 'done' }) }, { task: task({ status: 'done' }) })).toBe(null)
  expect(noticeFor({ type: 'task', task: task({ status: 'done' }) }, {})).toBe(null)
  expect(noticeFor({ type: 'task', task: task({ status: 'waiting_decision' }) }, { task: task() })).toBe(null)
})

test('a new pending decision shows once, and is taken back when answered', () => {
  expect(noticeFor({ type: 'decision', decision: decision() }, {})).toEqual({
    show: { id: 'decision:d1', title: '待你决定 · 产品', body: '要不要答应周五上线？' },
  })
  expect(noticeFor({ type: 'decision', decision: decision() }, { decision: decision() })).toBe(null)
  expect(noticeFor({ type: 'decision', decision: decision({ status: 'answered' }) }, { decision: decision() })).toEqual({ close: 'decision:d1' })
})

test('the store hands stream changes to the sink with what it knew before', () => {
  resetStore()
  const got: Notice[] = []
  setNoticeSink((n) => got.push(n))
  applyStream({ type: 'task', task: task() })
  applyStream({ type: 'task', task: task({ status: 'done', summary: '好了' }) })
  applyStream({ type: 'decision', decision: decision() })
  applyStream({ type: 'decision', decision: decision() })
  setNoticeSink(null)
  expect(got.map((n) => ('show' in n ? n.show.id : `close ${n.close}`))).toEqual(['task:t1', 'decision:d1'])
})

test('pressing a notice opens the matching conversation; today when there is none', () => {
  resetStore()
  openNotice('task:t1')
  expect(route()).toEqual({ name: 'task', id: 't1' })
  openNotice('decision:gone')
  expect(route()).toEqual({ name: 'today' })
  applyStream({ type: 'decision', decision: decision({ taskId: 't7' }) })
  openNotice('decision:d1')
  expect(route()).toEqual({ name: 'task', id: 't7' })
  applyStream({ type: 'todo', todo: todo({ taskId: 't8' }) })
  openNotice('todo:o1')
  expect(route()).toEqual({ name: 'task', id: 't8' })
  applyStream({ type: 'todo', todo: todo({ taskId: null }) })
  openNotice('todo:o1')
  expect(route()).toEqual({ name: 'today' })
  resetStore()
})

test('你自己标记完成的不弹；做完的你确认了、或停下来的又接着跑了，收回通知', () => {
  const at = '2026-12-02T00:00:00Z'
  expect(noticeFor({ type: 'task', task: task({ status: 'done', reviewedAt: at }) }, { task: task({ status: 'waiting_reply' }) })).toBe(null)
  // 待办交给它做的：agentd 直接记为看过，但确实是刚跑完，要告诉你
  expect(noticeFor({ type: 'task', task: task({ status: 'done', reviewedAt: at, summary: '好了' }) }, { task: task() })).toEqual({
    show: { id: 'task:t1', title: '做完了，等你确认：总结今天的 MR', body: '好了' },
  })
  expect(noticeFor({ type: 'task', task: task({ status: 'done', reviewedAt: at }) }, { task: task({ status: 'done', reviewedAt: null }) })).toEqual({ close: 'task:t1' })
  expect(noticeFor({ type: 'task', task: task({ status: 'queued' }) }, { task: task({ status: 'waiting_you' }) })).toEqual({ close: 'task:t1' })
})

test('a dialog waiting in the terminal notifies once, and is pulled back when answered', () => {
  const c = { tool: 'mcp__plugin_slack_slack__slack_send_message', toolUseId: 'u1', reason: '要你确认', detail: 'message: hi', at: '2026-12-01T00:01:00Z' }
  expect(noticeFor({ type: 'task', task: task({ pendingConfirm: c }) }, { task: task() })).toEqual({
    show: { id: 'task:t1', title: '等你确认：slack_send_message', body: '总结今天的 MR · message: hi' },
  })
  expect(noticeFor({ type: 'task', task: task({ pendingConfirm: c }) }, { task: task({ pendingConfirm: c }) })).toBe(null)
  expect(noticeFor({ type: 'task', task: task() }, { task: task({ pendingConfirm: c }) })).toEqual({ close: 'task:t1' })
  // 结束时一起清掉：任务完成的通知替换它
  expect(noticeFor({ type: 'task', task: task({ status: 'done', summary: '发了' }) }, { task: task({ pendingConfirm: c }) })).toEqual({
    show: { id: 'task:t1', title: '做完了，等你确认：总结今天的 MR', body: '发了' },
  })
})

const agentState = (o: Partial<AgentState> = {}): AgentState => ({
  paused: false, running: 0, queued: 0, decisions: 0, version: '0.1.0',
  slack: { status: 'ok', detail: null }, calendar: { status: 'ok', detail: null }, meegle: { status: 'ok', detail: null }, ...o,
})
const meegleOff = { status: 'off' as const, detail: 'meegle 未登录', login: 'meegle auth login' }

test('登录刚失效弹一次，一直失效不重复弹，登上后收回', () => {
  const shown = loginNotices(agentState(), agentState({ meegle: meegleOff }))
  expect(shown).toHaveLength(1)
  expect('show' in shown[0] && shown[0].show.id).toBe('login:meegle')
  expect('show' in shown[0] && shown[0].show.body).toContain('去登录')
  expect(loginNotices(agentState({ meegle: meegleOff }), agentState({ meegle: meegleOff }))).toEqual([])
  expect(loginNotices(agentState({ meegle: meegleOff }), agentState())).toEqual([{ close: 'login:meegle' }])
})

test('没带 login 的 off / error 不算登录失效', () => {
  expect(loginNotices(agentState(), agentState({ calendar: { status: 'off', detail: '本机没有 gws' }, slack: { status: 'error', detail: 'ratelimited' } }))).toEqual([])
})

test('推送流里的状态帧触发登录提醒', () => {
  resetStore()
  const got: Notice[] = []
  setNoticeSink((n) => got.push(n))
  applyStream({ type: 'state', state: agentState() })
  applyStream({ type: 'state', state: agentState({ meegle: meegleOff }) })
  applyStream({ type: 'state', state: agentState({ meegle: meegleOff }) })
  setNoticeSink(null)
  expect(got.map((n) => ('show' in n ? n.show.id : `close ${n.close}`))).toEqual(['login:meegle'])
})

const todo = (o: Partial<Todo> = {}): Todo => ({
  id: 'o1', taskId: 't1', source: 'slack', from: '阿哲', title: '下周一发布 m-24100018', detail: null, link: null, due: null, replyTarget: null, work: null,
  remindAt: '2026-12-21T02:00:00.000Z', remindedAt: null, status: 'open', createdAt: '2026-12-15T03:45:00Z', doneAt: null, ...o,
})

test('a timed todo reaching its time notifies once, even with the window in front; done closes it', () => {
  expect(noticeFor({ type: 'todo', todo: todo() }, {})).toBeNull()
  const hit = todo({ remindedAt: '2026-12-21T02:00:10.000Z' })
  expect(noticeFor({ type: 'todo', todo: hit }, { todo: todo() })).toEqual({
    show: { id: 'todo:o1', title: '待办提醒', body: '下周一发布 m-24100018' },
    force: true,
  })
  // 同一次提醒再推一遍（改了标题等）不重复弹
  expect(noticeFor({ type: 'todo', todo: { ...hit, title: '改了' } }, { todo: hit })).toBeNull()
  expect(noticeFor({ type: 'todo', todo: { ...hit, status: 'done' } }, { todo: hit })).toEqual({ close: 'todo:o1' })
})

test('pressing a todo reminder that is already gone opens today', () => {
  openNotice('todo:o1')
  expect(route()).toEqual({ name: 'today' })
})
