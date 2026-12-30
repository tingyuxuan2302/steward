import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, test } from 'vitest'
import type { Task } from '@personal-agent/protocol'
import { answerDecision } from '../src/decisions.js'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths, type Paths } from '../src/paths.js'
import { SlackError, type SlackMessage } from '../src/slack/client.js'
import { SlackPoller, tsAfter } from '../src/slack/poller.js'

let p: Paths
let ledger: Ledger
let enqueued: Task[]
beforeEach(async () => {
  p = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-poll-')))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
  enqueued = []
  await mkdir(join(p.root, 'playbooks'), { recursive: true })
  await writeFile(join(p.root, 'playbooks', 'qa.yaml'), 'id: qa\ntrigger:\n  source: slack\nprompt: "{{text}}"\n')
})

const msg: SlackMessage = { channel: 'D1', channelName: 'a', isDm: true, ts: '10.1', threadTs: null, userId: 'U2', userName: 'a', text: '问题', permalink: 'p', isBot: false }

function poller(o: { token?: string | null; poll?: () => Promise<SlackMessage[]>; authTest?: () => Promise<{ userId: string; team: string }>; debounceMs?: number; history?: () => Promise<{ userId: string; text: string; ts: string; threadTs: null }[]>; bots?: string[]; extra?: Record<string, unknown> }) {
  let authCalls = 0
  const fakeClient = {
    authTest: o.authTest ?? (async () => (authCalls++, { userId: 'U1', team: 'acme' })),
    replies: async () => [],
    history: o.history ?? (async () => []),
    postMessage: async () => ({ channel: 'x', ts: '1' }),
    permalink: async () => null,
    isBotUser: async (id: string) => (o.bots ?? []).includes(id),
    ...o.extra,
  }
  const pl = new SlackPoller({
    ledger,
    paths: p,
    defaultCwd: '/home',
    enqueue: (t) => enqueued.push(t),
    readToken: async () => (o.token === undefined ? 'xoxp-1' : o.token),
    makeClient: () => fakeClient as never,
    makeSource: () => ({ poll: o.poll ?? (async () => [msg]) }),
    debounceMs: o.debounceMs,
  })
  return { pl, authCalls: () => authCalls }
}

test('no token → status off and nothing happens', async () => {
  const { pl } = poller({ token: null })
  await pl.tick()
  expect(pl.status()).toEqual({ status: 'off', detail: '未配置 Slack：运行 agentd slack login，或安装 slackctl 并 slackctl auth import-desktop' })
  expect(enqueued).toEqual([])
})

test('new messages become queued slack tasks; auth is cached', async () => {
  const { pl, authCalls } = poller({})
  await pl.tick()
  await pl.tick()
  expect(pl.status()).toEqual({ status: 'ok', detail: 'acme' })
  // 第二次的消息要等同会话第一个任务结束后才合成新任务
  expect(enqueued).toHaveLength(1)
  expect(enqueued[0]).toMatchObject({ source: 'slack', objectKey: 'slack:D1', prompt: '问题' })
  expect(authCalls()).toBe(1)
  expect(pl.connection()).toMatchObject({ me: 'U1' })
})

test('只发截图不打字：附件下载到本地，路径拼进正文', async () => {
  const downloaded: string[] = []
  const { pl } = poller({
    poll: async () => [{ ...msg, text: '' }],
    extra: {
      messageFiles: async () => [
        { id: 'F1', name: 'image.png', mimetype: 'image/png' },
        { id: 'F2', name: 'a/b.pdf', mimetype: '' },
      ],
      downloadFile: async (f: { id: string }, dest: string) => {
        if (f.id === 'F2') throw new Error('boom')
        downloaded.push(dest)
      },
    },
  })
  await pl.tick()
  const dest = join(p.attachments, 'slack-D1-10.1', '1-image.png')
  expect(downloaded).toEqual([dest])
  expect(enqueued[0].prompt).toBe(`[附件 2 个，图片用 Read 打开本地路径查看]\n- image.png（image/png）：${dest}\n- a/b.pdf（文件，没下载下来）`)
})

test('slack errors surface in status and do not throw', async () => {
  const { pl } = poller({ poll: async () => Promise.reject(new SlackError('invalid_auth')) })
  await pl.tick()
  expect(pl.status()).toEqual({ status: 'error', detail: 'Slack 接口出错：invalid_auth', login: 'agentd slack login' })
})

