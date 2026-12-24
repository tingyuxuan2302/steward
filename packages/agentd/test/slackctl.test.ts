import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { beforeEach, expect, test } from 'vitest'
import { classify } from '../src/guard/classify.js'
import { evaluate } from '../src/guard/guard.js'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'
import { SlackctlClient } from '../src/slack/slackctl.js'
import { SlackctlListener, type ListenerEvent } from '../src/slack/listener.js'
import { SlackPoller } from '../src/slack/poller.js'

function fakeExec(responses: Record<string, unknown>) {
  const calls: string[][] = []
  const exec = async (args: string[]) => {
    calls.push(args)
    const key = Object.keys(responses).find((k) => args.join(' ').startsWith(k))
    if (!key) throw new Error(`unexpected: ${args.join(' ')}`)
    const r = responses[key]
    if (r instanceof Error) throw r
    return JSON.stringify(r)
  }
  return { exec, calls }
}

const AUTH = { ok: true, url: 'https://acme.slack.com/', team: 'Acme', user: 'me', user_id: 'U1', team_id: 'T1' }

test('authTest maps auth test output and remembers the workspace url', async () => {
  const { exec } = fakeExec({ 'auth test': AUTH })
  const c = new SlackctlClient(exec)
  expect(await c.authTest()).toEqual({ userId: 'U1', team: 'Acme' })
  expect(await c.permalink('C9', '1700000000.000200')).toBe('https://acme.slack.com/archives/C9/p1700000000000200')
})

test('searchMessages maps fields; DM by channel id or mpdm name; bot when no user; thread from permalink', async () => {
  const { exec, calls } = fakeExec({
    'search messages': {
      total: 3,
      messages: [
        { channel_id: 'D1', channel_name: 'alice', ts: '10.1', user: 'U2', user_name: 'alice', text: '问题', permalink: 'https://acme.slack.com/archives/D1/p101' },
        { channel_id: 'C9', channel_name: 'dev', ts: '20.2', user: 'U3', user_name: 'bob', text: '<@U1> 看下', permalink: 'https://acme.slack.com/archives/C9/p202?thread_ts=19.0&cid=C9' },
        { channel_id: 'G7', channel_name: 'mpdm-a--b--me-1', ts: '30.3', user_name: 'deploy-bot', text: 'x', permalink: 'p' },
      ],
    },
  })
  const ms = await new SlackctlClient(exec).searchMessages('is:dm', 50)
  expect(calls[0]).toEqual(['search', 'messages', 'is:dm', '--limit', '50'])
  expect(ms[0]).toMatchObject({ channel: 'D1', isDm: true, threadTs: null, userId: 'U2', userName: 'alice', isBot: false })
  expect(ms[1]).toMatchObject({ channel: 'C9', isDm: false, threadTs: '19.0', channelName: 'dev' })
  expect(ms[2]).toMatchObject({ isDm: true, isBot: true })
})

test('postMessage passes text as one argument and the thread flag; parses ts from either shape', async () => {
  const a = fakeExec({ 'message send': { ok: true, channel: 'C9', ts: '6.6' } })
  expect(await new SlackctlClient(a.exec).postMessage({ channel: 'C9', text: '多行\n回复 "带引号"', threadTs: '19.0' })).toEqual({ channel: 'C9', ts: '6.6' })
  expect(a.calls[0]).toEqual(['message', 'send', 'C9', '多行\n回复 "带引号"', '--thread-ts', '19.0'])
  const b = fakeExec({ 'message send': { channel_id: 'D1', message: { ts: '7.7' } } })
  expect(await new SlackctlClient(b.exec).postMessage({ channel: 'D1', text: 'hi' })).toEqual({ channel: 'D1', ts: '7.7' })
  expect(b.calls[0]).toEqual(['message', 'send', 'D1', 'hi'])
})

test('replies lists the thread', async () => {
  const { exec, calls } = fakeExec({ 'message list': [{ channel_id: 'C9', ts: '19.0', user: 'U3', text: '根' }, { channel_id: 'C9', ts: '20.2', user: 'U2', text: '回' }] })
  expect(await new SlackctlClient(exec).replies('C9', '19.0', 20)).toEqual([
    { userId: 'U3', text: '根', ts: '19.0' },
    { userId: 'U2', text: '回', ts: '20.2' },
  ])
  expect(calls[0]).toEqual(['message', 'list', 'C9', '--thread-ts', '19.0', '--limit', '20'])
})

// —— 实时监听 ——
function fakeChild() {
  const stdout = new PassThrough()
  let exitCb: ((code: number | null) => void) | null = null
  return {
    child: { stdout, on: (ev: string, cb: (code: number | null) => void) => (ev === 'exit' ? (exitCb = cb) : undefined), kill: () => exitCb?.(0) },
    line: (o: unknown) => stdout.write(JSON.stringify(o) + '\n'),
    exit: (code: number) => exitCb?.(code),
  }
}

