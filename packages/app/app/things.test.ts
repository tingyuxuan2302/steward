import { expect, test } from 'nsh/test'
import type { Decision, Task, Todo } from '../../protocol/src/index'
import { groupThings, itemInProgress, needsYou, todoToDo, type ThingItem } from './things'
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

test('待办跟着执行状态走：它在做时不算要你动手，停下来或组里还有没动的才算', () => {
  const work = (status: string) => ({ taskId: 'w', status }) as unknown as Todo['work']
  const item = (...todos: Todo[]): ThingItem & { kind: 'todo' } => ({ kind: 'todo', g: groupTodos(todos, () => undefined)[0] })
  const a = (o: Partial<Todo>) => todo({ id: 'a', taskId: 'w', ...o })
  expect(itemInProgress(item(a({ work: work('running') })))).toBe(true)
  expect(itemInProgress(item(a({ work: work('queued') })))).toBe(true)
  expect(itemInProgress(item(a({ work: work('failed') })))).toBe(false)
  expect(itemInProgress(item(a({})))).toBe(false)
  const mixed = item(a({}), todo({ id: 'b', taskId: 'w', work: work('running'), createdAt: '2026-12-17T00:00:00Z' }))
  expect(itemInProgress(mixed)).toBe(false)
  // 它在做的不进「待你处理」；停下来才算
  const need = (i: ThingItem) => groupThings([i], () => undefined)[0].need
  expect(need(item(a({ work: work('running') })))).toBe('following')
  expect(needsYou('following')).toBe(false)
  expect(need(item(a({ work: work('failed') })))).toBe('do')
  expect(need(mixed)).toBe('do')
  expect(todoToDo(mixed.g)?.id).toBe('a')
})