test('slack 其它错误不带登录命令', async () => {
  const { pl } = poller({ poll: async () => Promise.reject(new SlackError('channel_not_found')) })
  await pl.tick()
  expect(pl.status()).toEqual({ status: 'error', detail: 'Slack 接口出错：channel_not_found' })
})

test('rate limit backs off until retry-after passes', async () => {
  let calls = 0
  let now = 0
  const { pl } = poller({ poll: async () => (calls++, Promise.reject(new SlackError('ratelimited', 30))) })
  ;(pl as unknown as { now: () => number }).now = () => now
  await pl.tick()
  now = 10_000
  await pl.tick()
  expect(calls).toBe(1)
  now = 31_000
  await pl.tick()
  expect(calls).toBe(2)
})

test('playbook errors are reported in status detail', async () => {
  await writeFile(join(p.root, 'playbooks', 'zz-bad.yaml'), 'id: x\n')
  const { pl } = poller({})
  await pl.tick()
  expect(pl.status().detail).toContain('zz-bad.yaml')
})

test('messages in one conversation are batched into a single task after a quiet period', async () => {
  let batch: SlackMessage[] = [
    { ...msg, ts: '20.1', text: 'V1 本来就不带 extra' },
    { ...msg, ts: '20.2', text: '附件的图要从 V4 取' },
  ]
  let now = 0
  const history = async () => [
    { userId: 'U2', text: '附件的图要从 V4 取', ts: '20.2', threadTs: null },
    { userId: 'U2', text: 'V1 本来就不带 extra', ts: '20.1', threadTs: null },
    { userId: 'U1', text: '之前的话', ts: '19.0', threadTs: null },
  ]
  const { pl } = poller({ debounceMs: 30_000, poll: async () => batch, history })
  ;(pl as unknown as { now: () => number }).now = () => now
  await pl.tick()
  expect(enqueued).toHaveLength(0)

  now = 20_000
  batch = [{ ...msg, ts: '20.3', text: '要是 V4 也是 {}，给我 trace id' }]
  await pl.tick()
  expect(enqueued).toHaveLength(0)

  now = 49_000
  batch = []
  expect(await pl.flushDue()).toBe(0)
  now = 51_000
  expect(await pl.flushDue()).toBe(1)
  expect(enqueued).toHaveLength(1)
  expect(enqueued[0].prompt).toBe('V1 本来就不带 extra\n附件的图要从 V4 取\n要是 V4 也是 {}，给我 trace id')
  expect(enqueued[0].trigger).toMatchObject({ ts: '20.3' })
})

test('while the conversation has a task queued or running, new messages wait for it', async () => {
  const { pl } = poller({ poll: async () => [] })
  await pl.tick()
  const running = ledger.createTask({ source: 'slack', prompt: 'x', cwd: '/', objectKey: 'slack:D1' })
  ;(pl as unknown as { now: () => number }).now = () => 0
  await pl.ingest([{ ...msg, ts: '30.1', text: '补充一' }, { ...msg, ts: '30.2', text: '补充二' }])
  expect(enqueued).toHaveLength(0)
  ledger.updateTask(running.id, { status: 'done', finishedAt: new Date().toISOString() })
  expect(await pl.flushDue()).toBe(1)
  expect(enqueued[0].prompt).toBe('补充一\n补充二')
})

test('攒着没生成任务的消息马上出现在收件箱：等对方说完的带预计开始时间，等上一条的标出在等哪个任务', async () => {
  let now = 0
  const { pl } = poller({ debounceMs: 30_000, poll: async () => [] })
  ;(pl as unknown as { now: () => number }).now = () => now
  await pl.tick()
  await pl.ingest([{ ...msg, ts: '50.1', text: '在吗' }])
  now = 10_000
  await pl.ingest([{ ...msg, ts: '50.2', text: '问个字段' }])
  expect(pl.inbox()).toEqual([
    {
      key: 'slack:D1',
      from: 'a',
      channelName: 'a',
      isDm: true,
      text: '在吗\n问个字段',
      count: 2,
      permalink: 'p',
      receivedAt: new Date(0).toISOString(),
      startsAt: new Date(40_000).toISOString(),
      blockedBy: null,
    },
  ])
  const running = ledger.createTask({ source: 'slack', prompt: 'x', cwd: '/', objectKey: 'slack:D1' })
  expect(pl.inbox()[0]).toMatchObject({ startsAt: null, blockedBy: running.id })
  ledger.updateTask(running.id, { status: 'done', finishedAt: new Date().toISOString() })
  now = 40_000
  expect(await pl.flushDue()).toBe(1)
  expect(pl.inbox()).toEqual([])
})

