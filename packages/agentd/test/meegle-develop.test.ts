import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import type { MeegleItem, Task, Worktree } from '@personal-agent/protocol'
import { addTodo, completeTodo, proposeDev, ReplyLimiter, requestDecision, type AgentToolContext } from '../src/agent/tools.js'
import { answerDecision } from '../src/decisions.js'
import { Ledger } from '../src/ledger/ledger.js'
import { devRepoOf, kickstartBranchRe, kickstartPrompt, meegleKey, startMeegleDev, withWork } from '../src/meegle/develop.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'
import { endTurn } from '../src/runner/turn-end.js'
import { relatedOpenTodos } from '../src/todo-thread.js'
import { listWorktrees } from '../src/worktrees.js'

let ledger: Ledger
let root: string
let repo: string
let wt: string

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' }).toString()

beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), 'pa-md-')))
  const p = resolvePaths(join(root, 'data'))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
  repo = join(root, 'fe-app')
  execFileSync('git', ['init', '-q', '-b', 'master', repo])
  git(repo, '-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'init')
  wt = join(root, 'fe-app-wt', 'm-24000111-store-booking')
  git(repo, 'worktree', 'add', '-q', '-b', 'feat/m-24000111-store-booking', wt)
  const bare = join(root, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', bare])
  git(repo, 'remote', 'add', 'origin', bare)
  git(repo, 'push', '-q', 'origin', 'master')
  git(repo, 'remote', 'set-head', 'origin', 'master')
})

const item = (id: string, kind: MeegleItem['kind'] = 'untested'): MeegleItem => ({
  id,
  kind,
  title: 'PRD：会员画像管理后台',
  url: `https://project.larksuite.com/p/story/detail/${id}`,
  tag: 'In Development',
  due: '2026-12-07',
  detail: '前端排期 12-07 ~ 12-07 · 节点进行中',
})

const deps = (items: MeegleItem[], enqueued: Task[] = []) => ({
  ledger,
  queue: { enqueue: (t: Task) => enqueued.push(t) },
  items: () => items,
  worktrees: () => listWorktrees([repo]),
})

const ctx = (task: Task): AgentToolContext => ({ task, ledger, limiter: new ReplyLimiter(20), me: null, repos: [repo], slack: null })

test('需求分支规范：feat/m-{id}-{1～2 个英文小写词}', () => {
  const re = kickstartBranchRe('24000222')
  for (const ok of ['feat/m-24000222-profile', 'feat/m-24000222-member-profile', 'feat/m-24000222-kyc2']) expect(re.test(ok)).toBe(true)
  for (const bad of ['feat/m-222', 'feat/m-24000222-Profile', 'feat/m-24000222-a-b-c', 'feat/m-24000333-profile', 'm-24000222-profile', 'feat/m-24000222-会员画像', 'fix/m-24000222-x'])
    expect(re.test(bad)).toBe(false)
})

test('需求开发默认落在需求 worktree 最多的仓库', () => {
  const w = (repoPath: string, meegleId: string | null, main = false): Worktree => ({
    repo: repoPath.slice(1),
    repoPath,
    path: `${repoPath}-wt/${meegleId}`,
    branch: null,
    main,
    meegleId,
    lastCommitAt: null,
    lastSubject: null,
    dirty: 0,
  })
  expect(devRepoOf([w('/a', '1'), w('/b', '2'), w('/b', '3'), w('/a', null)])).toEqual({ repo: 'b', repoPath: '/b' })
  expect(devRepoOf([w('/a', null)])).toBeNull()
})

