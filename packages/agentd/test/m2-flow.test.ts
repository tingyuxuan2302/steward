import { mkdtemp, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import type { Task } from '@personal-agent/protocol'
import { addTodo, requestDecision, waitForReply, replySlack, sendSlackMessage, ReplyLimiter, ALREADY_REPLIED, type AgentToolContext } from '../src/agent/tools.js'
import { completeTodo, runTodo } from '../src/todos.js'
import { answerDecision, instructPrompt, resolveByOwnReplies } from '../src/decisions.js'
import { evaluate } from '../src/guard/guard.js'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'
import { loadPlaybooks, renderPrompt } from '../src/playbooks.js'
import { routeSlack } from '../src/router.js'
import type { SlackMessage } from '../src/slack/client.js'

let ledger: Ledger
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pa-flow-'))
  const p = resolvePaths(dir)
  await ensureDataDir(p)
  ledger = Ledger.open(p)
})

const msg = (o: Partial<SlackMessage> = {}): SlackMessage => ({
  channel: 'D1', channelName: 'alice', isDm: true, ts: '10.1', threadTs: null, userId: 'U2', userName: 'alice',
  text: '导出页的 amount 字段哪来的？', permalink: 'https://acme.slack.com/archives/D1/p101', isBot: false, ...o,
})

async function writePlaybook(name: string, body: string) {
  await mkdir(join(dir, 'pb'), { recursive: true })
  await writeFile(join(dir, 'pb', name), body)
}

test('playbooks load from yaml, invalid ones are reported and skipped', async () => {
  await writePlaybook('10-qa.yaml', 'id: qa\ntrigger:\n  source: slack\nmodel: claude-sonnet-5-5\ncwd: /code\nprompt: "{{userName}} 问：{{text}}"\n')
  await writePlaybook('20-bad.yaml', 'id: bad\ntrigger: {}\n')
  await writePlaybook('note.txt', 'ignored')
  const { playbooks, errors } = await loadPlaybooks(join(dir, 'pb'))
  expect(playbooks.map((p) => p.id)).toEqual(['qa'])
  expect(errors).toHaveLength(1)
  expect(errors[0]).toContain('20-bad.yaml')
  expect(renderPrompt('{{userName}} 问：{{text}} {{missing}}', { userName: 'alice', text: 'x' })).toBe('alice 问：x ')
})

test('missing playbook dir is not an error', async () => {
  expect(await loadPlaybooks(join(dir, 'nope'))).toEqual({ playbooks: [], errors: [] })
})

test('routeSlack makes a slack task with trigger, object key and rendered prompt', async () => {
  await writePlaybook('qa.yaml', 'id: qa\ntrigger:\n  source: slack\nmodel: claude-sonnet-5-5\ncwd: /code\nprompt: "{{userName}} 在 {{where}} 问：{{text}}\\n上下文：\\n{{thread}}"\n')
  const { playbooks } = await loadPlaybooks(join(dir, 'pb'))
  const t = (await routeSlack(msg({ channel: 'C9', channelName: 'dev', isDm: false, ts: '20.2', threadTs: '19.0' }), {
    playbooks, ledger, defaultCwd: '/home', threadContext: async () => 'bob: 之前的讨论',
  }))!
  expect(t).toMatchObject({ source: 'slack', objectKey: 'slack:C9:19.0', cwd: '/code' })
  expect(t.prompt).toBe('alice 在 #dev 问：导出页的 amount 字段哪来的？\n上下文：\nbob: 之前的讨论')
  expect(t.trigger).toMatchObject({ kind: 'slack', channel: 'C9', replyThreadTs: '19.0', playbookId: 'qa', model: 'claude-sonnet-5-5', isDm: false })
})

test('top-level DMs and channel mentions are both answered in their own thread', async () => {
  await writePlaybook('qa.yaml', 'id: qa\ntrigger:\n  source: slack\nprompt: x\n')
  const { playbooks } = await loadPlaybooks(join(dir, 'pb'))
  const opts = { playbooks, ledger, defaultCwd: '/home', threadContext: async () => '' }
  expect((await routeSlack(msg(), opts))!.trigger!.replyThreadTs).toBe('10.1')
  expect((await routeSlack(msg({ channel: 'C9', isDm: false, ts: '30.3' }), opts))!.trigger!.replyThreadTs).toBe('30.3')
})

test('playbook filters: dm-only playbook ignores channel mentions; no playbook → no task', async () => {
  await writePlaybook('dm.yaml', 'id: dm\ntrigger:\n  source: slack\n  dm: true\n  mention: false\nprompt: x\n')
  const { playbooks } = await loadPlaybooks(join(dir, 'pb'))
  const opts = { playbooks, ledger, defaultCwd: '/home', threadContext: async () => '' }
  expect(await routeSlack(msg({ isDm: false, channel: 'C9' }), opts)).toBeNull()
  expect(await routeSlack(msg(), opts)).not.toBeNull()
  expect(await routeSlack(msg(), { ...opts, playbooks: [] })).toBeNull()
})

