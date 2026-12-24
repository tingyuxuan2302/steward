import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import type { Task } from '@personal-agent/protocol'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'
import { UNDELIVERED_MARK } from '../src/notes.js'
import { RETRY_NOTE, retryTask } from '../src/retry.js'

let ledger: Ledger
let enqueued: Task[]
beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-retry-')))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
  enqueued = []
})
const failed = (sessionId: string | null) => {
  const t = ledger.createTask({ source: 'slack', prompt: '原来的话', cwd: '/' })
  return ledger.updateTask(t.id, { status: 'failed', error: '出错了', sessionId, finishedAt: new Date().toISOString() })
}

test('a session that never started is rerun from scratch with a fresh session', async () => {
  const t = failed('sid-1')
  const r = await retryTask(t.id, { ledger, enqueue: (x) => enqueued.push(x), hasSession: () => false })
  expect(r).toMatchObject({ status: 'queued', error: null, finishedAt: null, sessionId: null, resumePrompt: null })
  expect(enqueued).toHaveLength(1)
})

test('a session that ran resumes it with a note', async () => {
  const t = failed('sid-2')
  const r = await retryTask(t.id, { ledger, enqueue: (x) => enqueued.push(x), hasSession: () => true })
  expect(r).toMatchObject({ status: 'queued', sessionId: 'sid-2', resumePrompt: RETRY_NOTE })
})

test('a message that never reached the session is resent with the retry note, without stacking notes', async () => {
  const t = failed('sid-3')
  ledger.updateTask(t.id, { resumePrompt: 'Li Kui 又发了：模板建好了' })
  const r = await retryTask(t.id, { ledger, enqueue: (x) => enqueued.push(x), hasSession: () => true })
  expect(r.resumePrompt).toBe(`${RETRY_NOTE}\n\n${UNDELIVERED_MARK}\n\nLi Kui 又发了：模板建好了`)
  // 又没起来，再点一次重新运行：不越拼越长
  ledger.updateTask(t.id, { status: 'failed' })
  const r2 = await retryTask(t.id, { ledger, enqueue: (x) => enqueued.push(x), hasSession: () => true })
  expect(r2.resumePrompt).toBe(r.resumePrompt)
  // 上一轮只是一句重跑说明没送到：不重复
  ledger.updateTask(t.id, { status: 'failed', resumePrompt: RETRY_NOTE })
  const r3 = await retryTask(t.id, { ledger, enqueue: (x) => enqueued.push(x), hasSession: () => true })
  expect(r3.resumePrompt).toBe(RETRY_NOTE)
})

test('no session file: reruns the original words plus what never got delivered', async () => {
  const t = failed('sid-4')
  ledger.updateTask(t.id, { resumePrompt: '又发了一条' })
  const r = await retryTask(t.id, { ledger, enqueue: (x) => enqueued.push(x), hasSession: () => false })
  expect(r).toMatchObject({ sessionId: null, resumePrompt: `原来的话\n\n${UNDELIVERED_MARK}\n\n又发了一条` })
})

test('only failed or cancelled tasks can be retried', async () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/' })
  await expect(retryTask(t.id, { ledger, enqueue: (x) => enqueued.push(x) })).rejects.toThrow('只有出错')
  ledger.updateTask(t.id, { status: 'cancelled' })
  await retryTask(t.id, { ledger, enqueue: (x) => enqueued.push(x), hasSession: () => false })
  expect(enqueued).toHaveLength(1)
})
