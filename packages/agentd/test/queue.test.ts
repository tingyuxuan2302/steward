import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import type { Task } from '@personal-agent/protocol'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'
import { TaskQueue } from '../src/queue.js'
import { SHUTDOWN } from '../src/runner/runner.js'

let ledger: Ledger
beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-queue-')))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
})

function gatedRun() {
  let active = 0
  let peak = 0
  const started: string[] = []
  const gates = new Map<string, () => void>()
  const run = (t: Task) =>
    new Promise<Task>((resolve) => {
      active++
      peak = Math.max(peak, active)
      started.push(t.prompt)
      gates.set(t.prompt, () => {
        active--
        resolve(ledger.updateTask(t.id, { status: 'done' }))
      })
    })
  return { run, started, release: (p: string) => gates.get(p)!(), peak: () => peak }
}
const tick = () => new Promise((r) => setTimeout(r, 0))
const mk = (prompt: string, objectKey?: string) => ledger.createTask({ source: 'adhoc', prompt, cwd: '/tmp', objectKey })

test('never exceeds maxConcurrency', async () => {
  const g = gatedRun()
  const q = new TaskQueue({ ledger, maxConcurrency: 2, run: g.run })
  for (const p of ['a', 'b', 'c']) q.enqueue(mk(p))
  await tick()
  expect(g.started).toEqual(['a', 'b'])
  expect(q.counts()).toEqual({ running: 2, queued: 1 })
  g.release('a')
  await tick()
  expect(g.started).toEqual(['a', 'b', 'c'])
  expect(g.peak()).toBe(2)
})

test('maxConcurrency 为 0 时不限；运行中改成 0，排队的立刻全部开跑', async () => {
  const g = gatedRun()
  const q = new TaskQueue({ ledger, maxConcurrency: 1, run: g.run })
  const all = Array.from({ length: 20 }, (_, i) => `t${i}`)
  for (const p of all) q.enqueue(mk(p))
  await tick()
  expect(g.started).toEqual(['t0'])
  q.setMaxConcurrency(0)
  await tick()
  expect(g.started).toEqual(all)
  expect(q.counts()).toEqual({ running: 20, queued: 0 })
})

test('还在排的任务记下在等什么，情况变了跟着改，开跑后清空', async () => {
  const g = gatedRun()
  // 真实 runner 一开跑就标成执行中
  const run = (t: Task) => (ledger.updateTask(t.id, { status: 'running' }), g.run(t))
  let awake = true
  const q = new TaskQueue({ ledger, maxConcurrency: 2, run, awake: async () => awake, awakeRetryMs: 5 })
  const settle = () => new Promise((r) => setTimeout(r, 20))
  const [a, b, c, d] = [mk('a', 'slack:1'), mk('b', 'slack:1'), mk('c'), mk('d')]
  for (const t of [a, b, c, d]) q.enqueue(t)
  await settle()
  const why = (t: Task) => ledger.getTask(t.id)!.queuedFor
  expect(g.started).toEqual(['a', 'c'])
  expect([a, b, c, d].map(why)).toEqual([null, 'same_object', null, 'limit'])
  ledger.setPaused(true)
  q.kick()
  expect([b, d].map(why)).toEqual(['paused', 'paused'])
  awake = false
  ledger.setPaused(false)
  q.kick()
  await settle()
  expect([b, d].map(why)).toEqual(['asleep', 'asleep'])
  awake = true
  q.setMaxConcurrency(0)
  await settle()
  expect(g.started).toEqual(['a', 'c', 'd'])
  expect([b, d].map(why)).toEqual(['same_object', null])
  g.release('a')
  await settle()
  expect(why(b)).toBeNull()
  expect(ledger.getTask(b.id)!.status).toBe('running')
})

test('same objectKey runs serially', async () => {
  const g = gatedRun()
  const q = new TaskQueue({ ledger, maxConcurrency: 2, run: g.run })
  q.enqueue(mk('a', 'thread-1'))
  q.enqueue(mk('b', 'thread-1'))
  q.enqueue(mk('c', 'thread-2'))
  await tick()
  expect(g.started).toEqual(['a', 'c'])
  g.release('a')
  await tick()
  expect(g.started).toEqual(['a', 'c', 'b'])
})

