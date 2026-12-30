import { expect, test } from 'nsh/test'
import type { Decision, Task, Todo } from '../../protocol/src/index'
import { groupThings, itemInProgress, needsYou, othersRunning, runningPart, todoToDo, type ThingItem } from './things'
import { groupTodos } from './todoGroups'

const wt = '/w/shop-admin-wt/m-24100006-position'
const task = (id: string, o: Partial<Task> = {}) => ({ id, cwd: '/', objectKey: null, workspace: null, ...o }) as unknown as Task
const todo = (o: Partial<Todo>): Todo => ({
  id: 'x', taskId: null, source: null, from: null, title: 't', detail: null, link: null, due: null,
  replyTarget: null, work: null, status: 'open', createdAt: '2026-12-16T00:00:00Z', doneAt: null, ...o,
})
const decision = (id: string, taskId: string) => ({ id, taskId, question: 'q' }) as unknown as Decision

test('同一件事的回话、待办、在等合成一件，按最急的排：回话打头；无关的单独一件，在等别人的不算要你处理', () => {
  const tasks: Record<string, Task> = {
    dec: task('dec', { objectKey: 'slack:D1:5.5' }),
    wait: task('wait', { cwd: wt }),
    other: task('other', { cwd: '/w/x' }),
    dm: task('dm', { objectKey: 'slack:D1' }),
  }
  const [g] = groupTodos([todo({ id: 'a', taskId: 'wait', title: '店铺子账号页走查' })], (id) => tasks[id])
  const items: ThingItem[] = [
    { kind: 'todo', g },
    { kind: 'waiting', ts: [tasks.wait] },
    { kind: 'decision', d: decision('d1', 'wait') },
    { kind: 'waiting', ts: [tasks.other] },
    // 整段私信的会话键不拿来连：同一个人的别的话题不会被并进来
    { kind: 'decision', d: decision('d2', 'dm') },
  ]
  const things = groupThings(items, (id) => tasks[id])
  expect(things.map((t) => t.items.map((i) => i.kind))).toEqual([['decision', 'todo', 'waiting'], ['decision'], ['waiting']])
  expect(things.map((t) => needsYou(t.need))).toEqual([true, true, false])
  expect(things[0].meegleIds).toEqual(['24100006'])
})

test('待办跟着执行状态走：它在做时不算要你动手，停下来才算', () => {
  const work = (status: string) => ({ taskId: 'w', status }) as unknown as Todo['work']
  const item = (...todos: Todo[]): ThingItem & { kind: 'todo' } => ({ kind: 'todo', g: groupTodos(todos, () => undefined)[0] })
  const a = (o: Partial<Todo>) => todo({ id: 'a', taskId: 'w', ...o })
  expect(itemInProgress(item(a({ work: work('running') })))).toBe(true)
  expect(itemInProgress(item(a({ work: work('queued') })))).toBe(true)
  expect(itemInProgress(item(a({ work: work('failed') })))).toBe(false)
  expect(itemInProgress(item(a({})))).toBe(false)
  const mixed = item(a({}), todo({ id: 'b', taskId: 'w', work: work('running'), createdAt: '2026-12-17T00:00:00Z' }))
  expect(itemInProgress(mixed)).toBe(true)
  // 它在做的不进「待你处理」；停下来才算
  const need = (i: ThingItem) => groupThings([i], () => undefined)[0].need
  expect(need(item(a({ work: work('running') })))).toBe('following')
  expect(needsYou('following')).toBe(false)
  expect(need(item(a({ work: work('failed') })))).toBe('do')
  // 组里还有没交给它的，也等它停下再说
  expect(need(mixed)).toBe('following')
  expect(todoToDo(mixed.g)?.id).toBe('a')
})

const ws = (path: string, repoPath = '/w/shop') => ({ path, repoPath, repo: 'shop', branch: 'feat/mig-company', exists: true })
const FEAT = '/w/shop-wt/feat-mig-company'

test('同一个功能 worktree 里另开的对话算同一件事：它在跑时待办不催你动手，停下再回来（12-24 review MR 那条没跟着侧边栏变）', () => {
  const tasks: Record<string, Task> = {
    a: task('a', { workspace: ws(FEAT), status: 'waiting_you' }),
    b: task('b', { workspace: ws(FEAT), status: 'running' }),
  }
  const [g] = groupTodos([todo({ id: 'mr', taskId: 'a', title: 'review 并合入 MR' })], (id) => tasks[id])
  const during = groupThings([{ kind: 'todo', g }, { kind: 'running', t: tasks.b }], (id) => tasks[id])
  expect(during.map((t) => [t.need, t.items.map((i) => i.kind)])).toEqual([['following', ['running', 'todo']]])
  // B 做完：待办没被当成完成，回到要你动手，B 的结果并在同一件事里
  const after = groupThings([{ kind: 'todo', g }, { kind: 'review', t: tasks.b }], (id) => tasks[id])
  expect(after.map((t) => [t.need, t.items.map((i) => i.kind)])).toEqual([['do', ['todo', 'review']]])
})