test('开始开发：在主仓出计划，按规范起分支名，同一条需求不重复派', async () => {
  const enqueued: Task[] = []
  const t = await startMeegleDev('24000222', '先只做列表页', deps([item('24000222')], enqueued))
  expect(enqueued).toHaveLength(1)
  expect(t).toMatchObject({ source: 'adhoc', objectKey: meegleKey('24000222'), cwd: repo, workspace: null })
  expect(t.prompt.startsWith('/bo-meegle-dev-kickstart https://project.larksuite.com/p/story/detail/24000222')).toBe(true)
  expect(t.prompt).toContain('newWorktree，repo 传 fe-app')
  expect(t.prompt).toContain('feat/m-24000222-{slug}')
  expect(t.prompt).toContain('feat/m-24000111-store-booking')
  expect(t.prompt).toContain('不要 git worktree add')
  expect(t.prompt).toContain('我的补充：先只做列表页')

  await expect(startMeegleDev('24000222', null, deps([item('24000222')]))).rejects.toThrow('已经在做')
  ledger.updateTask(t.id, { status: 'waiting_decision' })
  await expect(startMeegleDev('24000222', null, deps([item('24000222')]))).rejects.toThrow('等你确认')
  await expect(startMeegleDev('24000999', null, deps([item('24000222')]))).rejects.toThrow('不在 Meegle 列表')
  await expect(startMeegleDev('24000333', null, deps([item('24000333', 'bug')]))).rejects.toThrow('缺陷')
})

test('已有这条需求的 worktree 时让它复用', async () => {
  const t = await startMeegleDev('24000111', null, deps([item('24000111')]))
  expect(t.prompt).toContain(`已经有 worktree：${wt}`)
  expect(t.prompt).not.toContain('newWorktree，repo')
})

test('propose_dev 对需求任务把关分支名和 worktree 归属', async () => {
  const t = await startMeegleDev('24000222', null, deps([item('24000222')]))
  const plan = { question: 'q', context: 'c', plan: 'p', notify: false }
  await expect(proposeDev(ctx(t), { ...plan, newWorktree: { repo: 'fe-app', branch: 'feat/m-24000222-member-profile-admin' } })).rejects.toThrow('不合规范')
  await expect(proposeDev(ctx(t), { ...plan, newWorktree: { repo: 'fe-app', branch: 'feat/member-profile' } })).rejects.toThrow('不合规范')
  await expect(proposeDev(ctx(t), { ...plan, worktree: wt })).rejects.toThrow('不是需求 24000222 的 worktree')
  await proposeDev(ctx(t), { ...plan, newWorktree: { repo: 'fe-app', branch: 'feat/m-24000222-profile' } })
  const [d] = ledger.listDecisions({ status: 'pending' })
  // 目录照这个仓库的习惯去掉 feat/
  expect(d.workspace).toMatchObject({ path: join(root, 'fe-app-wt', 'm-24000222-profile'), branch: 'feat/m-24000222-profile', exists: false })
})

test('确认后建 worktree 开发，开发任务接着挂在需求上、带上阶段五六', async () => {
  const t = await startMeegleDev('24000222', null, deps([item('24000222')]))
  ledger.updateTask(t.id, { status: 'waiting_decision' })
  await proposeDev(ctx(t), { question: 'q', context: 'c', plan: '- [ ] 列表页', notify: false, newWorktree: { repo: 'fe-app', branch: 'feat/m-24000222-profile' } })
  const [d] = ledger.listDecisions({ status: 'pending' })
  const enqueued: Task[] = []
  await answerDecision(d.id, { action: 'develop', text: '- [ ] 列表页' }, { ledger, queue: { enqueue: (x: Task) => enqueued.push(x) }, slack: null, repos: [repo] })
  const path = join(root, 'fe-app-wt', 'm-24000222-profile')
  expect(existsSync(path)).toBe(true)
  expect(enqueued[0]).toMatchObject({ cwd: path, objectKey: meegleKey('24000222') })
  expect(enqueued[0].prompt).toContain('阶段五、六')
  expect(enqueued[0].prompt).toContain('.claude/tasks/m-24000222-todo.md')
  expect(ledger.getTask(t.id)!.status).toBe('done')
  // 需求那一行显示的是最新的开发任务
  expect(withWork([item('24000222'), item('24000333', 'bug')], ledger).map((i) => i.work)).toEqual([{ taskId: enqueued[0].id, status: 'queued' }, null])
})

