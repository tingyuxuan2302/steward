import { DatabaseSync } from 'node:sqlite'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import type { Task } from '@personal-agent/protocol'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths, type Paths } from '../src/paths.js'

let p: Paths
let ledger: Ledger
let t: Task
const now = () => new Date().toISOString()

beforeEach(async () => {
  p = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-ledger-')))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
  t = ledger.createTask({ source: 'adhoc', prompt: '总结一下今天的 MR', cwd: '/tmp' })
})

const base = () => ({
  taskId: t.id,
  kind: 'bash' as const,
  tool: 'Bash',
  inputSummary: 'git push origin feat/x',
  input: '{}',
  output: 'ok',
  blocked: false,
  blockReason: null,
})

test('task lifecycle writes activity in order', () => {
  ledger.updateTask(t.id, { status: 'running', startedAt: now() })
  ledger.updateTask(t.id, { status: 'done', summary: '已总结 3 个 MR', finishedAt: now() })
  const acts = ledger.listActivity({ limit: 10 })
  expect(acts.map((a) => a.kind)).toEqual(['task_done', 'task_created'])
  expect(acts[0].text).toBe('已总结 3 个 MR')
  expect(acts[1].text).toBe('总结一下今天的 MR')
  expect(ledger.getTask(t.id)!.status).toBe('done')
})

test('failed task activity uses error text', () => {
  ledger.updateTask(t.id, { status: 'failed', error: '超时' })
  expect(ledger.listActivity({ limit: 1 })[0]).toMatchObject({ kind: 'task_failed', text: '超时', taskId: t.id })
})

test('recordAction truncates output over 20000 chars and extracts first link', () => {
  const a = ledger.recordAction({
    ...base(),
    tool: 'Bash',
    inputSummary: 'gh pr create',
    output: 'see https://example.com/pr/1 ' + 'x'.repeat(30000),
  })
  expect(a.output!.length).toBe(20000)
  expect(a.outputTruncated).toBe(true)
  expect(a.link).toBe('https://example.com/pr/1')
  expect(ledger.listActivity({ limit: 1 })[0]).toMatchObject({ kind: 'action', text: 'Bash: gh pr create', link: 'https://example.com/pr/1' })
  expect(ledger.listActions(t.id)).toHaveLength(1)
})

test('blocked action shows up as blocked activity', () => {
  ledger.recordAction({ ...base(), output: null, blocked: true, blockReason: '总开关已关闭' })
  const a = ledger.listActivity({ limit: 1 })[0]
  expect(a.kind).toBe('blocked')
  expect(ledger.listActions(t.id)[0]).toMatchObject({ blocked: true, blockReason: '总开关已关闭' })
})

test('recoverInterrupted fails running and queued tasks unless told to resume them', () => {
  const running = ledger.createTask({ source: 'adhoc', prompt: 'a', cwd: '/tmp' })
  ledger.updateTask(running.id, { status: 'running' })
  const done = ledger.createTask({ source: 'adhoc', prompt: 'b', cwd: '/tmp' })
  ledger.updateTask(done.id, { status: 'done' })
  // t 仍是 queued
  expect(ledger.recoverInterrupted().failed.length).toBe(2)
  expect(ledger.getTask(running.id)!).toMatchObject({ status: 'failed', error: 'agentd 重启，任务中断' })
  expect(ledger.getTask(t.id)!.status).toBe('failed')
  expect(ledger.getTask(done.id)!.status).toBe('done')
})

test('recoverInterrupted requeues tasks to resume: a started session gets the note, a queued one keeps its prompt', () => {
  const running = ledger.createTask({ source: 'adhoc', prompt: 'a', cwd: '/tmp' })
  ledger.updateTask(running.id, { status: 'running', sessionId: 's1' })
  const fresh = ledger.createTask({ source: 'adhoc', prompt: 'c', cwd: '/tmp' })
  ledger.updateTask(fresh.id, { status: 'running' })
  ledger.requeueWithPrompt(t.id, '我答完了')
  // 上次退出时被记为中断的也续；更早以前失败的不动
  const shut = ledger.createTask({ source: 'adhoc', prompt: 'd', cwd: '/tmp' })
  ledger.updateTask(shut.id, { status: 'failed', error: 'agentd 重启，任务中断', sessionId: 's2' })
  const old = ledger.createTask({ source: 'adhoc', prompt: 'e', cwd: '/tmp' })
  ledger.updateTask(old.id, { status: 'failed', error: 'agentd 重启，任务中断' })

  const r = ledger.recoverInterrupted({ interrupted: [shut.id], resume: () => true, note: '接着做' })
  expect(r.resumed.map((x) => x.id).sort()).toEqual([t.id, running.id, fresh.id, shut.id].sort())
  expect(ledger.getTask(running.id)).toMatchObject({ status: 'queued', resumePrompt: '接着做', error: null })
  expect(ledger.getTask(fresh.id)).toMatchObject({ status: 'queued', resumePrompt: null })
  expect(ledger.getTask(t.id)).toMatchObject({ status: 'queued', resumePrompt: '我答完了' })
  expect(ledger.getTask(shut.id)).toMatchObject({ status: 'queued', resumePrompt: '接着做', finishedAt: null })
  expect(ledger.getTask(old.id)!.status).toBe('failed')
})