test('主仓里开的对话不凭目录归成一件', () => {
  const tasks: Record<string, Task> = {
    a: task('a', { workspace: ws('/w/shop') }),
    b: task('b', { workspace: ws('/w/shop') }),
  }
  const [g] = groupTodos([todo({ taskId: 'a' })], (id) => tasks[id])
  const things = groupThings([{ kind: 'todo', g }, { kind: 'running', t: tasks.b }], (id) => tasks[id])
  expect(things.map((t) => t.need)).toEqual(['do', 'following'])
})

test('有对话停着等你回话时，别的对话在跑也优先提醒你；自动处理的 Slack 消息单独时不算「它在做」', () => {
  const tasks: Record<string, Task> = {
    a: task('a', { workspace: ws(FEAT) }),
    b: task('b', { workspace: ws(FEAT) }),
    s: task('s', { objectKey: 'slack:D1' }),
  }
  const things = groupThings(
    [{ kind: 'running', t: tasks.b }, { kind: 'decision', d: decision('d', 'a') }, { kind: 'working', t: tasks.s }],
    (id) => tasks[id],
  )
  expect(things.map((t) => [t.need, t.items[0].kind])).toEqual([['reply', 'decision'], ['working', 'working']])
  // 行上打头的是等你回话的那项，另一个在跑的要数出来；打头的自己在跑就不重复说
  expect(things.map(othersRunning)).toEqual([1, 0])
  // 在跑的那个另外列进「它在做」，等你回话的那行不动
  const part = runningPart(things[0])
  expect([part?.key, part?.need, part?.items.map((i) => i.kind)]).toEqual(['running:b', 'following', ['running']])
  expect(runningPart(things[1])).toBe(null)
})

test('周报顺手给某个需求记的待办归那个需求，周报的回话卡片自成一件（12-24 周报被并进「账户检查差异处理」）', () => {
  const tasks: Record<string, Task> = {
    weekly: task('weekly', { objectKey: 'weekly-report:2026-12-21' }),
    dev: task('dev', { objectKey: 'meegle:24100006' }),
  }
  const groups = groupTodos(
    [
      todo({ id: 'a', taskId: 'weekly', title: '推进 m-24100006 的开发节点' }),
      todo({ id: 'b', taskId: 'weekly', title: '推进 m-24100007 的开发节点' }),
      todo({ id: 'c', taskId: 'weekly', title: '核对周报口径' }),
    ],
    (id) => tasks[id],
  )
  expect(groups.map((g) => g.todos.map((t) => t.id))).toEqual([['a'], ['b'], ['c']])
  const things = groupThings(
    [
      { kind: 'decision', d: decision('d', 'weekly') },
      ...groups.map((g): ThingItem => ({ kind: 'todo', g })),
      { kind: 'running', t: tasks.dev },
    ],
    (id) => tasks[id],
  )
  expect(things.map((t) => [t.meegleIds, t.items.map((i) => i.kind)])).toEqual([
    [[], ['decision', 'todo']],
    [['24100007'], ['todo']],
    [['24100006'], ['running', 'todo']],
  ])
})

test('同一个需求的三个来源只占一行：说明里的需求链接被改写丢了、只剩缺陷链接，也不拆开', () => {
  const tasks: Record<string, Task> = {
    head: task('head', { objectKey: 'slack:D1' }),
    reply: task('reply', { objectKey: 'slack:D1:5.5' }),
    dev: task('dev', { workspace: { ...ws('/w/shop-wt/m-24100006-x'), branch: 'feat/m-24100006-x' } }),
  }
  const taskOf = (id: string) => tasks[id]
  const replyTarget = { channel: 'D1', threadTs: '5.5', permalink: null }
  const a = todo({ id: 'a', taskId: 'head', title: '交发布日志', storyId: '24100006', replyTarget })
  // 老数据：没存需求号，说明里只有缺陷链接，靠同一个 Slack 线程连上
  const b = todo({ id: 'b', taskId: 'reply', title: '确认服务端已发', detail: 'https://project.larksuite.com/acme/issue/detail/24100099', replyTarget })
  const rows = (list: Todo[]) =>
    groupThings([...groupTodos(list, taskOf).map((g): ThingItem => ({ kind: 'todo', g })), { kind: 'review', t: tasks.dev }], taskOf)
  expect(rows([a, b])).toHaveLength(1)
  // 不在一个线程里，光靠存下的需求号也连得上
  expect(rows([{ ...a, replyTarget: null }, { ...b, storyId: '24100006', replyTarget: null }])).toHaveLength(1)
  // 同一段私信里别的线程、别的需求不受牵连
  expect(rows([a, todo({ id: 'c', replyTarget: { ...replyTarget, threadTs: '6.6' } })])).toHaveLength(2)
})