test('忽略开发计划：任务收尾为 done，但需求那一行标 shelved，不当成做完了', async () => {
  const t = await startMeegleDev('24000111', null, deps([item('24000111')]))
  ledger.updateTask(t.id, { status: 'running' })
  await proposeDev(ctx(t), { question: 'q', context: 'c', plan: 'p', notify: false, worktree: wt })
  ledger.updateTask(t.id, { status: 'waiting_decision' })
  const [d] = ledger.listDecisions({ status: 'pending' })
  await answerDecision(d.id, { action: 'dismiss', text: null }, deps([item('24000111')]) as never)
  expect(withWork([item('24000111')], ledger)[0].work).toEqual({ taskId: t.id, status: 'done', shelved: true })
  // 真做完的不带 shelved
  ledger.updateTask(t.id, { summary: '开发完成' })
  expect(withWork([item('24000111')], ledger)[0].work).toEqual({ taskId: t.id, status: 'done' })
})

test('手动派活（没有 Slack 会话）同一任务再提开发提议：旧提议作废，只留一张', async () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: '改留言记录页', cwd: root })
  ledger.updateTask(t.id, { status: 'running' })
  const plan = { question: 'q', context: 'c', plan: 'p', notify: false, worktree: wt }
  await proposeDev(ctx(t), plan)
  const [first] = ledger.listDecisions({ status: 'pending' })
  await proposeDev(ctx(t), { ...plan, question: '你已确认全部按推荐来，可以开工吗？' })
  const pending = ledger.listDecisions({ status: 'pending' })
  expect(pending.map((d) => d.question)).toEqual(['你已确认全部按推荐来，可以开工吗？'])
  expect(ledger.getDecision(first.id)).toMatchObject({ status: 'answered', answer: { action: 'superseded' } })
  // 普通提问同一轮里可以并存
  await requestDecision(ctx(t), { question: 'a', context: 'c', notify: false })
  await requestDecision(ctx(t), { question: 'b', context: 'c', notify: false })
  expect(ledger.listDecisions({ status: 'pending' })).toHaveLength(3)
})

test('确认开发：同任务别的卡片作废、随提议记下的待办勾掉，原任务收尾；提议前就有的待办不动', async () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: '改留言记录页', cwd: root })
  ledger.updateTask(t.id, { status: 'running' })
  await addTodo(ctx(t), { title: '更早的事：回复产品' })
  await new Promise((r) => setTimeout(r, 5))
  await proposeDev(ctx(t), { question: 'q', context: 'c', plan: 'p', notify: false, worktree: wt })
  await requestDecision(ctx(t), { question: '顺便问一句', context: 'c', notify: false })
  // 催你去点卡片的待办直接被拒（E）；和提议一起记下的普通待办在确认开发时勾掉（C）
  await expect(addTodo(ctx(t), { title: '在确认卡片上点通过', separate: true })).rejects.toThrow('已经在待决定卡片里')
  const dev0 = ledger.listDecisions({ status: 'pending' }).find((d) => d.workspace)!
  await expect(addTodo(ctx(t), { title: '开工', detail: `找到提议 ${dev0.id.slice(0, 8)} 处理`, separate: true })).rejects.toThrow('已经在待决定卡片里')
  await addTodo(ctx(t), { title: '开工前跟产品对一下字段', separate: true })
  ledger.updateTask(t.id, { status: 'waiting_decision' })
  const dev = ledger.listDecisions({ status: 'pending' }).find((d) => d.workspace)!
  const enqueued: Task[] = []
  await answerDecision(dev.id, { action: 'develop', text: 'p' }, { ledger, queue: { enqueue: (x: Task) => enqueued.push(x) }, slack: null, repos: [repo] })
  expect(enqueued).toHaveLength(1)
  expect(ledger.listDecisions({ status: 'pending' })).toEqual([])
  expect(ledger.listTodos({ status: 'open' }).map((x) => x.title)).toEqual(['更早的事：回复产品'])
  expect(ledger.getTask(t.id)).toMatchObject({ status: 'done', summary: `已确认在 ${wt} 开发，开工任务 ${enqueued[0].id}` })
})

