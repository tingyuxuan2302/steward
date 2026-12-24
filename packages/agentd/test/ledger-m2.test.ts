import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import type { StreamMessage, Task } from '@personal-agent/protocol'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'

let ledger: Ledger
let t: Task
beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-m2-')))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
  t = ledger.createTask({ source: 'slack', prompt: 'x', cwd: '/tmp', objectKey: 'slack:D1:1.0' })
})

test('recordEvent dedupes by source and key', () => {
  expect(ledger.recordEvent('slack', 'D1:1.0', { text: 'hi' })).toBe(true)
  expect(ledger.recordEvent('slack', 'D1:1.0', { text: 'hi' })).toBe(false)
  expect(ledger.recordEvent('meegle', 'D1:1.0', {})).toBe(true)
})

test('cursors persist', () => {
  expect(ledger.getCursor('slack')).toBeNull()
  ledger.setCursor('slack', '1764000000.000100')
  expect(ledger.getCursor('slack')).toBe('1764000000.000100')
})

test('a decision is created pending, counted, and streamed', () => {
  const seen: StreamMessage[] = []
  ledger.onChange((m) => seen.push(m))
  const d = ledger.createDecision({
    taskId: t.id,
    question: '要不要答应周五上线？',
    context: '产品在私信里问能否周五上线',
    suggestion: '收到，我确认下排期后回复你',
    replyTarget: { channel: 'D1', threadTs: '1.0', permalink: 'https://x/p1' },
  })
  expect(d).toMatchObject({ status: 'pending', answer: null, replyTarget: { channel: 'D1' } })
  expect(ledger.pendingDecisionCount()).toBe(1)
  expect(seen.some((m) => m.type === 'decision')).toBe(true)
  expect(ledger.listActivity({ limit: 1 })[0]).toMatchObject({ kind: 'decision_requested', text: '待你决定：要不要答应周五上线？', taskId: t.id })
})

test('answering a decision records the answer once', () => {
  const d = ledger.createDecision({ taskId: t.id, question: 'q', context: 'c', suggestion: null, replyTarget: null })
  const a = ledger.answerDecision(d.id, { action: 'instruct', text: '按 master 回答' })!
  expect(a).toMatchObject({ status: 'answered', answer: { action: 'instruct', text: '按 master 回答' } })
  expect(a.answeredAt).not.toBeNull()
  expect(ledger.answerDecision(d.id, { action: 'dismiss', text: null })).toBeNull()
  expect(ledger.pendingDecisionCount()).toBe(0)
  expect(ledger.listActivity({ limit: 1 })[0].kind).toBe('decision_answered')
})

test('dismiss sets status dismissed', () => {
  const d = ledger.createDecision({ taskId: t.id, question: 'q', context: 'c', suggestion: null, replyTarget: null })
  expect(ledger.answerDecision(d.id, { action: 'dismiss', text: null })!.status).toBe('dismissed')
})

test('listDecisions filters by status, newest first', () => {
  const a = ledger.createDecision({ taskId: t.id, question: 'a', context: '', suggestion: null, replyTarget: null })
  const b = ledger.createDecision({ taskId: t.id, question: 'b', context: '', suggestion: null, replyTarget: null })
  ledger.answerDecision(a.id, { action: 'dismiss', text: null })
  expect(ledger.listDecisions({ status: 'pending' }).map((d) => d.id)).toEqual([b.id])
  expect(ledger.listDecisions().map((d) => d.id)).toEqual([b.id, a.id])
})

test('a task can carry a resume prompt and is requeued', () => {
  ledger.updateTask(t.id, { status: 'waiting_decision' })
  const r = ledger.requeueWithPrompt(t.id, '用户的决定：按 master 回答')
  expect(r).toMatchObject({ status: 'queued', resumePrompt: '用户的决定：按 master 回答' })
})

test('waiting_decision tasks survive a restart', () => {
  ledger.updateTask(t.id, { status: 'waiting_decision' })
  ledger.recoverInterrupted()
  expect(ledger.getTask(t.id)!.status).toBe('waiting_decision')
})

test('activity and decisions carry the source of their task', () => {
  const seen: StreamMessage[] = []
  ledger.onChange((m) => seen.push(m))
  const d = ledger.createDecision({ taskId: t.id, question: 'q', context: 'c', suggestion: null, replyTarget: null })
  expect(d.source).toBe('slack')
  expect(ledger.listDecisions({ status: 'pending' })[0].source).toBe('slack')
  expect(ledger.answerDecision(d.id, { action: 'dismiss', text: null })?.source).toBe('slack')
  const streamed = seen.find((m) => m.type === 'activity')
  expect(streamed?.type === 'activity' && streamed.item.source).toBe('slack')
  ledger.createTask({ source: 'adhoc', prompt: '手动', cwd: '/tmp' })
  ledger.setPaused(true)
  const [paused, adhoc, slack] = ledger.listActivity({ limit: 3 })
  expect([paused.source, adhoc.source, slack.source]).toEqual([null, 'adhoc', 'slack'])
})