// —— agent 工具 ——
function slackTask(o: Partial<Task> = {}): Task {
  return ledger.createTask({ source: 'slack', prompt: 'p', cwd: '/', objectKey: 'slack:D1:10.1', trigger: {
    kind: 'slack', channel: 'D1', channelName: 'alice', isDm: true, ts: '10.1', replyThreadTs: null, permalink: 'https://x/p101',
    userId: 'U2', userName: 'alice', playbookId: 'qa', model: null }, ...o } as never)
}
function ctx(task: Task, posted: { channel: string; text: string; threadTs?: string | null }[], limiter = new ReplyLimiter(20)): AgentToolContext {
  return {
    task,
    ledger,
    limiter,
    me: 'U1',
    repos: [],
    slack: { postMessage: async (m) => (posted.push(m), { channel: m.channel, ts: '99.9' }), permalink: async () => 'https://x/p999' },
  }
}

test('reply_slack posts only to the triggering conversation', async () => {
  const posted: { channel: string; text: string; threadTs?: string | null }[] = []
  const r = await replySlack(ctx(slackTask(), posted), { text: '来自 报表 模板的 amount 列' })
  expect(posted).toEqual([{ channel: 'D1', text: '来自 报表 模板的 amount 列', threadTs: null }])
  // 不加署名；草稿里残留的旧署名（含插件的 @Claude）发出前剥掉
  await replySlack(ctx(slackTask(), posted), { text: '结论\n\n_🤖 由 Claude 代发_' })
  expect(posted[1].text).toBe('结论')
  await replySlack(ctx(slackTask(), posted), { text: '结论\n\nSent using <@U0CLAUDEAPP>' })
  expect(posted[2].text).toBe('结论')
  expect(posted.every((p) => !p.text.includes('<@'))).toBe(true)
  expect(r).toContain('https://x/p999')
})

test('reply_slack refuses on a non-slack task and when the hourly limit is hit', async () => {
  const posted: { channel: string; text: string }[] = []
  const adhoc = ledger.createTask({ source: 'adhoc', prompt: 'p', cwd: '/' })
  await expect(replySlack(ctx(adhoc, posted), { text: 'x' })).rejects.toThrow('派活时也没绑定 Slack 会话')
  const limiter = new ReplyLimiter(1)
  const c = ctx(slackTask(), posted, limiter)
  await replySlack(c, { text: 'a' })
  await expect(replySlack(c, { text: 'b' })).rejects.toThrow('已达到每小时 1 条的 Slack 回复上限')
})

test('reply_slack on a non-slack task goes to the bound conversation, which survives a reload', async () => {
  const posted: { channel: string; text: string; threadTs?: string | null }[] = []
  const bound = ledger.createTask({ source: 'adhoc', prompt: 'p', cwd: '/', replyTarget: { channel: 'D9', threadTs: '20.5', permalink: 'https://x/p205' } })
  expect(ledger.getTask(bound.id)!.replyTarget).toEqual({ channel: 'D9', threadTs: '20.5', permalink: 'https://x/p205' })
  await replySlack(ctx(ledger.getTask(bound.id)!, posted), { text: '改好了' })
  expect(posted).toEqual([{ channel: 'D9', text: '改好了', threadTs: '20.5' }])
})

test('reply_slack 回到绑定的会话：挂上等待，对方回了能续回这个任务', async () => {
  const posted: { channel: string; text: string; threadTs?: string | null }[] = []
  const bound = ledger.createTask({ source: 'adhoc', prompt: 'p', cwd: '/', replyTarget: { channel: 'D9', threadTs: null, permalink: 'https://x/p205' } })
  ledger.updateTask(bound.id, { sessionId: 's1' })
  await replySlack(ctx(ledger.getTask(bound.id)!, posted), { text: 'staging 什么时候发？' })
  expect(ledger.replyWaitFor('slack:D9')?.task.id).toBe(bound.id)
  // 会话自己触发的任务靠 objectKey 就能续上，不另挂等待
  await replySlack(ctx(slackTask({ objectKey: 'slack:D1' }), posted), { text: 'x' })
  expect(ledger.replyWaitFor('slack:D1')).toBeNull()
})

test('reply_slack 回到自己的来源频道线程：也挂上等待，对方不 @ 我也收得到', async () => {
  const t = slackTask({ objectKey: 'slack:C1:10.1', trigger: { ...slackTask().trigger!, channel: 'C1', isDm: false, replyThreadTs: '10.1' } })
  ledger.updateTask(t.id, { sessionId: 's1' })
  await replySlack(ctx(ledger.getTask(t.id)!, []), { text: '是哪个环境？' })
  expect(ledger.replyWaitFor('slack:C1:10.1')).toMatchObject({ task: { id: t.id }, sentTs: '99.9' })
})