test('在一张卡片上让它按指示继续：同任务别的卡片作废，任务重新排队', async () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: root })
  ledger.updateTask(t.id, { status: 'running' })
  await requestDecision(ctx(t), { question: 'a', context: 'c', notify: false })
  await requestDecision(ctx(t), { question: 'b', context: 'c', notify: false })
  ledger.updateTask(t.id, { status: 'waiting_decision' })
  const [a, b] = ledger.listDecisions({ status: 'pending' }).sort((x, y) => x.question.localeCompare(y.question))
  const enqueued: Task[] = []
  await answerDecision(a.id, { action: 'instruct', text: '都按你说的' }, { ledger, queue: { enqueue: (x: Task) => enqueued.push(x) }, slack: null })
  expect(ledger.getDecision(b.id)).toMatchObject({ status: 'answered', answer: { action: 'superseded' } })
  expect(ledger.getTask(t.id)!.status).toBe('queued')
  expect(enqueued.map((x) => x.id)).toEqual([t.id])
})

test('缺陷挂上「让它修」派出的最近一个任务：按提示词里的缺陷链接认，123 不会认成 1234', () => {
  const fix = ledger.createTask({ source: 'adhoc', prompt: '/bo-meegle-bug-fix 下面 1 条缺陷一起处理：\n- https://project.larksuite.com/acme/issue/detail/24100007 P2 标题', cwd: root })
  ledger.updateTask(fix.id, { status: 'running' })
  ledger.createTask({ source: 'adhoc', prompt: '- https://project.larksuite.com/acme/issue/detail/241000079 别的缺陷', cwd: root })
  const bug = (id: string) => ({ ...item(id, 'bug'), url: `https://project.larksuite.com/acme/issue/detail/${id}` })
  const [a, b] = withWork([bug('24100007'), bug('2527412')], ledger)
  expect(a.work).toEqual({ taskId: fix.id, status: 'running' })
  expect(b.work).toBeNull()
})

test('开发卡住时：阻塞项排最前、固定补「先什么都不做」，不能确认开发；按指示继续后任务重新出计划', async () => {
  const { HOLD_OPTION: hold } = await import('@personal-agent/protocol')
  const { HOLD_OPTION } = await import('../src/agent/tools.js')
  expect(HOLD_OPTION).toBe(hold)
  const t = await startMeegleDev('24000222', null, deps([item('24000222')]))
  ledger.updateTask(t.id, { status: 'waiting_decision' })
  const r = await proposeDev(ctx(t), {
    question: 'q',
    context: 'c',
    plan: '- [ ] 列表页（待接口）',
    notify: false,
    newWorktree: { repo: 'fe-app', branch: 'feat/m-24000222-profile' },
    openQuestions: [{ question: '放哪个子应用？', options: ['admin-next（推荐）'] }],
    blockers: [{ question: '技术文档 403，接口从哪拿？', options: ['我去要接口文档（推荐）', HOLD_OPTION] }],
  })
  expect(r).toContain('阻塞')
  const [d] = ledger.listDecisions({ status: 'pending' })
  expect(d.openQuestions).toEqual([
    { question: '技术文档 403，接口从哪拿？', options: ['我去要接口文档（推荐）', HOLD_OPTION], blocking: true },
    { question: '放哪个子应用？', options: ['admin-next（推荐）'] },
  ])
  const enqueued: Task[] = []
  const dd = { ledger, queue: { enqueue: (x: Task) => enqueued.push(x) }, slack: null, repos: [repo] }
  await expect(answerDecision(d.id, { action: 'develop', text: 'p', openAnswers: ['我去要接口文档（推荐）', 'admin-next（推荐）'] }, dd)).rejects.toThrow('先解决阻塞')
  expect(existsSync(join(root, 'fe-app-wt', 'm-24000222-profile'))).toBe(false)
  await answerDecision(d.id, { action: 'instruct', text: '接口文档我贴给你：…' }, dd)
  expect(enqueued.map((x) => x.id)).toEqual([t.id])
  expect(enqueued[0].cwd).toBe(repo)
})