test('会话里有在等对方回话的任务：对方回了就续那个任务的会话，不另起', async () => {
  const { pl } = poller({ poll: async () => [] })
  await pl.tick()
  const waiting = ledger.createTask({ source: 'slack', prompt: 'x', cwd: '/', objectKey: 'slack:D1' })
  ledger.updateTask(waiting.id, { status: 'waiting_reply', sessionId: 's-1', waitingFor: '小林：客户编号' })
  ;(pl as unknown as { now: () => number }).now = () => 0
  await pl.ingest([{ ...msg, ts: '40.1', userName: '小林', text: '客户编号 123' }])
  expect(enqueued).toHaveLength(1)
  expect(enqueued[0].id).toBe(waiting.id)
  expect(enqueued[0].status).toBe('queued')
  expect(enqueued[0].resumePrompt).toContain('小林 在 Slack 回复了')
  expect(enqueued[0].resumePrompt).toContain('客户编号 123')
  // 记下是哪条消息叫醒的：等待卡片副标题显示它
  expect(ledger.getTask(waiting.id)?.wokenBy).toMatchObject({
    from: '小林',
    text: '客户编号 123',
    at: new Date(40_100).toISOString(),
  })
  expect(ledger.listTasks()).toHaveLength(1)
})

test('不是被消息叫醒的重新排队（回答决定、审批结果）：清掉上次叫醒它的消息', () => {
  const t = ledger.createTask({ source: 'slack', prompt: 'x', cwd: '/', objectKey: 'slack:D1' })
  ledger.requeueWithPrompt(t.id, 'p', undefined, { from: 'A', text: 'b', at: '2026-01-01T00:00:00.000Z', permalink: '' })
  expect(ledger.getTask(t.id)?.wokenBy?.from).toBe('A')
  ledger.requeueWithPrompt(t.id, 'q')
  expect(ledger.getTask(t.id)?.wokenBy).toBeNull()
})

test('应用账号发来的私信不生成任务，真人的照常', async () => {
  const fromApp = { ...msg, channel: 'D2', ts: '11.1', userId: 'UBOT', userName: 'google calendar' }
  const { pl } = poller({ bots: ['UBOT'], poll: async () => [fromApp, msg] })
  await pl.tick()
  expect(enqueued).toHaveLength(1)
  expect(enqueued[0].objectKey).toContain('D1')
})

test('别的会话里亲自发过私信：对方回了续那个会话（不论它现在什么状态），等待只用一次', async () => {
  const { pl } = poller({ poll: async () => [] })
  await pl.tick()
  const dev = ledger.createTask({ source: 'manual', prompt: '开发需求', cwd: '/', objectKey: 'meegle:24100009' })
  ledger.updateTask(dev.id, { status: 'done', sessionId: 's-dev' })
  ledger.addReplyWait('slack:D1', dev.id, '30.1')
  ;(pl as unknown as { now: () => number }).now = () => 0
  await pl.ingest([{ ...msg, ts: '40.1', userName: '小叶', text: '改用 business_hours_text' }])
  expect(enqueued).toHaveLength(1)
  expect(enqueued[0].id).toBe(dev.id)
  expect(enqueued[0].resumePrompt).toContain('小叶 在 Slack 回复了')
  expect(enqueued[0].resumePrompt).toContain('改用 business_hours_text')
  expect(ledger.getTask(dev.id)?.wokenBy?.text).toBe('改用 business_hours_text')
  expect(ledger.replyWaitFor('slack:D1')).toBeNull()
})