test('paused queue does not start until kick after resume', async () => {
  const g = gatedRun()
  const q = new TaskQueue({ ledger, maxConcurrency: 2, run: g.run })
  ledger.setPaused(true)
  q.enqueue(mk('a'))
  await tick()
  expect(g.started).toEqual([])
  ledger.setPaused(false)
  q.kick()
  await tick()
  expect(g.started).toEqual(['a'])
})

test('cancel queued task never runs it', async () => {
  const g = gatedRun()
  const q = new TaskQueue({ ledger, maxConcurrency: 1, run: g.run })
  q.enqueue(mk('a'))
  const b = mk('b')
  q.enqueue(b)
  await tick()
  expect(q.cancel(b.id)).toBe(true)
  expect(ledger.getTask(b.id)!.status).toBe('cancelled')
  g.release('a')
  await tick()
  expect(g.started).toEqual(['a'])
})

test('cancel running task aborts its controller', async () => {
  let signal: AbortSignal | undefined
  const q = new TaskQueue({
    ledger,
    maxConcurrency: 1,
    run: (t, ac) => {
      signal = ac.signal
      return new Promise((resolve) => ac.signal.addEventListener('abort', () => resolve(ledger.updateTask(t.id, { status: 'cancelled' }))))
    },
  })
  const a = mk('a')
  q.enqueue(a)
  await tick()
  expect(q.cancel(a.id)).toBe(true)
  expect(signal!.aborted).toBe(true)
  expect(q.cancel('missing')).toBe(false)
})

test('run rejection does not wedge the queue', async () => {
  let calls = 0
  const q = new TaskQueue({
    ledger,
    maxConcurrency: 1,
    run: async (t) => {
      calls++
      if (t.prompt === 'a') throw new Error('boom')
      return t
    },
  })
  q.enqueue(mk('a'))
  q.enqueue(mk('b'))
  await tick()
  await tick()
  expect(calls).toBe(2)
})

test('onSettled fires after the running slot is released', async () => {
  const seen: { running: number; queued: number }[] = []
  const q: TaskQueue = new TaskQueue({ ledger, maxConcurrency: 1, run: async (t) => ledger.updateTask(t.id, { status: 'done' }), onSettled: () => seen.push(q.counts()) })
  q.enqueue(mk('a'))
  await tick()
  await tick()
  expect(seen).toEqual([{ running: 0, queued: 0 }])
})

test('counts exclude tasks that already have a final status while their slot is still held', async () => {
  const g = gatedRun()
  const q = new TaskQueue({ ledger, maxConcurrency: 1, run: g.run })
  const a = mk('a')
  q.enqueue(a)
  await tick()
  ledger.updateTask(a.id, { status: 'done' })
  expect(q.counts()).toEqual({ running: 0, queued: 0 })
})

test('shutdown aborts running tasks with the shutdown reason and leaves queued ones alone', async () => {
  let reason: unknown
  const q = new TaskQueue({
    ledger,
    maxConcurrency: 1,
    run: (t, ac) =>
      new Promise((resolve) =>
        ac.signal.addEventListener('abort', () => {
          reason = ac.signal.reason
          resolve(t)
        }),
      ),
  })
  q.enqueue(mk('a'))
  const b = mk('b')
  q.enqueue(b)
  await tick()
  q.shutdown()
  await tick()
  expect(reason).toBe(SHUTDOWN)
  expect(ledger.getTask(b.id)!.status).toBe('queued')
  expect(q.counts().queued).toBe(1)
})

test('短暂唤醒时任务先排着，真醒了再开跑', async () => {
  const g = gatedRun()
  let awake = false
  const q = new TaskQueue({ ledger, maxConcurrency: 2, run: g.run, awake: async () => awake, awakeRetryMs: 5 })
  q.enqueue(mk('a'))
  q.enqueue(mk('b'))
  await new Promise((r) => setTimeout(r, 30))
  expect(g.started).toEqual([])
  expect(q.counts()).toEqual({ running: 0, queued: 2 })
  awake = true
  await new Promise((r) => setTimeout(r, 30))
  expect(g.started).toEqual(['a', 'b'])
})