test('kickstart 提示词交代阻塞项要走 blockers、依赖接口的问题拿到接口再问', () => {
  const p = kickstartPrompt(item('24000222'), { repo: { repo: 'fe-app', repoPath: repo }, existing: null, samples: [], instruction: null })
  expect(p).toContain('blockers')
  expect(p).toContain('重新 propose_dev')
})

test('complete_todo：替用户做完的待办由 agent 直接勾掉，不用用户去勾', async () => {
  const t = ledger.createTask({ source: 'adhoc', prompt: '回复萨博', cwd: root, objectKey: 'slack:D1:1' })
  ledger.updateTask(t.id, { status: 'running' })
  const other = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: root, objectKey: 'slack:D2:1' })
  await addTodo(ctx(other), { title: '别的会话的事' })
  await expect(completeTodo(ctx(t), {})).rejects.toThrow('没有未完成的待办')
  await addTodo(ctx(t), { title: '回复萨博' })
  const foreign = ledger.listTodos({ status: 'open' }).find((x) => x.title === '别的会话的事')!
  await expect(completeTodo(ctx(t), { id: foreign.id })).rejects.toThrow('不是本会话里未完成的待办')
  // 只有一条时不填 id 也能勾
  await completeTodo(ctx(t), {})
  expect(ledger.listTodos({ status: 'open' }).map((x) => x.title)).toEqual(['别的会话的事'])
  // 不止一条时要带 id
  await addTodo(ctx(t), { title: 'a' })
  await addTodo(ctx(t), { title: 'b', separate: true })
  await expect(completeTodo(ctx(t), {})).rejects.toThrow('带上 id')
  const b = ledger.listTodos({ status: 'open' }).find((x) => x.title === 'b')!
  await completeTodo(ctx(t), { id: b.id })
  expect(ledger.listTodos({ status: 'open' }).map((x) => x.title).sort()).toEqual(['a', '别的会话的事'])
})

test('周报给不同需求记的待办各算各的：不要求改写别的需求那条，需求那头也不会连到周报的其他待办', async () => {
  const weekly = ledger.createTask({ source: 'adhoc', prompt: '/weekly-report', cwd: root, objectKey: 'weekly-report:2026-12-21' })
  const dev = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: root, objectKey: 'meegle:24000222' })
  for (const t of [weekly, dev]) ledger.updateTask(t.id, { status: 'running' })
  const titles = (t: Task) => relatedOpenTodos(ledger, t).map((x) => x.title).sort()

  expect(await addTodo(ctx(weekly), { title: '推进 m-24000222 的节点' })).toContain('已记入')
  expect(await addTodo(ctx(weekly), { title: '推进 m-24000333 的节点' })).toContain('已记入')
  expect(await addTodo(ctx(weekly), { title: '核对口径' })).toContain('已记入')
  // 同一个需求的仍然只留一条，提示里只列它
  const again = await addTodo(ctx(weekly), { title: 'm-24000222 还要补排期' })
  expect(again).toContain('推进 m-24000222 的节点')
  expect(again).not.toContain('24000333')

  // 需求的对话只看到自己那条，能改写、能勾掉；周报自己记的都还管得到
  expect(titles(dev)).toEqual(['推进 m-24000222 的节点'])
  expect(titles(weekly)).toEqual(['推进 m-24000222 的节点', '推进 m-24000333 的节点', '核对口径'].sort())
  await completeTodo(ctx(dev), {})
  expect(titles(weekly)).toEqual(['推进 m-24000333 的节点', '核对口径'].sort())
})

test('手动记的待办被需求对话改写、丢了需求链接后，仍认得是同一件事，收尾不再补一条「跟进」', async () => {
  const manual = ledger.createTodo({
    taskId: null,
    title: '接口已上 canary，开发联调',
    detail: '需求 https://project.larksuite.com/p/story/detail/24000222',
    link: null,
    due: null,
    replyTarget: null,
  })
  const t = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: root, objectKey: 'meegle:24000222' })
  ledger.updateTask(t.id, { status: 'running' })
  await addTodo(ctx(t), { title: '24000222：告诉后端接口有问题', detail: '盯上线顺序', replaceId: manual.id })
  expect(relatedOpenTodos(ledger, t).map((x) => x.id)).toEqual([manual.id])

  endTurn(ledger, t.id, '已提测\n\n## 还需要你做\n1. 告诉后端接口有问题')
  expect(ledger.listTodos({ status: 'open' }).map((x) => x.id)).toEqual([manual.id])
  expect(ledger.getTask(t.id)?.status).toBe('waiting_you')
})