test('listener emits messages from others, flags my own, and handles control lines', async () => {
  const f = fakeChild()
  const events: ListenerEvent[] = []
  const l = new SlackctlListener({ spawn: () => f.child as never, onEvent: (e) => events.push(e), schedule: () => {} })
  l.start()
  f.line({ type: '_connected', self: { id: 'U1', team_name: 'Acme' }, via: 'rtm.connect' })
  f.line({ type: 'message', channel: 'D1', ts: '10.1', user: 'U2', text: '问题', from_self: false, is_dm: true, is_mention: false })
  f.line({ type: 'message', channel: 'D1', ts: '10.2', user: 'U1', text: '我自己', from_self: true, is_dm: true })
  f.line({ type: 'message', channel: 'C9', ts: '20.2', thread_ts: '19.0', user: 'U3', text: '<@U1> 看下', from_self: false, is_dm: false, is_mention: true })
  f.line({ type: '_reconnected', attempts: 2 })
  f.line({ type: '_auth_error', error: 'invalid_auth' })
  await new Promise((r) => setTimeout(r, 10))
  expect(events.map((e) => e.kind)).toEqual(['connected', 'message', 'own', 'message', 'reconnected', 'error'])
  expect(events[1]).toMatchObject({ kind: 'message', message: { channel: 'D1', ts: '10.1', isDm: true, threadTs: null, userId: 'U2' } })
  expect(events[2]).toEqual({ kind: 'own', channel: 'D1' })
  expect(events[3]).toMatchObject({ kind: 'message', message: { channel: 'C9', threadTs: '19.0', isDm: false } })
  expect(events[5]).toMatchObject({ kind: 'error', detail: 'slackctl 登录失效：invalid_auth，运行 slackctl auth import-desktop' })
})

test('listener restarts with backoff after the process exits', async () => {
  const children = [fakeChild(), fakeChild()]
  let n = 0
  const delays: number[] = []
  const pending: (() => void)[] = []
  const l = new SlackctlListener({
    spawn: () => children[n++].child as never,
    onEvent: () => {},
    schedule: (fn, ms) => (delays.push(ms), pending.push(fn)),
  })
  l.start()
  children[0].exit(1)
  expect(delays).toEqual([5000])
  pending.shift()!()
  expect(n).toBe(2)
  l.stop()
  children[1].exit(0)
  expect(delays).toEqual([5000])
})

// —— 护栏 ——
const g = { paused: false, protectedBranches: [], cwd: '/', currentBranch: async () => null }
test('slackctl writes are external and blocked; reads are fine', async () => {
  for (const cmd of ['slackctl message send C9 hi', '~/.local/bin/slackctl message react add C9 1.0 eyes', 'slackctl file upload a.png C9', 'slackctl channel invite x U1']) {
    expect(classify('Bash', { command: cmd }).external).toBe(true)
    expect(await evaluate('Bash', { command: cmd }, g)).toEqual({ allow: false, reason: 'Slack 消息只能用 reply_slack 回到当前会话' })
  }
  for (const cmd of ['slackctl message list C9 --limit 5', 'slackctl search messages foo', 'slackctl user get U1']) {
    expect(classify('Bash', { command: cmd }).external).toBe(false)
  }
})

// —— 实时消息进入同一条流水线 ——
let ledger: Ledger
beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-sctl-')))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
  const { mkdir, writeFile } = await import('node:fs/promises')
  await mkdir(join(p.root, 'playbooks'), { recursive: true })
  await writeFile(join(p.root, 'playbooks', 'qa.yaml'), 'id: qa\ntrigger:\n  source: slack\nprompt: "{{userName}}: {{text}}"\n')
  poller = new SlackPoller({
    ledger, paths: p, defaultCwd: '/', enqueue: (t) => enqueued.push(t),
    connect: async () => ({ key: 'slackctl', label: 'slackctl', client: new SlackctlClient(fakeExec({ 'auth test': AUTH, 'search messages': { messages: [] }, 'user get': { id: 'U2', name: 'alice', real_name: 'Alice' } }).exec) }),
  })
  enqueued = []
})
let poller: SlackPoller
let enqueued: { prompt: string; objectKey: string | null }[]

test('live messages are routed once even if search finds them later', async () => {
  await poller.tick()
  const m = { channel: 'D1', channelName: '', isDm: true, ts: '10.1', threadTs: null, userId: 'U2', userName: '', text: '问题', permalink: '', isBot: false }
  await poller.ingest([m])
  await poller.ingest([m])
  expect(enqueued).toHaveLength(1)
  expect(enqueued[0]).toMatchObject({ objectKey: 'slack:D1', prompt: 'Alice: 问题' })
  expect(poller.status()).toMatchObject({ status: 'ok', detail: 'slackctl · Acme' })
})

test('isBotUser 读 user get 的 is_bot，并与名字共用一次查询', async () => {
  const f = fakeExec({ 'user get': { id: 'UBOT', name: 'meegle', real_name: 'Meegle', is_bot: true } })
  const c = new SlackctlClient(f.exec)
  expect(await c.isBotUser('UBOT')).toBe(true)
  expect(await c.userName('UBOT')).toBe('Meegle')
  expect(f.calls.filter((x) => x.join(' ').startsWith('user get'))).toHaveLength(1)
})

test('conversationInfo：按私信列表判定群私信（改过名的也认得），不在列表里的算频道，D 开头不用查', async () => {
  const { exec, calls } = fakeExec({
    'channel list': [
      { id: 'C0EXAMPLE02', name: '后台项目（新）的 O 们', is_mpim: true },
      { id: 'D09PVHJASCX', is_im: true },
    ],
  })
  const c = new SlackctlClient(exec)
  expect(await c.conversationInfo('C0EXAMPLE02')).toEqual({ kind: 'mpim', name: '后台项目（新）的 O 们' })
  expect(await c.conversationInfo('C123')).toEqual({ kind: 'channel', name: '' })
  expect(await c.conversationInfo('D1')).toEqual({ kind: 'im', name: '' })
  // 列表 5 分钟内只拉一次
  expect(calls.filter((a) => a[0] === 'channel')).toHaveLength(1)
})