test('transcript pages', async () => {
  for (let i = 0; i < 250; i++) ledger.appendTranscript(t.id, { i })
  const page = await ledger.readTranscript(t.id, { offset: 200, limit: 100 })
  expect(page.total).toBe(250)
  expect(page.entries.length).toBe(50)
  expect(page.entries[0].seq).toBe(200)
  expect(page.entries[0].message).toEqual({ i: 200 })
})

test('正文里带 U+2028 / U+2029 的日志不会被切断', async () => {
  ledger.appendTranscript(t.id, { text: 'x\u2028y\u2029z' })
  ledger.appendTranscript(t.id, { text: '下一条' })
  const page = await ledger.readTranscript(t.id, { offset: 0, limit: 10 })
  expect(page.total).toBe(2)
  expect(page.entries.map((e) => e.message)).toEqual([{ text: 'x\u2028y\u2029z' }, { text: '下一条' }])
})

test('transcript of unknown task is empty', async () => {
  expect(await ledger.readTranscript('nope', { offset: 0, limit: 10 })).toEqual({ entries: [], total: 0 })
})

test('pause persists across reopen and writes activity', () => {
  expect(ledger.getPaused()).toBe(false)
  ledger.setPaused(true)
  expect(Ledger.open(p).getPaused()).toBe(true)
  expect(ledger.listActivity({ limit: 1 })[0].kind).toBe('paused')
  ledger.setPaused(false)
  expect(ledger.listActivity({ limit: 1 })[0].kind).toBe('resumed')
})

test('listActivity skipActions：动作再多也不挤掉别的记录', () => {
  for (let i = 0; i < 4; i++) ledger.recordAction({ ...base(), inputSummary: `c${i}` })
  expect(ledger.listActivity({ limit: 2, skipActions: true }).map((a) => a.kind)).toEqual(['task_created'])
})

test('listActivity tasksOnly：只要任务本身的进展', () => {
  ledger.recordAction({ ...base(), inputSummary: 'c' })
  ledger.setPaused(true)
  expect(ledger.listActivity({ limit: 1, tasksOnly: true }).map((a) => a.kind)).toEqual(['task_created'])
})

test('listActivity before cursor', () => {
  for (let i = 0; i < 4; i++) ledger.recordAction({ ...base(), inputSummary: `c${i}` })
  const all = ledger.listActivity({ limit: 10 })
  expect(all).toHaveLength(5)
  const third = all[2]
  expect(ledger.listActivity({ before: third.id, limit: 10 })).toEqual(all.slice(3))
})

test('listTasks filters by status', () => {
  const x = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/tmp' })
  ledger.updateTask(x.id, { status: 'running' })
  expect(ledger.listTasks({ status: ['running'] }).map((k) => k.id)).toEqual([x.id])
  expect(ledger.listTasks()).toHaveLength(2)
})

test('onChange emits activity and task messages', () => {
  const seen: string[] = []
  const off = ledger.onChange((m) => seen.push(m.type))
  ledger.updateTask(t.id, { status: 'done', summary: 'ok' })
  off()
  ledger.updateTask(t.id, { summary: 'again' })
  expect(seen).toEqual(['task', 'activity'])
})

