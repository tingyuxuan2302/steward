import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import { Ledger, INTERRUPTED_ERROR } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'
import { RESUME_NOTE, readState, recoverTasks, rememberInterrupted } from '../src/recovery.js'
import { TaskQueue } from '../src/queue.js'
import { UNDELIVERED_MARK } from '../src/notes.js'

let ledger: Ledger
let file: string

beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-recovery-')))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
  file = join(p.root, 'recovery.json')
})

test('tasks cut off by a restart are resumed in the same claude session', () => {
  const a = ledger.createTask({ source: 'adhoc', prompt: 'a', cwd: '/tmp' })
  // 正常退出：runner 把它记成中断，退出前记进 recovery.json
  ledger.updateTask(a.id, { status: 'failed', error: INTERRUPTED_ERROR, sessionId: 's1' })
  const q = ledger.createTask({ source: 'adhoc', prompt: 'q', cwd: '/tmp' })
  rememberInterrupted(file, [a.id, q.id])
  const r = recoverTasks(ledger, file)
  expect(r.resumed.map((t) => t.id).sort()).toEqual([a.id, q.id].sort())
  expect(ledger.getTask(a.id)).toMatchObject({ status: 'queued', resumePrompt: RESUME_NOTE })
  expect(ledger.getTask(q.id)).toMatchObject({ status: 'queued', resumePrompt: null })
  expect(readState(file)).toEqual({ interrupted: [], attempts: {}, idle: [] })
})

test('重启时还没送到会话的话（resumePrompt）跟在续跑说明后面，不被覆盖', () => {
  const a = ledger.createTask({ source: 'slack', prompt: 'a', cwd: '/tmp' })
  ledger.updateTask(a.id, { status: 'failed', error: INTERRUPTED_ERROR, sessionId: 's1', resumePrompt: 'Li Kui 又发了：模板建好了' })
  rememberInterrupted(file, [a.id])
  recoverTasks(ledger, file)
  expect(ledger.getTask(a.id)!.resumePrompt).toBe(`${RESUME_NOTE}\n\n${UNDELIVERED_MARK}\n\nLi Kui 又发了：模板建好了`)
})

test('退出时开着的空闲终端重启后重开一次；要续跑的任务不重复打开', () => {
  const idle = ledger.createTask({ source: 'adhoc', prompt: 'idle', cwd: '/tmp' })
  ledger.updateTask(idle.id, { status: 'done', sessionId: 's-idle' })
  const cut = ledger.createTask({ source: 'adhoc', prompt: 'cut', cwd: '/tmp' })
  ledger.updateTask(cut.id, { status: 'failed', error: INTERRUPTED_ERROR, sessionId: 's-cut' })
  rememberInterrupted(file, [cut.id], [idle.id, cut.id])
  const r = recoverTasks(ledger, file)
  expect(r.reopen).toEqual([idle.id])
  expect(r.resumed.map((t) => t.id)).toEqual([cut.id])
  // 只重开这一次：再启动一遍不会又开
  expect(recoverTasks(ledger, file).reopen).toEqual([])
})

test('a crash (no recovery file) still resumes what was running', () => {
  const a = ledger.createTask({ source: 'adhoc', prompt: 'a', cwd: '/tmp' })
  ledger.updateTask(a.id, { status: 'running', sessionId: 's1' })
  expect(recoverTasks(ledger, file).resumed.map((t) => t.id)).toEqual([a.id])
})

test('正常重启多少次都接着跑，不占崩溃次数', () => {
  const a = ledger.createTask({ source: 'adhoc', prompt: 'a', cwd: '/tmp' })
  ledger.updateTask(a.id, { sessionId: 's1' })
  for (let i = 0; i < 8; i++) {
    ledger.updateTask(a.id, { status: 'failed', error: INTERRUPTED_ERROR })
    rememberInterrupted(file, [a.id])
    expect(recoverTasks(ledger, file).resumed.map((t) => t.id)).toEqual([a.id])
  }
  // 之后崩了一次：从 1 开始数
  ledger.updateTask(a.id, { status: 'running' })
  recoverTasks(ledger, file)
  expect(readState(file).attempts).toEqual({ [a.id]: 1 })
})

test('a task interrupted too many times in a row is given up', async () => {
  const a = ledger.createTask({ source: 'adhoc', prompt: 'a', cwd: '/tmp' })
  await writeFile(file, JSON.stringify({ interrupted: [], attempts: { [a.id]: 2 } }))
  ledger.updateTask(a.id, { status: 'running', sessionId: 's1' })
  const r = recoverTasks(ledger, file, 2)
  expect(r.resumed).toEqual([])
  expect(r.gaveUp.map((t) => t.id)).toEqual([a.id])
  expect(ledger.getTask(a.id)).toMatchObject({ status: 'failed', error: INTERRUPTED_ERROR })
  // 放弃后计数清零
  expect(readState(file).attempts).toEqual({})
})

test('the queue reports what it holds and takes a new concurrency limit live', async () => {
  const started: string[] = []
  const queue = new TaskQueue({ ledger, maxConcurrency: 1, run: (t) => (started.push(t.id), new Promise(() => {})) })
  const tasks = [1, 2, 3].map((i) => ledger.createTask({ source: 'adhoc', prompt: `p${i}`, cwd: '/tmp' }))
  for (const t of tasks) queue.enqueue(t)
  await Promise.resolve()
  expect(started).toHaveLength(1)
  expect(queue.ids().sort()).toEqual(tasks.map((t) => t.id).sort())
  queue.setMaxConcurrency(3)
  await Promise.resolve()
  expect(started).toHaveLength(3)
})
