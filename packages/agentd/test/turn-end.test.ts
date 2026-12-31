import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'
import { endTurn, followUpSection } from '../src/runner/turn-end.js'

let ledger: Ledger
beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-turnend-')))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
})

const REPLY = [
  '加了新标签页列表兜底，根因待坐席账号复现。',
  '',
  '**改了什么**',
  '- use-chat-jump.tsx',
  '',
  '**怎么验证的**',
  '- bun test 通过',
  '',
  '**还需要你做**',
  '',
  '1. **review 并把改动搬到 frelease 分支。** 改动还在工作区。',
  '2. **找 QA 和小黄确认 24100014。**',
  '3. **发 canary1-web。**',
].join('\n')

test('extracts the follow-up section, bold or markdown heading', () => {
  expect(followUpSection(REPLY)).toBe(REPLY.split('**还需要你做**\n\n')[1])
  expect(followUpSection('做完了\n\n## 需要你确认\n- A\n\n## 其他\n- B')).toBe('- A')
  expect(followUpSection('做完了，没有要你做的。')).toBeNull()
  // 正文里顺口提到「需要你」不算标题
  expect(followUpSection('改好了，需要你重启一下客户端看看。')).toBeNull()
})

test('a reply that lists follow-ups is waiting on you, not done, with a todo pointing back', () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: '开发', cwd: '/' })
  const r = endTurn(ledger, t.id, REPLY)
  expect(r.status).toBe('waiting_you')
  expect(r.summary).toBe('待你跟进：加了新标签页列表兜底，根因待坐席账号复现。')
  const todos = ledger.listTodos({ status: 'open' })
  expect(todos).toHaveLength(1)
  expect(todos[0]).toMatchObject({ taskId: t.id, title: '跟进：加了新标签页列表兜底，根因待坐席账号复现。' })
  expect(todos[0].detail).toContain('发 canary1-web')
  // 再来一轮还没勾掉：不重复记
  endTurn(ledger, t.id, REPLY)
  expect(ledger.listTodos({ status: 'open' })).toHaveLength(1)
})

test('a finished slack message task skips 待你过目; an adhoc one waits for review', () => {
  const s = ledger.createTask({ source: 'slack', prompt: '消息', cwd: '/' })
  expect(endTurn(ledger, s.id, '闲聊，没回复').reviewedAt).not.toBeNull()
  const a = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/' })
  expect(endTurn(ledger, a.id, '做完了').reviewedAt).toBeNull()
})

test('AI 排期做完直接算完成，不用你确认；留了要你跟进的事照样提醒', () => {
  const t = ledger.createTask({ source: 'adhoc', objectKey: 'meegle-schedule:1', prompt: '排期', cwd: '/' })
  const r = endTurn(ledger, t.id, '已排到 01-06')
  expect(r.status).toBe('done')
  expect(r.reviewedAt).not.toBeNull()
  const b = ledger.createTask({ source: 'adhoc', objectKey: 'meegle-schedule:2', prompt: '排期', cwd: '/' })
  expect(endTurn(ledger, b.id, REPLY).status).toBe('waiting_you')
})

test('no follow-up section, no todo', () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/' })
  endTurn(ledger, t.id, '做完了')
  expect(ledger.listTodos()).toHaveLength(0)
})

test('ticking off the last follow-up marks the task done; reopening puts it back', () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: '开发', cwd: '/' })
  endTurn(ledger, t.id, REPLY)
  const [todo] = ledger.listTodos({ status: 'open' })
  ledger.completeTodo(todo.id)
  expect(ledger.getTask(t.id)!.status).toBe('done')
  ledger.reopenTodo(todo.id)
  expect(ledger.getTask(t.id)!.status).toBe('waiting_you')
})

test('marking the task done by hand ticks off its follow-ups', () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: '开发', cwd: '/' })
  endTurn(ledger, t.id, REPLY)
  expect(ledger.finishWaiting(t.id).status).toBe('done')
  expect(ledger.listTodos({ status: 'open' })).toHaveLength(0)
})