test('dismissActivity marks the item and the same task\'s earlier items, leaves later ones and other tasks alone', () => {
  const other = ledger.createTask({ source: 'adhoc', prompt: '别的', cwd: '/' })
  ledger.updateTask(t.id, { status: 'failed', error: '第一次' })
  ledger.updateTask(other.id, { status: 'failed', error: '别的失败' })
  ledger.updateTask(t.id, { status: 'running' })
  ledger.updateTask(t.id, { status: 'failed', error: '第二次' })
  const second = ledger.listActivity({ limit: 1 })[0]
  ledger.setPaused(true) // 不挂任务的流水
  const paused = ledger.listActivity({ limit: 1 })[0]
  const seen: number[] = []
  ledger.onChange((m) => m.type === 'activity' && seen.push(m.item.id))
  const marked = ledger.dismissActivity([second.id, paused.id, 999_999])
  const mine = ledger.listActivity({ limit: 20 }).filter((a) => a.taskId === t.id)
  expect(mine.every((a) => a.dismissed)).toBe(true)
  expect(ledger.listActivity({ limit: 20 }).find((a) => a.taskId === other.id && a.kind === 'task_failed')!.dismissed).toBe(false)
  expect(marked.map((a) => a.id).sort()).toEqual([...mine.map((a) => a.id), paused.id].sort())
  expect(seen.sort()).toEqual(marked.map((a) => a.id).sort())
  // 再标一次没有变化；之后同任务再失败的新流水不受影响
  expect(ledger.dismissActivity([second.id])).toEqual([])
  ledger.updateTask(t.id, { status: 'running' })
  ledger.updateTask(t.id, { status: 'failed', error: '第三次' })
  expect(ledger.listActivity({ limit: 1 })[0]).toMatchObject({ text: '第三次', dismissed: false })
})

test('还没处理的失败每个任务给最近一条；重跑好了、删掉了、从侧边栏移除了的不给', () => {
  const add = (prompt: string) => ledger.createTask({ source: 'adhoc', prompt, cwd: '/' })
  const [rerun, deleted, removed] = [add('重跑好了'), add('删掉了'), add('移除了')]
  ledger.updateTask(t.id, { status: 'failed', error: '第一次' })
  ledger.updateTask(t.id, { status: 'running' })
  for (const x of [t, rerun, deleted, removed]) ledger.updateTask(x.id, { status: 'failed', error: '又失败' })
  ledger.updateTask(rerun.id, { status: 'done' })
  ledger.dismissActivity([ledger.listActivity({ limit: 50 }).find((a) => a.taskId === deleted.id && a.kind === 'task_failed')!.id])
  ledger.dismissTask(removed.id)
  expect(ledger.openFailures().map((a) => [a.taskId, a.text])).toEqual([[t.id, '又失败']])
})

test('在等别人回话的任务可以直接记为做完；不在等的拒绝', () => {
  expect(() => ledger.finishWaiting(t.id)).toThrow('不在等回复')
  ledger.updateTask(t.id, { status: 'waiting_reply', waitingFor: '小周：确认部署' })
  const done = ledger.finishWaiting(t.id)
  expect(done.status).toBe('done')
  expect(done.waitingFor).toBeNull()
})

test('已完成的任务能撤回到记为完成之前的状态', () => {
  // 等待回复 → 标记完成 → 撤回：接着等，审批照旧盯
  ledger.updateTask(t.id, { status: 'waiting_reply', waitingFor: '小周：确认部署' })
  ledger.addApprovalWaits(t.id, [{ business: 'ops.menu', key: 'a', url: null, baseVersion: 3 }])
  const done = ledger.finishWaiting(t.id)
  expect(done.undoStatus).toBe('waiting_reply')
  expect(ledger.listApprovalWaits()).toEqual([])
  const back = ledger.reopenTask(t.id)
  expect(back.status).toBe('waiting_reply')
  expect(back.waitingFor).toBe('小周：确认部署')
  expect(back.reviewedAt).toBeNull()
  expect(back.undoStatus).toBeNull()
  expect(ledger.listApprovalWaits().map((w) => [w.key, w.baseVersion])).toEqual([['a', 3]])
  // 过目确认 → 撤回：回到待你过目
  ledger.updateTask(t.id, { status: 'done' })
  expect(ledger.reviewTasks([t.id])[0].undoStatus).toBe('done')
  const unreviewed = ledger.reopenTask(t.id)
  expect(unreviewed.status).toBe('done')
  expect(unreviewed.reviewedAt).toBeNull()
  expect(() => ledger.reopenTask(t.id)).toThrow('不在「已完成」')
  // 又跑了一轮自己做完的：没有快照，退回待你过目
  ledger.reviewTasks([t.id])
  ledger.updateTask(t.id, { status: 'running' })
  const again = ledger.updateTask(t.id, { status: 'done', reviewedAt: now() })
  expect(again.undoStatus).toBeNull()
  expect(ledger.reopenTask(t.id).reviewedAt).toBeNull()
})