test('reply_slack stays silent once I replied myself after the triggering message', async () => {
  const posted: { channel: string; text: string; threadTs?: string | null }[] = []
  let convo: { userId: string; text: string; ts: string }[] = []
  const reads: string[] = []
  const c = (task: Task) => {
    const x = ctx(task, posted)
    x.slack = {
      ...x.slack!,
      history: async (ch) => (reads.push(`history:${ch}`), convo),
      replies: async (ch, ts) => (reads.push(`replies:${ch}:${ts}`), convo),
    }
    return x
  }
  // 我更早说过的、agentd 代发的、带 AI 署名的、别人说的都不算
  ledger.markOwnPost('D1', '10.3')
  convo = [
    { userId: 'U1', text: '早先聊的', ts: '9.0' },
    { userId: 'U1', text: '代发的', ts: '10.3' },
    { userId: 'U1', text: '别处代发\n\n_🤖 由 Claude 代发_', ts: '10.4' },
    { userId: 'U1', text: '旧署名代发\n\nSent using <@U0CLAUDEAPP>', ts: '10.45' },
    { userId: 'U2', text: '补一句', ts: '10.5' },
  ]
  await replySlack(c(slackTask()), { text: 'a' })
  expect(posted).toHaveLength(1)

  convo = [...convo, { userId: 'U1', text: '我来看下', ts: '10.6' }]
  const limiter = new ReplyLimiter(1)
  const x = c(slackTask())
  x.limiter = limiter
  expect(await replySlack(x, { text: 'b' })).toBe(ALREADY_REPLIED)
  expect(posted).toHaveLength(1)
  // 没发就不占每小时额度
  expect(limiter.take()).toBe(true)

  // 线程里的消息读线程
  const inThread = slackTask({ trigger: { ...slackTask().trigger!, channel: 'C9', isDm: false, replyThreadTs: '5.0' } })
  expect(await replySlack(c(inThread), { text: 'c' })).toBe(ALREADY_REPLIED)
  expect(reads.at(-1)).toBe('replies:C9:5.0')

  // 读不到会话照常回复
  const broken = ctx(slackTask(), posted)
  broken.slack = { ...broken.slack!, history: async () => { throw new Error('boom') } }
  await replySlack(broken, { text: 'd' })
  expect(posted).toHaveLength(2)
})

test('wait_for_reply 记下在等谁；Slack 任务提示对方回了会自动接着做', async () => {
  const t = slackTask()
  const r = await waitForReply(ctx(t, []), { who: '小林', about: '给一个有画像的客户编号' })
  expect(ledger.getTask(t.id)!.waitingFor).toBe('小林：给一个有画像的客户编号')
  expect(r).toContain('自动接着')
  await expect(waitForReply(ctx(t, []), { who: ' ', about: 'x' })).rejects.toThrow('都要填')
})

test('request_decision creates a decision with the reply target and pings me unless silent', async () => {
  const posted: { channel: string; text: string }[] = []
  const t = slackTask()
  await requestDecision(ctx(t, posted), { question: '要不要答应周五上线？', context: '产品问能否周五上线', suggestion: '收到，我确认排期后回复你' })
  const [d] = ledger.listDecisions({ status: 'pending' })
  expect(d).toMatchObject({ taskId: t.id, suggestion: '收到，我确认排期后回复你', replyTarget: { channel: 'D1', threadTs: null, permalink: 'https://x/p101' } })
  expect(posted[0].channel).toBe('U1')
  expect(posted[0].text).toContain('要不要答应周五上线？')
  await requestDecision(ctx(t, posted), { question: '安静记一下', context: '', notify: false })
  expect(posted).toHaveLength(1)
})

// —— 回答决定 ——
function setup() {
  const posted: { channel: string; text: string; threadTs?: string | null }[] = []
  const enqueued: Task[] = []
  const t = slackTask()
  ledger.updateTask(t.id, { status: 'waiting_decision' })
  const d = ledger.createDecision({ taskId: t.id, question: 'q', context: 'c', suggestion: '草稿', replyTarget: { channel: 'D1', threadTs: '5.5', permalink: null } })
  const deps = { ledger, queue: { enqueue: (x: Task) => enqueued.push(x) }, slack: { postMessage: async (m: { channel: string; text: string; threadTs?: string | null }) => (posted.push(m), { channel: m.channel, ts: '7.7' }) } }
  return { t, d, posted, enqueued, deps }
}

test('send posts the confirmed text with the AI signature, records it, and closes the task', async () => {
  const { t, d, posted, deps } = setup()
  await answerDecision(d.id, { action: 'send', text: '改过的回复' }, deps)
  expect(posted).toEqual([{ channel: 'D1', text: '改过的回复', threadTs: '5.5' }])
  expect(ledger.listActions(t.id)[0]).toMatchObject({ tool: 'slack.reply（你确认）', status: 'ok' })
  expect(ledger.getTask(t.id)!.status).toBe('done')
})

test('instruct requeues the task with the instruction as its resume prompt', async () => {
  const { t, d, enqueued, deps } = setup()
  await answerDecision(d.id, { action: 'instruct', text: '按 master 回答' }, deps)
  expect(enqueued.map((x) => x.id)).toEqual([t.id])
  expect(ledger.getTask(t.id)).toMatchObject({ status: 'queued', resumePrompt: '用户对「q」的决定：按 master 回答' })
})

test('dismiss closes the task without sending', async () => {
  const { t, d, posted, deps } = setup()
  await answerDecision(d.id, { action: 'dismiss', text: null }, deps)
  expect(posted).toEqual([])
  expect(ledger.getTask(t.id)).toMatchObject({ status: 'done', summary: '已忽略：q' })
})

