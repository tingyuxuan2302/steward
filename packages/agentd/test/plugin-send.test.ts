import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { hasAiSignature, unsigned } from '../src/agent/tools.js'
import { answerDecision, resolveByOwnReplies } from '../src/decisions.js'
import { evaluate } from '../src/guard/guard.js'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'
import { badged, sendGate, UnsureSent, type PluginSend } from '../src/slack/plugin-send.js'
import { PLUGIN_SEND } from '../src/slack/plugin.js'
import { completeTodo } from '../src/todos.js'

type Msg = { userId: string; text: string; ts: string }
class Client {
  raw = 0
  constructor(private list: Msg[] | null = []) {}
  async postMessage() { this.raw++; return { channel: 'X', ts: '0' } }
  async permalink() { return this.list ? 'link' : null }
  async replies() { if (!this.list) throw new Error('读不到'); return this.list }
}
const open = async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-send-')))
  await ensureDataDir(p)
  return Ledger.open(p)
}
const later = () => String(Date.now() / 1000 + 1)
const unsure: PluginSend = async () => { throw new UnsureSent('等结果超时') }

test('只放行一次发送，参数整个换成真正要发的', () => {
  const g = sendGate({ channel: 'C1', text: '原文', threadTs: '1.1' })
  expect(g.pre('Bash')).toEqual({ allow: false })
  expect(g.pre(PLUGIN_SEND)).toEqual({ allow: true, input: { channel_id: 'C1', message: '原文', thread_ts: '1.1' } })
  expect(g.pre(PLUGIN_SEND)).toEqual({ allow: false })
})

test('认得出 Slack 给插件消息加的真实署名（带星号）', () => {
  for (const s of ['好了 *Sent using* <@U0CLAUDEAPP>', '好了\nSent using <@U0CLAUDEAPP|Claude>']) {
    expect(hasAiSignature(s)).toBe(true)
    expect(unsigned(s)).toBe('好了')
  }
})

test('装了插件：发送走插件，读消息照旧；没装原样返回', async () => {
  const c = new Client()
  const b = badged(c, 'U1', 'slack@slack', async (_p, m) => ({ channel: m.channel, ts: '9.9' }))
  expect(await b.postMessage({ channel: 'C1', text: 'x' })).toEqual({ channel: 'C1', ts: '9.9' })
  expect(await b.permalink()).toBe('link')
  expect(c.raw).toBe(0)
  expect(badged(c, 'U1', null)).toBe(c)
})

test('插件失败就报错，不换通道', async () => {
  const c = new Client()
  const b = badged(c, 'U1', 'slack@slack', async () => { throw new Error('没授权') })
  await expect(b.postMessage({ channel: 'C1', text: 'x' })).rejects.toThrow('没授权')
  expect(c.raw).toBe(0)
})

test('没拿到结果：会话里找到算发出，没有算没发，读不了让用户自己看', async () => {
  const m = { channel: 'C1', text: '看了下：*好了*', threadTs: '1.1' }
  const ts = later()
  const found = badged(new Client([{ userId: 'U2', text: '看了下：好了', ts }, { userId: 'U1', text: '看了下：好了', ts }]), 'U1', 'p', unsure)
  expect(await found.postMessage(m)).toEqual({ channel: 'C1', ts })
  await expect(badged(new Client([{ userId: 'U1', text: '看了下：好了', ts: '1.0' }]), 'U1', 'p', unsure).postMessage(m)).rejects.toThrow('没发出去')
  await expect(badged(new Client(null), 'U1', 'p', unsure).postMessage(m)).rejects.toThrow('不确定')
})

test('发送期间：读到会话里这条不当成你亲自回的；待办回复不会重复发', async () => {
  const ledger = await open()
  const target = { channel: 'C1', threadTs: '1.1', permalink: null }
  const t = ledger.createTask({ source: 'adhoc', prompt: 'p', cwd: '/' })
  const d = ledger.createDecision({ taskId: t.id, question: 'q', context: '', suggestion: null, replyTarget: target })
  let done!: (v: { channel: string; ts: string }) => void
  let n = 0
  const slack = { postMessage: () => (n++, new Promise<{ channel: string; ts: string }>((r) => (done = r))) }
  const deps = { ledger, queue: { enqueue() {} }, slack }
  const ts = later()
  const sending = answerDecision(d.id, { action: 'send', text: 'x' }, deps)
  expect(resolveByOwnReplies(ledger, [{ channel: 'C1', ts, threadTs: '1.1', text: 'x' }])).toEqual([])
  done({ channel: 'C1', ts })
  expect((await sending).status).not.toBe('pending')

  const todo = ledger.createTodo({ taskId: t.id, title: 'a', detail: '', link: null, due: null, replyTarget: target } as never)
  n = 0
  const first = completeTodo(todo.id, '好了', deps)
  await expect(completeTodo(todo.id, '好了', deps)).rejects.toThrow('正在处理')
  done({ channel: 'C1', ts })
  await first
  expect(n).toBe(1)
})

test('装了插件时备用发送工具的确认框不再说「不带标志」', async () => {
  const g = { paused: false, protectedBranches: [], cwd: '/', currentBranch: async () => null, canAsk: true, badged: true }
  const d = await evaluate('mcp__agent__send_slack_message', { channel_id: 'U1', message: 'x' }, g)
  expect(d.allow && d.ask).toContain('确认后才会发出')
  expect(d.allow && d.ask).not.toContain('不会带')
})