test('待你跟进的标记完成后撤回：顺带勾掉的待办放回来', () => {
  const todo = (title: string) =>
    ledger.createTodo({ taskId: t.id, title, detail: null, link: null, due: null, replyTarget: null })
  const a = todo('回复客户')
  const b = todo('发审批')
  ledger.updateTask(t.id, { status: 'waiting_you' })
  expect(ledger.finishWaiting(t.id).undoStatus).toBe('waiting_you')
  const back = ledger.reopenTask(t.id)
  expect(back.status).toBe('waiting_you')
  expect(ledger.listTodos({ status: 'open' }).map((d) => d.id).sort()).toEqual([a.id, b.id].sort())
  // 一条条勾完自动记为完成的：撤回只放回最后那条
  ledger.completeTodo(a.id)
  ledger.completeTodo(b.id)
  expect(ledger.getTask(t.id)!.undoStatus).toBe('waiting_you')
  expect(ledger.reopenTask(t.id).status).toBe('waiting_you')
  expect(ledger.listTodos({ status: 'open' }).map((d) => d.id)).toEqual([b.id])
})

test('sidebar keeps tasks until dismissed; running ones cannot be dismissed, and running again brings it back', () => {
  const other = ledger.createTask({ source: 'adhoc', prompt: '别的', cwd: '/' })
  expect(ledger.sidebarTasks().map((x) => x.id).sort()).toEqual([other.id, t.id].sort())
  ledger.updateTask(t.id, { status: 'running' })
  expect(() => ledger.dismissTask(t.id)).toThrow('还在跑')
  ledger.updateTask(t.id, { status: 'done', summary: 'ok' })
  const seen: string[] = []
  ledger.onChange((m) => m.type === 'task' && seen.push(m.task.dismissedAt ? 'dismissed' : 'shown'))
  expect(ledger.dismissTask(t.id).dismissedAt).toEqual(expect.any(String))
  expect(ledger.dismissTask(t.id).dismissedAt).toEqual(expect.any(String)) // 再移除一次不报错
  expect(ledger.sidebarTasks().map((x) => x.id)).toEqual([other.id])
  expect(ledger.getTask(t.id)!.status).toBe('done')
  ledger.updateTask(t.id, { status: 'queued' })
  expect(ledger.getTask(t.id)!.dismissedAt).toBeNull()
  expect(ledger.sidebarTasks().map((x) => x.id).sort()).toEqual([other.id, t.id].sort())
  expect(seen).toEqual(['dismissed', 'shown'])
})

test('adding the sidebar column hides tasks settled more than three days ago', () => {
  const old = ledger.createTask({ source: 'adhoc', prompt: '老的', cwd: '/' })
  ledger.updateTask(old.id, { status: 'done', finishedAt: '2020-01-01T00:00:00.000Z' })
  const oldWaiting = ledger.createTask({ source: 'adhoc', prompt: '老的在排队', cwd: '/' })
  ledger.updateTask(oldWaiting.id, { status: 'queued' })
  ledger.close()
  const db = new DatabaseSync(p.ledger)
  db.exec("UPDATE tasks SET created_at = '2020-01-01T00:00:00.000Z' WHERE id != '" + t.id + "'")
  db.exec('ALTER TABLE tasks DROP COLUMN dismissed_at')
  db.close()
  ledger = Ledger.open(p)
  expect(ledger.sidebarTasks().map((x) => x.id).sort()).toEqual([t.id, oldWaiting.id].sort())
  expect(ledger.getTask(old.id)!.dismissedAt).toEqual(expect.any(String))
})

test('a finished turn waits for your review before it counts as done', async () => {
  const { endTurn } = await import('../src/runner/turn-end.js')
  ledger.updateTask(t.id, { status: 'running', startedAt: now() })
  endTurn(ledger, t.id, '查到了几个流行的方案')
  expect(ledger.getTask(t.id)!.reviewedAt).toBeNull()
  expect(ledger.unreviewedTasks().map((x) => x.id)).toEqual([t.id])

  const [reviewed] = ledger.reviewTasks([t.id])
  expect(reviewed.reviewedAt).not.toBeNull()
  expect(ledger.unreviewedTasks()).toEqual([])

  // 接着聊一轮：这一轮的结果又要你过目
  ledger.updateTask(t.id, { status: 'queued' })
  expect(ledger.getTask(t.id)!.reviewedAt).toBeNull()
  ledger.updateTask(t.id, { status: 'running' })
  endTurn(ledger, t.id, '补充了几个')
  expect(ledger.unreviewedTasks().map((x) => x.id)).toEqual([t.id])
})

test('marking a waiting task finished yourself counts as reviewed', () => {
  ledger.updateTask(t.id, { status: 'waiting_reply', waitingFor: '小林' })
  expect(ledger.finishWaiting(t.id).reviewedAt).not.toBeNull()
  expect(ledger.unreviewedTasks()).toEqual([])
})

test('reviewing ignores tasks that are not done', () => {
  ledger.updateTask(t.id, { status: 'running' })
  expect(ledger.reviewTasks([t.id])[0].reviewedAt).toBeNull()
})