test('dismiss with an open todo leaves the task waiting on you until the todo is checked off', async () => {
  const { t, d, deps } = setup()
  const todo = ledger.createTodo({ taskId: t.id, title: '确认文案', detail: null, link: null, due: null, replyTarget: null })
  await answerDecision(d.id, { action: 'dismiss', text: null }, deps)
  expect(ledger.getDecision(d.id)!.status).toBe('dismissed')
  expect(ledger.getTodo(todo.id)!.status).toBe('open')
  expect(ledger.getTask(t.id)).toMatchObject({ status: 'waiting_you', summary: '待你跟进：确认文案', reviewedAt: null })
  ledger.completeTodo(todo.id)
  expect(ledger.getTask(t.id)!.status).toBe('done')
})

test('answering twice or sending without a target fails', async () => {
  const { d, deps, t } = setup()
  await answerDecision(d.id, { action: 'dismiss', text: null }, deps)
  await expect(answerDecision(d.id, { action: 'dismiss', text: null }, deps)).rejects.toThrow('这条已经处理过了')
  const d2 = ledger.createDecision({ taskId: t.id, question: 'q2', context: '', suggestion: null, replyTarget: null })
  await expect(answerDecision(d2.id, { action: 'send', text: 'x' }, deps)).rejects.toThrow('没有可回复的会话')
})

// —— Slack 护栏 ——
const g = { paused: false, protectedBranches: [], cwd: '/', currentBranch: async () => null }
test('other Slack senders are blocked; our reply tool is allowed', async () => {
  expect(await evaluate('mcp__plugin_slack_slack__slack_send_message', {}, g)).toMatchObject({ allow: false })
  expect(await evaluate('mcp__agent__send_slack_message', {}, g)).toEqual({ allow: false, reason: 'Slack 消息只能用 reply_slack 回到当前会话' })
  expect(await evaluate('mcp__plugin_slack_slack__slack_read_channel', {}, g)).toEqual({ allow: true })
  expect(await evaluate('Bash', { command: 'curl -X POST https://slack.com/api/chat.postMessage -d text=hi' }, g)).toEqual({ allow: false, reason: 'Slack 消息只能用 reply_slack 回到当前会话' })
  expect(await evaluate('mcp__agent__reply_slack', { text: 'x' }, g)).toEqual({ allow: true })
})

test('add_todo records a todo with the source link; completing it can reply in the conversation', async () => {
  const posted: { channel: string; text: string; threadTs?: string | null }[] = []
  const t = slackTask()
  const r = await addTodo(ctx(t, posted), { title: '录手机端素材发给 alice', detail: '先 pull main', due: '2026-12-01' })
  expect(r).toContain('已记入用户的待办')
  expect(posted).toHaveLength(0)
  const [todo] = ledger.listTodos({ status: 'open' })
  expect(todo).toMatchObject({ taskId: t.id, source: 'slack', title: '录手机端素材发给 alice', detail: '先 pull main', due: '2026-12-01', link: 'https://x/p101', replyTarget: { channel: 'D1', threadTs: null } })
  expect(ledger.listActivity({ limit: 1 })[0]).toMatchObject({ kind: 'todo_added', text: '待办：录手机端素材发给 alice' })

  const slack = { postMessage: async (m: { channel: string; text: string; threadTs?: string | null }) => (posted.push(m), { channel: m.channel, ts: '1.1' }) }
  const done = await completeTodo(todo.id, '录好了，发你了', { ledger, slack })
  expect(done.status).toBe('done')
  expect(posted).toEqual([{ channel: 'D1', text: '录好了，发你了', threadTs: null }])
  expect(ledger.listActions(t.id).map((a) => a.tool)).toEqual(['slack.reply（完成待办）'])
  expect(ledger.listTodos({ status: 'open' })).toHaveLength(0)
  await expect(completeTodo(todo.id, null, { ledger, slack })).rejects.toThrow('已经勾掉了')
})

test('a todo without a conversation can be completed but not replied to', async () => {
  const todo = ledger.createTodo({ taskId: null, title: '手动记的事', detail: null, link: null, due: null, replyTarget: null })
  expect(todo.source).toBeNull()
  await expect(completeTodo(todo.id, '好了', { ledger, slack: null })).rejects.toThrow('没有可回复的会话')
  expect((await completeTodo(todo.id, null, { ledger, slack: null })).status).toBe('done')
})

test('add_todo in the same conversation asks first, then rewrites or adds separately instead of appending', async () => {
  const posted: { channel: string; text: string }[] = []
  await addTodo(ctx(slackTask(), posted), { title: '录素材发给 alice', detail: '录 3 遍' })
  const [first] = ledger.listTodos({ status: 'open' })

  const r = await addTodo(ctx(slackTask(), posted), { title: '录素材发给 alice', detail: '文件在 main 上，先 pull' })
  expect(r).toContain('这次没有记')
  expect(r).toContain(first.id)
  expect(ledger.listTodos({ status: 'open' })).toHaveLength(1)

  await addTodo(ctx(slackTask(), posted), { title: '录素材发给 alice', detail: '先 pull main，录 3 遍', replaceId: first.id })
  let open = ledger.listTodos({ status: 'open' })
  expect(open).toHaveLength(1)
  expect(open[0].detail).toBe('先 pull main，录 3 遍')

  await addTodo(ctx(slackTask(), posted), { title: '帮 alice 看 staging 页面', separate: true })
  open = ledger.listTodos({ status: 'open' })
  expect(open.map((x) => x.title).sort()).toEqual(['帮 alice 看 staging 页面', '录素材发给 alice'])

  await expect(addTodo(ctx(slackTask(), posted), { title: 'x', replaceId: 'nope' })).rejects.toThrow('不是这件事里未完成的待办')
})