test('顶层私信对方点进线程回：续原会话不另起，私信顶层那份等待清掉，线程上继续挂着等下一条', async () => {
  const { pl } = poller({ poll: async () => [] })
  await pl.tick()
  const dev = ledger.createTask({ source: 'manual', prompt: '修缺陷', cwd: '/', objectKey: 'meegle:24100010' })
  ledger.updateTask(dev.id, { status: 'done', sessionId: 's-dev' })
  ledger.addReplyWait('slack:D1', dev.id, '30.1')
  ledger.addReplyWait('slack:D1:30.1', dev.id, '30.1')
  ;(pl as unknown as { now: () => number }).now = () => 0
  await pl.ingest([{ ...msg, ts: '40.1', threadTs: '30.1', userName: '小九', text: 'A' }])
  expect(enqueued.map((t) => t.id)).toEqual([dev.id])
  expect(enqueued[0].resumePrompt).toContain('小九 在 Slack 回复了')
  expect(ledger.listTasks()).toHaveLength(1)
  expect(ledger.replyWaitFor('slack:D1:30.1')).toMatchObject({ task: { id: dev.id }, sentTs: '40.1' })
  expect(ledger.replyWaitFor('slack:D1')).toBeNull()
  // 先回的是自动回复，本人后来在同一线程里再回：还续这个任务，不另起
  ledger.updateTask(dev.id, { status: 'waiting_reply' })
  await pl.ingest([{ ...msg, ts: '50.1', threadTs: '30.1', userName: '小九', text: 'B' }])
  expect(enqueued.map((t) => t.id)).toEqual([dev.id, dev.id])
  expect(ledger.listTasks()).toHaveLength(1)
})

test('私信等回复的任务正在跑：回复先攒着，跑完再送进去', async () => {
  const { pl } = poller({ poll: async () => [] })
  await pl.tick()
  const dev = ledger.createTask({ source: 'manual', prompt: '开发需求', cwd: '/', objectKey: 'meegle:1' })
  ledger.updateTask(dev.id, { status: 'running', sessionId: 's-dev' })
  ledger.addReplyWait('slack:D1', dev.id, '30.1')
  ;(pl as unknown as { now: () => number }).now = () => 0
  await pl.ingest([{ ...msg, ts: '40.1', text: '回复' }])
  expect(enqueued).toHaveLength(0)
  ledger.updateTask(dev.id, { status: 'done' })
  await pl.flushDue()
  expect(enqueued.map((t) => t.id)).toEqual([dev.id])
})

test('等待登记之前的旧消息不算回复，照常生成任务', async () => {
  const { pl } = poller({ poll: async () => [] })
  await pl.tick()
  const dev = ledger.createTask({ source: 'manual', prompt: '开发需求', cwd: '/', objectKey: 'meegle:1' })
  ledger.updateTask(dev.id, { status: 'done', sessionId: 's-dev' })
  ledger.addReplyWait('slack:D1', dev.id, '50.1')
  ;(pl as unknown as { now: () => number }).now = () => 0
  await pl.ingest([{ ...msg, ts: '40.1' }])
  expect(enqueued).toHaveLength(1)
  expect(enqueued[0].id).not.toBe(dev.id)
  expect(ledger.replyWaitFor('slack:D1')).not.toBeNull()
})

test('消息被挪到另一个会话（ts 和发言人不变）：不再起任务', async () => {
  const old = { ...msg, channel: 'C1', isDm: false, ts: '20.1' }
  ledger.recordEvent('slack', 'C1:20.1', old)
  const moved = { ...old, channel: 'C2' }
  ledger.recordEvent('slack', 'C2:20.1', moved)
  const other = { ...old, channel: 'C2', ts: '20.1', userId: 'U9' }
  const fresh = { ...old, channel: 'C2', ts: '21.1' }
  const { pl } = poller({ poll: async () => [moved, other, fresh] })
  await pl.tick()
  // 只有新发的那条、以及恰好同 ts 但不是同一个人的那条会起任务
  expect(enqueued.map((t) => t.objectKey).sort()).toEqual(['slack:C2:20.1', 'slack:C2:21.1'])
  expect(enqueued.find((t) => t.objectKey === 'slack:C2:20.1')?.trigger).toMatchObject({ userId: 'U9' })
})

