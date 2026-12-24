import { expect, test } from 'nsh/test'
import { createStream, type StreamConn } from './stream'

function harness(plan: ('fail' | 'open')[]) {
  const delays: number[] = []
  const pending: (() => void)[] = []
  const statuses: string[] = []
  const conns: { close: () => void }[] = []
  let i = 0
  const connect = async (): Promise<StreamConn> => {
    const step = plan[i++] ?? 'fail'
    if (step === 'fail') throw new Error('refused')
    let end: (v: string | null) => void = () => {}
    const queue: (string | null)[] = []
    const c: StreamConn = {
      read: () => (queue.length ? Promise.resolve(queue.shift()!) : new Promise((r) => (end = r))),
      close: async () => end(null),
    }
    conns.push({ close: () => end(null) })
    return c
  }
  const s = createStream({
    url: 'ws://x',
    connect,
    onMessage: () => {},
    onStatus: (st) => statuses.push(st),
    schedule: (fn, ms) => {
      delays.push(ms)
      pending.push(fn)
    },
  })
  const flush = () => new Promise<void>((r) => setTimeout(r, 0))
  const fire = async () => {
    pending.shift()!()
    await flush()
  }
  return { s, delays, statuses, conns, fire, flush }
}

test('reconnect backoff doubles from 1s and resets after a successful open', async () => {
  const h = harness(['fail', 'fail', 'fail', 'open', 'fail'])
  await h.flush()
  await h.fire()
  await h.fire()
  expect(h.delays).toEqual([1000, 2000, 4000])
  await h.fire()
  expect(h.statuses.includes('open')).toBe(true)
  h.conns[0].close()
  await h.flush()
  expect(h.delays).toEqual([1000, 2000, 4000, 1000])
})

test('backoff is capped at 30s', async () => {
  const h = harness(Array(8).fill('fail'))
  await h.flush()
  for (let k = 0; k < 6; k++) await h.fire()
  expect(h.delays.at(-1)).toBe(30000)
})