test('running a todo creates a task whose result is attached to the todo; reopen undoes done', async () => {
  const todo = ledger.createTodo({ taskId: null, title: '录屏', detail: '先 pull main', link: 'https://x/p1', due: null, replyTarget: null })
  const enqueued: Task[] = []
  const queue = { enqueue: (t: Task) => enqueued.push(t) }
  const seen: string[] = []
  ledger.onChange((m) => { if (m.type === 'todo') seen.push(m.todo.work?.status ?? 'none') })
  const running = await runTodo(todo.id, '录 1 遍就行', { ledger, queue, cwd: '/code' })
  expect(enqueued).toHaveLength(1)
  expect(enqueued[0].prompt).toContain('我的待办：录屏')
  expect(enqueued[0].prompt).toContain('我的补充：录 1 遍就行')
  expect(running.work).toMatchObject({ taskId: enqueued[0].id, status: 'queued' })
  await expect(runTodo(todo.id, null, { ledger, queue, cwd: '/code' })).rejects.toThrow('它已经在做这件事了')
  ledger.updateTask(enqueued[0].id, { status: 'done', summary: '已拉代码并录好', result: '已拉代码并录好\n做了什么：git pull', finishedAt: new Date().toISOString() })
  expect(seen.at(-1)).toBe('done')
  expect(ledger.getTodo(todo.id)!.work).toMatchObject({ status: 'done', result: '已拉代码并录好\n做了什么：git pull' })
  expect(ledger.getTask(enqueued[0].id)!.result).toContain('git pull')
  const again = await runTodo(todo.id, null, { ledger, queue, cwd: '/code' })
  expect(enqueued[1].prompt).toContain('上一次你做到这里')
  expect(again.work!.taskId).toBe(enqueued[1].id)
  ledger.completeTodo(todo.id)
  expect(ledger.reopenTodo(todo.id)!.status).toBe('open')
  expect(ledger.reopenTodo(todo.id)).toBeNull()
  // 没选 worktree：在默认目录跑，并告诉它别改代码仓库
  expect(enqueued[0].cwd).toBe('/code')
  expect(enqueued[0].workspace).toBeNull()
  expect(enqueued[0].prompt).toContain('这次没有指定 worktree')
  expect(enqueued[0].prompt).not.toContain('开独立 worktree')
})

test('running a todo in a chosen worktree: it runs there, and another todo can share it', async () => {
  const ws = { path: '/w/fe-wt/feat-a', repo: 'fe', repoPath: '/w/fe', branch: 'feat/a' }
  const enqueued: Task[] = []
  const queue = { enqueue: (t: Task) => enqueued.push(t) }
  const resolved: unknown[] = []
  const deps = { ledger, queue, cwd: '/code', resolveWorkspace: async (req: unknown) => (resolved.push(req), ws) }
  const a = ledger.createTodo({ taskId: null, title: '修导出字段', detail: null, link: null, due: null, replyTarget: null })
  await runTodo(a.id, null, deps, { path: ws.path })
  expect(enqueued[0]).toMatchObject({ cwd: ws.path, workspace: ws })
  expect(enqueued[0].prompt).toContain(`只在 ${ws.path}（fe · feat/a）里改代码`)
  // 待办记住上次在哪做的：接着做时客户端默认还选它
  expect(ledger.getTodo(a.id)!.work!.workspacePath).toBe(ws.path)
  // 同一个 worktree 还有任务在排队：另一条待办照样派进去，各跑各的
  const b = ledger.createTodo({ taskId: null, title: '另一件', detail: null, link: null, due: null, replyTarget: null })
  await runTodo(b.id, null, deps, { path: ws.path })
  expect(enqueued[1]).toMatchObject({ cwd: ws.path })
  expect(ledger.getTodo(b.id)!.work!.workspacePath).toBe(ws.path)
})