test('a todo the agent added itself also keeps the task open', () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/' })
  ledger.createTodo({ taskId: t.id, title: '录屏', detail: null, link: null, due: null, replyTarget: null })
  expect(endTurn(ledger, t.id, '做完了').status).toBe('waiting_you')
})

test('continuing the original conversation hands its open todos to that run; done goes to review', () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: '修 bug', cwd: '/' })
  ledger.updateTask(t.id, { status: 'running' })
  const todo = ledger.createTodo({ taskId: t.id, title: '跟进：确认评论', detail: null, link: null, due: null, replyTarget: null })
  expect(endTurn(ledger, t.id, '做完了').status).toBe('waiting_you')
  expect(ledger.getTodo(todo.id)!.work).toBeNull()
  // 你在原对话里让它接着干：待办跟着显示在做
  ledger.updateTask(t.id, { status: 'running' })
  expect(ledger.getTodo(todo.id)!.work).toMatchObject({ taskId: t.id, status: 'running' })
  // 这一轮做完：任务做完等你过目，待办挂着它的结果、还没勾掉
  expect(endTurn(ledger, t.id, '评论已改').status).toBe('done')
  expect(ledger.getTodo(todo.id)).toMatchObject({ status: 'open', work: { taskId: t.id, status: 'done', result: '评论已改' } })
  // 确认完成：待办勾掉，这次执行也算看过
  ledger.completeTodo(todo.id)
  expect(ledger.getTask(t.id)!.reviewedAt).not.toBeNull()
})

test('a todo the agent rewrites while continuing goes back to you', () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: '修 bug', cwd: '/' })
  const todo = ledger.createTodo({ taskId: t.id, title: '跟进：A', detail: null, link: null, due: null, replyTarget: null })
  endTurn(ledger, t.id, '先这样')
  ledger.updateTask(t.id, { status: 'running' })
  ledger.rewriteTodo(todo.id, { title: '跟进：A（还差一步）', detail: null })
  expect(ledger.getTodo(todo.id)!.work).toBeNull()
  expect(endTurn(ledger, t.id, '还差一步').status).toBe('waiting_you')
})

test('background still out: stays running and marks what it waits on; settling clears the mark', () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: '开发', cwd: '/' })
  ledger.updateTask(t.id, { status: 'running' })
  const r = endTurn(ledger, t.id, '等待流水线完成通知。', {}, [{ id: 'b1', label: '等流水线结束' }])
  expect(r.status).toBe('running')
  expect(r.waitingBackground).toBe('等流水线结束')
  const done = endTurn(ledger, t.id, '发好了。')
  expect(done.status).toBe('done')
  expect(done.waitingBackground).toBeNull()
})

test('后台活挂了太久：Slack 任务也进「待你处理」并写明；它回来后那一轮照常了结', () => {
  const t = ledger.createTask({ source: 'slack', prompt: '换头像', cwd: '/' })
  ledger.updateTask(t.id, { status: 'running' })
  const stale = { id: 'b1', label: '跑测试', stale: true as const }
  const r = endTurn(ledger, t.id, '没卡住，还在跑。', {}, [stale])
  expect(r).toMatchObject({ status: 'done', reviewedAt: null, waitingBackground: null, summary: '后台活已跑 2 小时以上，可能还没完：跑测试' })
  expect(ledger.unreviewedTasks().map((x) => x.id)).toContain(t.id)
  // 另有一项还在正常等：仍是执行中，只说在等的那项
  ledger.updateTask(t.id, { status: 'running' })
  expect(endTurn(ledger, t.id, '', {}, [stale, { id: 'b2', label: '盯部署' }])).toMatchObject({ status: 'running', waitingBackground: '盯部署' })
  expect(endTurn(ledger, t.id, '改好了').reviewedAt).not.toBeNull()
})

const ME = { channel: 'D1', threadTs: null }