test('同一个需求从私信开头、线程回复、需求 worktree 三个对话进来，待办始终认得是一件事，也不互相覆盖', async () => {
  const story = 'https://project.larksuite.com/p/story/detail/24000222'
  const thread = '1798000000.000100'
  const slackTask = (objectKey: string, ts: string) =>
    ledger.createTask({
      source: 'slack', prompt: 'x', cwd: root, objectKey,
      trigger: { kind: 'slack', channel: 'D1', channelName: 'alice', isDm: true, ts, replyThreadTs: thread, permalink: `https://x.slack.com/archives/D1/p${ts.replace('.', '')}`, userId: 'U1', userName: 'alice', playbookId: 'qa', model: null },
    } as Parameters<Ledger['createTask']>[0])
  const open = () => ledger.listTodos({ status: 'open' })

  // 开头那条归整段私信的对话，线程里的回复另起了一个：正文点了同一个需求，不准再记一条
  const head = slackTask('slack:D1', thread)
  await addTodo(ctx(head), { title: '发生产', detail: story })
  const [first] = open()
  expect(first.storyId).toBe('24000222')
  const reply = slackTask(`slack:D1:${thread}`, '1798000500.000100')
  expect(await addTodo(ctx(reply), { title: '确认服务端已发', detail: `需求 ${story}` })).toContain('这次没有记')
  // 没带链接，靠同一个线程也认得
  expect(await addTodo(ctx(reply), { title: '确认服务端已发' })).toContain('这次没有记')
  expect(open()).toHaveLength(1)

  // 需求对话改写时丢了链接、只提到一个缺陷：归属不变
  await addTodo(ctx(reply), { title: '确认服务端已发', detail: '找后端', separate: true })
  const second = open().find((x) => x.id !== first.id)!
  const dev = ledger.createTask({ source: 'adhoc', prompt: '提 mr', cwd: root, objectKey: 'meegle:24000222' })
  ledger.updateTask(dev.id, { status: 'running', startedAt: new Date(Date.now() - 1000).toISOString() })
  await addTodo(ctx(dev), { title: '找人合并 !12', detail: '不含缺陷 https://project.larksuite.com/p/issue/detail/24000999', replaceId: first.id })
  expect(ledger.getTodo(first.id)?.storyId).toBe('24000222')

  // 这一轮已经改写过一条：收尾兜底不能再拿整节回复盖掉另一条
  endTurn(ledger, dev.id, '已提 MR\n\n**还需要你做**\n1. 找人合并')
  expect(ledger.getTodo(second.id)).toMatchObject({ title: '确认服务端已发', detail: '找后端' })
  expect(open()).toHaveLength(2)
})

test('整段私信里靠正文链接找到的待办，改写时不带链接也认；换了话题点名别的需求，归属跟着换', async () => {
  const url = (id: string) => `https://project.larksuite.com/p/story/detail/${id}`
  const manual = ledger.createTodo({ taskId: null, title: '联调', detail: url('24000222'), link: null, due: null, replyTarget: null })
  const dm = ledger.createTask({ source: 'slack', prompt: 'x', cwd: root, objectKey: 'slack:D1' })
  expect(await addTodo(ctx(dm), { title: '联调完提测', detail: url('24000222') })).toContain(manual.id)
  await addTodo(ctx(dm), { title: '联调完提测', replaceId: manual.id })
  expect(ledger.getTodo(manual.id)).toMatchObject({ title: '联调完提测', storyId: '24000222' })
  await addTodo(ctx(dm), { title: '改排期', detail: url('24000333'), replaceId: manual.id })
  expect(ledger.getTodo(manual.id)?.storyId).toBe('24000333')
})