test('有 claude 会话的待办：接着原对话 / 上次干活的会话做，不另开任务；选了别的 worktree 就把会话搬过去', async () => {
  const ws = { path: '/w/fe-wt/feat-a', repo: 'fe', repoPath: '/w/fe', branch: 'feat/a' }
  const enqueued: Task[] = []
  const queue = { enqueue: (t: Task) => enqueued.push(t) }
  const moves: { id: string; o: unknown }[] = []
  const deps = {
    ledger, queue, cwd: '/code',
    resolveWorkspace: async () => ws,
    relocate: async (id: string, o: { workspace?: typeof ws; fullEnv?: boolean }) => (moves.push({ id, o }), ledger.moveTask(id, o)),
  }
  const origin = ledger.createTask({ source: 'slack', prompt: 'x', cwd: '/home', objectKey: 'slack:C1:1.1' })
  ledger.updateTask(origin.id, { status: 'done', sessionId: 's-1', finishedAt: new Date().toISOString() })
  const todo = ledger.createTodo({ taskId: origin.id, title: '把分支合进 canary', detail: null, link: null, due: null, replyTarget: null })

  // 没选 worktree：在原对话里做；它是 Slack 分诊的精简环境，放开完整工具
  await runTodo(todo.id, null, deps)
  expect(enqueued.map((t) => t.id)).toEqual([origin.id])
  expect(ledger.listTasks({}).length).toBe(1)
  expect(enqueued[0].resumePrompt).toContain('接着这个对话，把你刚才留给我的待办做了：把分支合进 canary')
  expect(moves).toEqual([{ id: origin.id, o: { fullEnv: true, devModel: true } }])
  expect(ledger.getTask(origin.id)!.fullEnv).toBe(true)
  expect(ledger.getTodo(todo.id)!.work!.taskId).toBe(origin.id)
  await expect(runTodo(todo.id, null, deps)).rejects.toThrow('它已经在做这件事了')

  // 做完再让它接着做、换到 worktree：还是同一个任务，会话搬过去
  ledger.updateTask(origin.id, { status: 'done', result: '合好了', finishedAt: new Date().toISOString() })
  await runTodo(todo.id, '再触发一次 CI', deps, { repo: 'fe', branch: 'feat/a' })
  expect(enqueued.map((t) => t.id)).toEqual([origin.id, origin.id])
  expect(enqueued[1].resumePrompt).toContain('接着做待办「把分支合进 canary」，我的补充：再触发一次 CI')
  expect(enqueued[1].resumePrompt).toContain(`换到 ${ws.path}`)
  expect(moves[1]).toEqual({ id: origin.id, o: { workspace: ws, devModel: true } })
  expect(ledger.getTask(origin.id)).toMatchObject({ cwd: ws.path, workspace: ws })
  expect(ledger.listTasks({}).length).toBe(1)

  // 原对话还在跑：不另起，等它停下
  const busy = ledger.createTask({ source: 'slack', prompt: 'y', cwd: '/home' })
  ledger.updateTask(busy.id, { status: 'running', sessionId: 's-2' })
  const t2 = ledger.createTodo({ taskId: busy.id, title: '另一件', detail: null, link: null, due: null, replyTarget: null })
  await expect(runTodo(t2.id, null, deps)).rejects.toThrow('原对话这一轮还没停下')
})

// —— 同一会话只留一条待决定；我亲自回了就收掉 ——
test('DM top-level messages share one conversation key and get recent history as context', async () => {
  await writePlaybook('qa.yaml', 'id: qa\ntrigger:\n  source: slack\nprompt: "{{text}}|{{thread}}"\n')
  const { playbooks } = await loadPlaybooks(join(dir, 'pb'))
  const t = (await routeSlack(msg(), { playbooks, ledger, defaultCwd: '/', threadContext: async () => '我: 之前回过' }))!
  expect(t.objectKey).toBe('slack:D1')
  expect(t.prompt).toBe('导出页的 amount 字段哪来的？|我: 之前回过')
})

test('a newer decision in the same conversation supersedes older ones and settles their tasks', async () => {
  const posted: { channel: string; text: string }[] = []
  const a = slackTask()
  await requestDecision(ctx(a, posted), { question: '旧问题', context: '', notify: false })
  ledger.updateTask(a.id, { status: 'waiting_decision' })
  const other = slackTask({ trigger: { ...a.trigger!, channel: 'D2' } } as never)
  await requestDecision(ctx(other, posted), { question: '别的会话', context: '', notify: false })
  const b = slackTask()
  await requestDecision(ctx(b, posted), { question: '新问题', context: '', notify: false })
  expect(ledger.listDecisions({ status: 'pending' }).map((d) => d.question).sort()).toEqual(['别的会话', '新问题'])
  const old = ledger.listDecisions().find((d) => d.question === '旧问题')!
  expect(old).toMatchObject({ status: 'answered', answer: { action: 'superseded' } })
  expect(ledger.getTask(a.id)).toMatchObject({ status: 'done' })
  expect(ledger.listDecisions({ status: 'pending' })[0].from).toBe('alice')
})

test('my own reply after the message closes its decision; replies agentd sent for me do not', async () => {
  const sent = String(Math.floor(Date.now() / 1000) - 30)
  const t = slackTask({ trigger: { ...slackTask().trigger!, ts: sent } } as never)
  ledger.updateTask(t.id, { status: 'waiting_decision' })
  const d = ledger.createDecision({ taskId: t.id, question: 'q', context: '', suggestion: null, replyTarget: { channel: 'D1', threadTs: null, permalink: null } })
  const after = String(Math.floor(Date.parse(d.createdAt) / 1000) + 5)
  const before = String(Number(sent) - 60)
  ledger.markOwnPost('D1', after + '.1')
  expect(resolveByOwnReplies(ledger, [
    { channel: 'D1', ts: before, threadTs: null, text: '早先的话' },
    { channel: 'D1', ts: after + '.1', threadTs: null, text: 'agentd 代发' },
    { channel: 'D2', ts: after, threadTs: null, text: '别的会话' },
  ])).toEqual([])
  const [closed] = resolveByOwnReplies(ledger, [{ channel: 'D1', ts: after + '.2', threadTs: null, text: '我回了' }])
  expect(closed).toMatchObject({ id: d.id, status: 'answered', answer: { action: 'replied', text: '我回了' } })
  expect(ledger.getTask(t.id)).toMatchObject({ status: 'done' })
})