describe('按会话收消息', () => {
  const mpim = (ts: string, text: string) => ({ ...msg, channel: 'G1', channelName: '', isDm: false, ts, text, permalink: '' })
  const info = { conversationInfo: async (c: string) => (c === 'G1' ? { kind: 'mpim', name: '后台项目的 O 们' } : null) }

  test('实时监听把群私信标成频道：按会话列表改判成私信，几条消息合成一个任务', async () => {
    const { pl } = poller({ poll: async () => [], debounceMs: 1000, extra: info })
    await pl.tick()
    const clock = { t: 0 }
    ;(pl as unknown as { now: () => number }).now = () => clock.t
    await pl.ingest([mpim('50.1', '结项提报差一个服务端上线证明')])
    await pl.ingest([mpim('50.2', '有服务端的发版吗')])
    clock.t = 5000
    await pl.flushDue()
    expect(enqueued).toHaveLength(1)
    expect(enqueued[0].objectKey).toBe('slack:G1')
    expect(enqueued[0].trigger).toMatchObject({ isDm: true, channelName: '后台项目的 O 们', replyThreadTs: '50.2' })
    expect(enqueued[0].prompt).toContain('结项提报差一个服务端上线证明\n有服务端的发版吗')
  })

  test('线索缺条：从会话里把漏掉的拉回来；处理过的不再处理', async () => {
    const history = async () => [
      { userId: 'U3', text: '我真要被这个烦死', ts: '60.2', threadTs: null },
      { userId: 'U2', text: '有服务端的发版吗', ts: '60.1', threadTs: null },
      { userId: 'U2', text: '昨天的旧消息', ts: '59.9', threadTs: null },
    ]
    const { pl } = poller({ poll: async () => [], history, extra: info })
    await pl.tick()
    await pl.ingest([mpim('60.1', '有服务端的发版吗')])
    expect(enqueued).toHaveLength(1)
    // 第一次见到的会话从最早那条线索开始：59.9 不算，60.2 虽然没来线索也拉进来
    expect(enqueued[0].prompt).toContain('有服务端的发版吗\n我真要被这个烦死')
    expect(enqueued[0].prompt).not.toContain('昨天的旧消息')
    ledger.updateTask(enqueued[0].id, { status: 'failed' })
    // 搜索晚到的同一条：读取进度已经过了它
    await pl.ingest([mpim('60.2', '我真要被这个烦死')])
    expect(enqueued).toHaveLength(1)
  })

  test('同一会话再来消息：续上一轮的任务，它留的待决定作废', async () => {
    const { pl } = poller({ poll: async () => [] })
    await pl.tick()
    ;(pl as unknown as { now: () => number }).now = () => Date.now()
    await pl.ingest([{ ...msg, ts: '70.1', text: '有服务端的发版吗' }])
    const first = enqueued[0]
    ledger.updateTask(first.id, { status: 'waiting_decision', sessionId: 's-1', finishedAt: new Date().toISOString() })
    const d = ledger.createDecision({ taskId: first.id, question: '怎么回？', context: '', suggestion: null, replyTarget: { channel: 'D1', threadTs: null, permalink: '' } })
    await pl.ingest([{ ...msg, ts: '70.2', userName: 'Carol', text: '有证明也给她个好了' }])
    expect(enqueued).toHaveLength(2)
    expect(enqueued[1].id).toBe(first.id)
    expect(enqueued[1].resumePrompt).toContain('Carol 在同一个 Slack 会话里又发了')
    expect(enqueued[1].resumePrompt).toContain('有证明也给她个好了')
    // 卡片换成这一轮的新消息，不再挂着上一轮的结论
    expect(enqueued[1].summary).toBe('Carol 又发了：有证明也给她个好了')
    // 私信续上一轮：回到刚发的这条消息的线程里，不回到第一条下面
    expect(enqueued[1].trigger).toMatchObject({ ts: '70.2', replyThreadTs: '70.2' })
    expect(ledger.listTasks()).toHaveLength(1)
    expect(ledger.listDecisions({ status: 'pending' }).map((x) => x.id)).not.toContain(d.id)
  })

  test('私信上一轮太久以前或失败了：另起任务；上下文再长也接着同一个会话（续跑前先压缩）', async () => {
    const { pl } = poller({ poll: async () => [] })
    await pl.tick()
    ;(pl as unknown as { now: () => number }).now = () => Date.now()
    const old = ledger.createTask({ source: 'slack', prompt: 'x', cwd: '/', objectKey: 'slack:D1' })
    ledger.updateTask(old.id, { status: 'done', sessionId: 's-old', finishedAt: new Date(Date.now() - 25 * 3600_000).toISOString() })
    await pl.ingest([{ ...msg, ts: '80.1' }])
    expect(enqueued[0].id).not.toBe(old.id)
    ledger.updateTask(enqueued[0].id, { status: 'done', sessionId: 's-2', finishedAt: new Date().toISOString(), contextTokens: 350_000 })
    await pl.ingest([{ ...msg, ts: '80.2' }])
    expect(enqueued).toHaveLength(2)
    expect(enqueued[1].id).toBe(enqueued[0].id)
    ledger.updateTask(enqueued[1].id, { status: 'failed', sessionId: 's-2', finishedAt: new Date().toISOString() })
    await pl.ingest([{ ...msg, ts: '80.3' }])
    expect(new Set(enqueued.map((t) => t.id)).size).toBe(2)
  })

  test('频道线程是同一件事：上一轮过了好几天也接着它的会话', async () => {
    const { pl } = poller({ poll: async () => [] })
    await pl.tick()
    ;(pl as unknown as { now: () => number }).now = () => Date.now()
    const old = ledger.createTask({ source: 'slack', prompt: 'x', cwd: '/', objectKey: 'slack:C1:70.1' })
    ledger.updateTask(old.id, { status: 'done', sessionId: 's-old', finishedAt: new Date(Date.now() - 5 * 86400_000).toISOString() })
    expect((pl as unknown as { resumable: (k: string) => { id: string } | null }).resumable('slack:C1:70.1')?.id).toBe(old.id)
  })
})