test('a card closed by your own Slack reply while it was still working: the turn ends with that as its summary', async () => {
  const { resolveByOwnReplies } = await import('../src/decisions.js')
  const t = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/' })
  ledger.updateTask(t.id, { status: 'running', startedAt: new Date(Date.now() - 1000).toISOString() })
  ledger.createDecision({ taskId: t.id, question: '代码模式没生效，算 bug 吗？', context: 'c', suggestion: 's', replyTarget: ME })
  resolveByOwnReplies(ledger, [{ channel: 'D1', ts: String(Date.now() / 1000 + 5), threadTs: null, text: '代码模式不是这么加空格的' }])
  expect(ledger.getTask(t.id)?.status).toBe('running')
  const done = endTurn(ledger, t.id, '卡片里附了建议回复原文，可以一键发。')
  expect(done.status).toBe('done')
  expect(done.summary).toBe('你已在 Slack 亲自回复「代码模式不是这么加空格的」，它准备的回复没发：代码模式没生效，算 bug 吗？')
})

test('a card closed by your own Slack reply after the task already finished rewrites its summary', async () => {
  const { resolveByOwnReplies } = await import('../src/decisions.js')
  const t = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/' })
  ledger.createDecision({ taskId: t.id, question: 'q', context: 'c', suggestion: 's', replyTarget: ME })
  ledger.updateTask(t.id, { status: 'done', summary: '卡片里附了建议回复' })
  resolveByOwnReplies(ledger, [{ channel: 'D1', ts: String(Date.now() / 1000 + 5), threadTs: null, text: '我回了' }])
  expect(ledger.getTask(t.id)?.summary).toBe('你已在 Slack 亲自回复「我回了」，它准备的回复没发：q')
})

test('a reply-closed card from an earlier turn does not take over a later turn summary', async () => {
  const { resolveByOwnReplies } = await import('../src/decisions.js')
  const t = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/' })
  ledger.createDecision({ taskId: t.id, question: 'q', context: 'c', suggestion: 's', replyTarget: ME })
  resolveByOwnReplies(ledger, [{ channel: 'D1', ts: String(Date.now() / 1000 + 5), threadTs: null, text: '我回了' }])
  ledger.updateTask(t.id, { status: 'running', startedAt: new Date(Date.now() + 1000).toISOString() })
  expect(endTurn(ledger, t.id, '改好了').summary).toBe('改好了')
})

test('follow-ups of a todo it was asked to do rewrite that todo instead of piling up a new one', () => {
  const origin = ledger.createTask({ source: 'adhoc', prompt: '原对话', cwd: '/' })
  const todo = ledger.createTodo({ taskId: origin.id, title: '店铺子账号页：催审批', detail: '旧步骤', link: null, due: null, replyTarget: null })
  const work = ledger.createTask({ source: 'adhoc', prompt: '执行待办', cwd: '/' })
  ledger.setTodoWork(todo.id, work.id)
  endTurn(ledger, work.id, REPLY)
  const open = ledger.listTodos({ status: 'open' })
  expect(open).toHaveLength(1)
  expect(open[0]).toMatchObject({ id: todo.id, title: '店铺子账号页：催审批', work: null })
  expect(open[0].detail).toContain('发 canary1-web')
})

test('接着做完又列了后续：改写自己记的那条，不覆盖周报替同一需求记的', () => {
  const t = ledger.createTask({ source: 'adhoc', objectKey: 'meegle:24100011', prompt: '开发', cwd: '/' })
  const own = ledger.createTodo({ taskId: t.id, title: '核验日志', detail: '旧', link: null, due: null, replyTarget: null })
  const weekly = ledger.createTask({ source: 'adhoc', objectKey: 'weekly-report:2026-12-21', prompt: '周报', cwd: '/' })
  const theirs = ledger.createTodo({ taskId: weekly.id, title: '推进 m-24100011 的开发节点', detail: '节点还停在开发中', link: null, due: null, replyTarget: null })
  ledger.updateTask(t.id, { status: 'waiting_you' })
  ledger.updateTask(t.id, { status: 'running' })
  expect(ledger.getTodo(own.id)!.work?.taskId).toBe(t.id)
  expect(endTurn(ledger, t.id, REPLY).status).toBe('waiting_you')
  expect(ledger.getTodo(theirs.id)!.detail).toBe('节点还停在开发中')
  expect(ledger.getTodo(own.id)!.detail).not.toBe('旧')
})