test('a reply sent while the agent was still thinking (after the message, before the decision) also counts', async () => {
  const t = slackTask({ trigger: { ...slackTask().trigger!, ts: '100.1' } } as never)
  const d = ledger.createDecision({ taskId: t.id, question: 'q', context: '', suggestion: null, replyTarget: { channel: 'D1', threadTs: null, permalink: null } })
  expect(resolveByOwnReplies(ledger, [{ channel: 'D1', ts: '99.0', threadTs: null, text: '更早' }])).toEqual([])
  expect(resolveByOwnReplies(ledger, [{ channel: 'D1', ts: '100.5', threadTs: null, text: '先回了' }])[0]).toMatchObject({ id: d.id, answer: { action: 'replied' } })
})

test('add_todo from a task launched by a todo, or on the same Meegle story, rewrites instead of adding', async () => {
  const posted: { channel: string; text: string }[] = []
  await addTodo(ctx(slackTask(), posted), { title: '店铺子账号页接入模板', detail: '需求：https://project.larksuite.com/acme/story/detail/24100006' })
  const [first] = ledger.listTodos({ status: 'open' })
  // 你点了「让它去做」：执行任务没有会话键，以前查不到就会再记一条
  const work = ledger.createTask({ source: 'adhoc', prompt: '我的待办', cwd: '/' })
  ledger.setTodoWork(first.id, work.id)
  const r = await addTodo(ctx(work, posted), { title: '店铺子账号页：催审批、发布菜单' })
  expect(r).toContain('这次没有记')
  expect(r).toContain(first.id)
  // 另起的任务，只要在同一个需求的 worktree 里，也算同一件事
  const other = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/code/shop-admin-wt/m-24100006-position' })
  expect(await addTodo(ctx(other, posted), { title: '店铺子账号页：补登新加坡账号' })).toContain('这次没有记')
  await addTodo(ctx(work, posted), { title: '店铺子账号页：催审批、发布菜单', replaceId: first.id })
  const open = ledger.listTodos({ status: 'open' })
  expect(open).toHaveLength(1)
  expect(open[0]).toMatchObject({ id: first.id, title: '店铺子账号页：催审批、发布菜单', work: null })
})

test('add_todo from another adhoc chat in the same feature worktree rewrites instead of adding', async () => {
  const posted: { channel: string; text: string }[] = []
  const ws = (path: string) => ({ path, repo: 'demo-app', repoPath: '/code/demo-app', branch: path === '/code/demo-app' ? 'main' : 'feat/x', exists: true })
  const a = ledger.createTask({ source: 'adhoc', prompt: '改留言记录', cwd: '/code/demo-app-wt/feat-x', workspace: ws('/code/demo-app-wt/feat-x') })
  await addTodo(ctx(a, posted), { title: 'review 留言收件箱改动' })
  // 过几天你在同一个 worktree 另开对话接着改：不再堆一条
  const b = ledger.createTask({ source: 'adhoc', prompt: '再优化下', cwd: '/code/demo-app-wt/feat-x', workspace: ws('/code/demo-app-wt/feat-x') })
  expect(await addTodo(ctx(b, posted), { title: '验收留言记录列表视图' })).toContain('这次没有记')
  // 主仓里的对话不凭目录归并
  const m1 = ledger.createTask({ source: 'adhoc', prompt: 'a', cwd: '/code/demo-app', workspace: ws('/code/demo-app') })
  const m2 = ledger.createTask({ source: 'adhoc', prompt: 'b', cwd: '/code/demo-app', workspace: ws('/code/demo-app') })
  await addTodo(ctx(m1, posted), { title: '事情一' })
  expect(await addTodo(ctx(m2, posted), { title: '事情二' })).toContain('已记入')
  expect(ledger.listTodos({ status: 'open' })).toHaveLength(3)
})

test('instructPrompt on a dev card: no defaulting unanswered questions, asking someone is sent by the agent, then wait_for_reply', () => {
  const base = {
    id: 'd', taskId: 't', source: 'slack' as const, from: '小九', question: '加权限点？', context: '', suggestion: null,
    status: 'pending' as const, answer: null, createdAt: '', answeredAt: null, openQuestions: [],
    workspace: { path: '/w/x', repo: 'r', repoPath: '/w/r', branch: 'b', exists: true },
  }
  const slack = instructPrompt({ ...base, replyTarget: { channel: 'D1', threadTs: null, permalink: null } }, '问下小九')
  expect(slack).toContain('不要替我按推荐项定')
  expect(slack).toContain('wait_for_reply')
  expect(slack).toContain('reply_slack')
  expect(slack).toContain('slack_send_message')
  const local = instructPrompt({ ...base, replyTarget: null }, '问下小九')
  expect(local).not.toContain('reply_slack')
  expect(local).toContain('slack_send_message')
  expect(local).toContain('wait_for_reply')
  expect(local).not.toContain('发不了消息')
})