test('tsAfter 按微秒比，不丢精度', () => {
  expect(tsAfter('1797240881.511859', '1797240881.511858')).toBe(true)
  expect(tsAfter('1797240881.511858', '1797240881.511859')).toBe(false)
  expect(tsAfter('1797240881.5', '1797240881.499999')).toBe(true)
  expect(tsAfter('10.1', '9.9')).toBe(true)
})

test('频道线程里在等回复：对方不 @ 我直接在线程里回，也能主动读到并续那个任务', async () => {
  const thread = [
    { userId: 'U9', text: '测试进度小结', ts: '100.1' },
    { userId: 'U1', text: '二选一：门店下拉还是模糊搜索', ts: '200.1' },
    { userId: 'U3', text: '2', ts: '300.1' },
  ]
  const { pl } = poller({ poll: async () => [], extra: { replies: async () => thread } })
  await pl.tick()
  const waiting = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/', objectKey: 'slack:C9:100.1' })
  ledger.updateTask(waiting.id, { status: 'waiting_reply', sessionId: 's-1', waitingFor: 'Murphy：二选一' })
  ;(pl as unknown as { now: () => number }).now = () => 0
  await pl.tick()
  expect(enqueued).toHaveLength(1)
  expect(enqueued[0].id).toBe(waiting.id)
  expect(enqueued[0].resumePrompt).toContain('2')
  // 已读过的不再送第二次
  ledger.updateTask(waiting.id, { status: 'waiting_reply' })
  await pl.tick()
  expect(enqueued).toHaveLength(1)
})

test('频道线程：我最后一条之前的旧回复不算', async () => {
  const thread = [
    { userId: 'U9', text: '根', ts: '100.1' },
    { userId: 'U3', text: '旧的', ts: '150.1' },
    { userId: 'U1', text: '问', ts: '200.1' },
  ]
  const { pl } = poller({ poll: async () => [], extra: { replies: async () => thread } })
  await pl.tick()
  const waiting = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/', objectKey: 'slack:C9:100.1' })
  ledger.updateTask(waiting.id, { status: 'waiting_reply', sessionId: 's-1', waitingFor: 'X：y' })
  await pl.tick()
  expect(enqueued).toHaveLength(0)
})

