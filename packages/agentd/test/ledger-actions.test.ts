import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, expect, test } from 'vitest'
import type { Task } from '@personal-agent/protocol'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths, type Paths } from '../src/paths.js'

let p: Paths
let ledger: Ledger
let t: Task
beforeEach(async () => {
  p = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-act-')))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
  t = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/tmp' })
})
const start = (id = 'tu-1') =>
  ledger.startAction({ taskId: t.id, toolUseId: id, kind: 'bash', tool: 'Bash', inputSummary: 'git push origin feat/a', input: '{"command":"git push origin feat/a"}' })

test('startAction records a pending action and an activity before the tool runs', () => {
  const a = start()
  expect(a).toMatchObject({ status: 'pending', toolUseId: 'tu-1', blocked: false, output: null })
  expect(ledger.listActivity({ limit: 1 })[0]).toMatchObject({ kind: 'action', text: 'Bash: git push origin feat/a' })
})

test('finishAction fills output, link and the final input', () => {
  start()
  const a = ledger.finishAction('tu-1', { output: 'pushed https://example.com/mr/1 ' + 'y'.repeat(30000), input: '{"command":"rtk git push origin feat/a"}' })!
  expect(a).toMatchObject({ status: 'ok', link: 'https://example.com/mr/1', outputTruncated: true, input: '{"command":"rtk git push origin feat/a"}' })
  expect(a.output!.length).toBe(20000)
  expect(ledger.listActions(t.id)).toHaveLength(1)
})

test('finishAction with an error marks it failed and says so in the activity', () => {
  start()
  const a = ledger.finishAction('tu-1', { error: 'exit 1: tests failed' })!
  expect(a.status).toBe('error')
  expect(ledger.listActivity({ limit: 1 })[0]).toMatchObject({ kind: 'action_failed', text: 'Bash: git push origin feat/a（失败：exit 1: tests failed）' })
})

test('finishAction for an unknown tool use id returns null', () => {
  expect(ledger.finishAction('nope', { output: 'x' })).toBeNull()
})

test('recoverInterrupted marks pending actions unknown', () => {
  start()
  ledger.recoverInterrupted()
  expect(ledger.listActions(t.id)[0].status).toBe('unknown')
  expect(ledger.listActivity({ limit: 5 }).some((x) => x.kind === 'action_failed' && x.text.includes('结果未知'))).toBe(true)
})

test('blocked actions carry status blocked', () => {
  const a = ledger.recordAction({ taskId: t.id, kind: 'bash', tool: 'Bash', inputSummary: 's', input: '{}', output: null, blocked: true, blockReason: 'r' })
  expect(a.status).toBe('blocked')
})

test('a database from the first version is migrated in place', async () => {
  const q = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-old-')))
  await ensureDataDir(q)
  const db = new DatabaseSync(q.ledger)
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY, source TEXT NOT NULL, object_key TEXT, prompt TEXT NOT NULL, status TEXT NOT NULL, summary TEXT, error TEXT, session_id TEXT, cwd TEXT NOT NULL, cost_usd REAL, created_at TEXT NOT NULL, started_at TEXT, finished_at TEXT);
    CREATE TABLE actions (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, kind TEXT NOT NULL, tool TEXT NOT NULL, input_summary TEXT NOT NULL, input TEXT NOT NULL, output TEXT, output_truncated INTEGER NOT NULL, link TEXT, blocked INTEGER NOT NULL, block_reason TEXT, at TEXT NOT NULL);
    INSERT INTO tasks VALUES ('old','adhoc',NULL,'p','done',NULL,NULL,NULL,'/',NULL,'2026-01-01',NULL,NULL);
    INSERT INTO actions (task_id,kind,tool,input_summary,input,output,output_truncated,link,blocked,block_reason,at) VALUES ('old','bash','Bash','s','{}','o',0,NULL,0,NULL,'2026-01-01');`)
  db.close()
  const l = Ledger.open(q)
  expect(l.listActions('old')[0]).toMatchObject({ status: 'ok', toolUseId: null })
  expect(l.getTask('old')!.status).toBe('done')
})

test('transcript total is tracked without reading the file, and pages stream', async () => {
  for (let i = 0; i < 250; i++) ledger.appendTranscript(t.id, { i })
  expect(ledger.transcriptTotal(t.id)).toBe(250)
  const page = await ledger.readTranscript(t.id, { offset: 240, limit: 100 })
  expect(page.total).toBe(250)
  expect(page.entries.map((e) => e.seq)).toEqual([240, 241, 242, 243, 244, 245, 246, 247, 248, 249])
})