test('a later task waiting on the same Meegle story closes the earlier plain wait; ones the Slack reply would resume stay', async () => {
  const cwd = '/code/shop-admin-wt/m-24100006-position'
  const first = ledger.createTask({ source: 'adhoc', prompt: 'a', cwd })
  const dm = ledger.createTask({ source: 'adhoc', prompt: 'b', cwd })
  await waitForReply(ctx(first, []), { who: '小夏', about: '补模板日文' })
  await waitForReply(ctx(dm, []), { who: '小夏', about: '造测试数据' })
  ledger.updateTask(first.id, { status: 'waiting_reply' })
  ledger.updateTask(dm.id, { status: 'waiting_reply' })
  ledger.addReplyWait('slack:D9', dm.id, '1.1')
  const later = ledger.createTask({ source: 'adhoc', prompt: 'c', cwd })
  await waitForReply(ctx(later, []), { who: '小夏', about: '确认完成时间' })
  expect(ledger.getTask(first.id)).toMatchObject({ status: 'done', waitingFor: null })
  expect(ledger.getTask(dm.id)!.status).toBe('waiting_reply')
})

test('群里回复把开场换成真 @，私信不动', async () => {
  const { addressed } = await import('../src/agent/tools.js')
  const ch = { channel: 'C9', isDm: false, userId: 'U2' }
  expect(addressed('Hi，小叶\n1. 要保存', ch)).toBe('<@U2>\n1. 要保存')
  expect(addressed('Hi，小叶，要保存', ch)).toBe('<@U2> 要保存')
  expect(addressed('要保存', ch)).toBe('<@U2> 要保存')
  expect(addressed('Hi <@U2>\nx', ch)).toBe('<@U2>\nx')
  expect(addressed('Hi，小叶\nx', { channel: 'D1', isDm: true, userId: 'U2' })).toBe('Hi，小叶\nx')
  expect(addressed('Hi，小叶\nx', ch, 'U2')).toBe('Hi，小叶\nx')
  expect(addressed('Hi，小叶\nx', null)).toBe('Hi，小叶\nx')
  const posted: any[] = []
  const t = slackTask({ trigger: { ...slackTask().trigger!, channel: 'C9', isDm: false, replyThreadTs: '5.0' } })
  await replySlack(ctx(t, posted), { text: 'Hi，alice\n改好了' })
  expect(posted.at(-1).text).toBe('<@U2>\n改好了')
})

test('群里开场写的是线程里另一个人：@ 那个人，不错 @ 成提问的人；对不上谁就拒发', async () => {
  const posted: any[] = []
  const t = slackTask({ trigger: { ...slackTask().trigger!, channel: 'C9', isDm: false, replyThreadTs: '5.0', userName: '小木 (Lin Xiao)' } })
  const names: Record<string, string> = { U3: '小成 (Chen Xiao)', U4: '小星' }
  const c = ctx(t, posted)
  c.slack = {
    ...c.slack!,
    replies: async () => [{ userId: 'U2', text: 'q', ts: '5.0' }, { userId: 'U3', text: 'a', ts: '5.1' }, { userId: 'U4', text: 'b', ts: '5.2' }, { userId: 'U1', text: 'me', ts: '5.3' }],
    userName: async (id) => names[id] ?? null,
  }
  await replySlack(c, { text: 'Hi，小成，新版这页不是模板文案' })
  expect(posted.at(-1).text).toBe('<@U3> 新版这页不是模板文案')
  await replySlack(c, { text: 'Hi，小木\n改好了' })
  expect(posted.at(-1).text.startsWith('<@U2>\n改好了')).toBe(true)
  await replySlack(c, { text: 'Hi <@U4> 看下' })
  expect(posted.at(-1).text.startsWith('<@U4> 看下')).toBe(true)
  const n = posted.length
  await expect(replySlack(c, { text: 'Hi，小泽，接口呢' })).rejects.toThrow('slack_search_users')
  expect(posted).toHaveLength(n)
})

test('send_slack_message posts as me without signature and waits on DMs', async () => {
  const posted: { channel: string; text: string; threadTs?: string | null }[] = []
  const c = ctx(slackTask(), posted)
  c.slack!.postMessage = async (m) => (posted.push(m), { channel: 'D77', ts: '88.1' })
  const r = await sendSlackMessage(c, { channel_id: 'U77', message: 'Hi，小李\n这个接口上了吗\n\nSent using <@U0CLAUDEAPP>' })
  expect(posted).toEqual([{ channel: 'U77', text: 'Hi，小李\n这个接口上了吗', threadTs: null }])
  expect(JSON.parse(r).message_context).toEqual({ channel_id: 'D77', message_ts: '88.1' })
  expect(c.ledger.isOwnPost('D77', '88.1')).toBe(true)
  expect(c.ledger.getTask(c.task.id)?.waitingFor).toBe('Slack 私信的回复')
})