test('待你决定时我亲自在线程里追问了别人：对方不 @ 我直接回，也续那个任务', async () => {
  const thread = [
    { userId: 'U9', text: '根', ts: '100.1' },
    { userId: 'U3', text: '加个权限点', ts: '120.1' },
    { userId: 'U1', text: '只管任务中心还是都管？', ts: '200.1' },
    { userId: 'U3', text: '所有一起', ts: '300.1' },
  ]
  const { pl } = poller({ poll: async () => [], extra: { replies: async () => thread } })
  await pl.tick()
  const t = ledger.createTask({ source: 'slack', prompt: 'x', cwd: '/', objectKey: 'slack:C9:100.1' })
  ledger.updateTask(t.id, { status: 'waiting_decision', sessionId: 's-1', finishedAt: new Date(150_000).toISOString() })
  ;(pl as unknown as { now: () => number }).now = () => 400_000
  await pl.tick()
  expect(enqueued).toHaveLength(1)
  expect(enqueued[0].id).toBe(t.id)
  expect(enqueued[0].resumePrompt).toContain('所有一起')
  expect(enqueued[0].resumePrompt).not.toContain('加个权限点')
})

test('待你决定、停下后我没在线程里说过话：别人的消息不算在等的回复', async () => {
  const thread = [
    { userId: 'U9', text: '根', ts: '100.1' },
    { userId: 'U1', text: '早先说过的', ts: '120.1' },
    { userId: 'U3', text: '闲聊', ts: '300.1' },
  ]
  const { pl } = poller({ poll: async () => [], extra: { replies: async () => thread } })
  await pl.tick()
  const t = ledger.createTask({ source: 'slack', prompt: 'x', cwd: '/', objectKey: 'slack:C9:100.1' })
  ledger.updateTask(t.id, { status: 'waiting_decision', sessionId: 's-1', finishedAt: new Date(150_000).toISOString() })
  ;(pl as unknown as { now: () => number }).now = () => 400_000
  await pl.tick()
  expect(enqueued).toHaveLength(0)
})

test('等回复的事刚交给还没开会话的新任务：回复先攒着，等它跑完这一轮再送进去，不另起', async () => {
  const { pl } = poller({ poll: async () => [] })
  await pl.tick()
  const dev = ledger.createTask({ source: 'adhoc', prompt: '开发需求', cwd: '/', objectKey: 'meegle:1' })
  ledger.addReplyWait('slack:D1', dev.id, '30.1')
  ;(pl as unknown as { now: () => number }).now = () => 0
  await pl.ingest([{ ...msg, ts: '40.1', text: '再试下' }])
  expect(enqueued).toHaveLength(0)
  ledger.updateTask(dev.id, { status: 'done', sessionId: 's-dev' })
  await pl.flushDue()
  expect(enqueued.map((t) => t.id)).toEqual([dev.id])
  expect(enqueued[0].resumePrompt).toContain('再试下')
})

test('决定卡片上点「发送」问了频道线程里的人：对方不 @ 我直接回，续那个任务；接着再回也收得到', async () => {
  const key = 'slack:C1:10.1'
  const t = ledger.createTask({ source: 'slack', prompt: 'p', cwd: '/', objectKey: key })
  ledger.updateTask(t.id, { status: 'waiting_decision', sessionId: 's1' })
  const target = { channel: 'C1', threadTs: '10.1', permalink: null }
  const d = ledger.createDecision({ taskId: t.id, question: 'q', context: '', suggestion: null, replyTarget: target })
  // 以前盯过这个线程，读取进度停在很早
  ledger.setCursor(`slack.watch:${key}`, '11.1')
  await answerDecision(d.id, { action: 'send', text: '要去掉编辑按钮吗' }, {
    ledger, queue: { enqueue: () => {} }, slack: { postMessage: async () => ({ channel: 'C1', ts: '30.1' }) },
  })
  expect(ledger.getTask(t.id)!.status).toBe('done')
  // 发完又跑了一轮，停在别的事上，还留了张卡片
  ledger.updateTask(t.id, { status: 'waiting_decision' })
  const other = ledger.createDecision({ taskId: t.id, question: 'q2', context: '', suggestion: null, replyTarget: target })
  const thread = [
    { userId: 'U2', text: '发话之前的旧消息', ts: '20.1', threadTs: '10.1' },
    { userId: 'U1', text: '要去掉编辑按钮吗', ts: '30.1', threadTs: '10.1' },
    { userId: 'U2', text: '不新增功能吧', ts: '31.1', threadTs: '10.1' },
  ]
  const { pl } = poller({ poll: async () => [], extra: { replies: async () => thread } })
  await pl.tick()
  expect(enqueued.map((x) => x.id)).toEqual([t.id])
  expect(enqueued[0].resumePrompt).toContain('不新增功能吧')
  expect(enqueued[0].resumePrompt).not.toContain('旧消息')
  expect(ledger.getDecision(other.id)!.answer?.action).toBe('superseded')
  ledger.updateTask(t.id, { status: 'done' })
  thread.push({ userId: 'U2', text: '我也改一下', ts: '32.1', threadTs: '10.1' })
  await pl.tick()
  expect(enqueued.map((x) => x.id)).toEqual([t.id, t.id])
  expect(enqueued[1].resumePrompt).toContain('我也改一下')
})

describe('剧本读不到时不丢消息', () => {
  const file = () => join(p.root, 'playbooks', 'qa.yaml')
  const good = 'id: qa\ntrigger:\n  source: slack\nprompt: "{{text}}|{{thread}}"\n'
  const once = () => {
    let sent = false
    return async () => (sent ? [] : ((sent = true), [msg]))
  }

  test('软链断了：消息留在收件箱并报错，剧本恢复后自动处理', async () => {
    await rm(file())
    await symlink('/nonexistent/qa.yaml', file())
    const { pl } = poller({ poll: once() })
    await pl.tick()
    await pl.flushDue()
    expect(enqueued).toEqual([])
    expect(pl.inbox()).toMatchObject([{ key: 'slack:D1', count: 1, held: true }])
    expect(pl.status()).toMatchObject({ status: 'error' })
    expect(pl.status().detail).toContain('qa.yaml')
    expect(pl.status().detail).toContain('1 个会话的消息先留着')
    await rm(file())
    await writeFile(file(), good)
    expect(await pl.flushDue()).toBe(1)
    expect(enqueued).toHaveLength(1)
    expect(pl.inbox()).toEqual([])
    expect(pl.status()).toEqual({ status: 'ok', detail: 'acme' })
  })

  test('剧本文件没了、agentd 又重启过：留着的消息还在', async () => {
    await rm(file())
    await poller({ poll: once() }).pl.tick()
    await writeFile(file(), good)
    const { pl } = poller({ poll: async () => [] })
    expect(pl.inbox()).toMatchObject([{ key: 'slack:D1', held: true }])
    await pl.tick()
    await pl.flushDue()
    expect(enqueued).toHaveLength(1)
    // 处理完就不再留底，再重启也不会重复
    const again = poller({ poll: async () => [] }).pl
    expect(again.inbox()).toEqual([])
  })

  test('留着期间我自己回过的不再处理；别人回过的带给它看', async () => {
    await rm(file())
    const at = { ...msg, channel: 'C1', isDm: false, ts: '10.1', threadTs: '9.1' }
    let later = { userId: 'U1', text: '我回了', ts: '11.1' }
    const { pl } = poller({ poll: async () => [], extra: { replies: async () => [{ userId: 'U2', text: '开头', ts: '9.1' }, { userId: 'U2', text: '问题', ts: at.ts }, later] } })
    await pl.tick()
    await pl.ingest([at])
    expect(pl.inbox()).toHaveLength(1)
    await writeFile(file(), good)
    expect(await pl.flushDue()).toBe(0)
    expect(pl.inbox()).toEqual([])

    await rm(file())
    later = { userId: 'U3', text: '我来答', ts: '21.1' }
    await pl.ingest([{ ...at, ts: '20.1', text: '又问' }])
    await writeFile(file(), good)
    expect(await pl.flushDue()).toBe(1)
    expect(enqueued[0].prompt).toBe('又问|<@U2>: 开头\n<@U2>: 问题\n<@U3>: 我来答')
  })

  test('剧本没问题、只是不管这类消息：照旧不处理，也不报错', async () => {
    await writeFile(file(), 'id: qa\ntrigger:\n  source: slack\n  dm: false\nprompt: x\n')
    const { pl } = poller({ poll: once() })
    await pl.tick()
    expect(pl.inbox()).toEqual([])
    expect(pl.status().status).toBe('ok')
  })

  test('处理时出错：消息放回去，下次再试', async () => {
    const { pl } = poller({ poll: once() })
    const create = ledger.createTask.bind(ledger)
    ledger.createTask = () => { throw new Error('boom') }
    await pl.tick()
    expect(pl.inbox()).toHaveLength(1)
    ledger.createTask = create
    expect(await pl.flushDue()).toBe(1)
    expect(enqueued).toHaveLength(1)
  })
})
