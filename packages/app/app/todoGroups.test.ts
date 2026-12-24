import { expect, test } from 'nsh/test'
import type { Task, Todo } from '../../protocol/src/index'
import { groupTasks, groupTodos } from './todoGroups'

const todo = (o: Partial<Todo>): Todo => ({
  id: 'x', taskId: null, source: null, from: null, title: 't', detail: null, link: null, due: null,
  replyTarget: null, work: null, status: 'open', createdAt: '2026-12-16T00:00:00Z', doneAt: null, ...o,
})
const work = (taskId: string) => ({ taskId, status: 'done' as const, summary: null, result: null, error: null, finishedAt: null })

test('派活链和同一个 Meegle 需求的待办折成一组，最新一条是下一步，无关的单独一组', () => {
  const list = [
    todo({ id: 'a', taskId: 'slack', title: '店铺子账号管理页接入模板', detail: '需求：https://project.larksuite.com/acme/story/detail/24100006', work: work('w1'), createdAt: '2026-12-16T02:00:00Z' }),
    todo({ id: 'b', taskId: 'w1', title: '店铺子账号页：催审批', work: work('w2'), createdAt: '2026-12-16T03:00:00Z' }),
    todo({ id: 'c', taskId: 'w2', title: '跟进：权限补上后可以走查了', createdAt: '2026-12-16T07:00:00Z' }),
    todo({ id: 'd', taskId: 'w3', title: '补登新加坡账号', createdAt: '2026-12-16T05:00:00Z' }),
    todo({ id: 'e', taskId: 'other', title: '找产品确认联系方式', createdAt: '2026-12-16T06:00:00Z' }),
  ]
  const tasks: Record<string, Partial<Task>> = { w3: { cwd: '/code/shop-admin-wt/m-24100006-position', objectKey: null, workspace: null } }
  const groups = groupTodos(list, (id) => tasks[id] as Task | undefined)
  expect(groups.map((g) => g.todos.map((t) => t.id))).toEqual([['a', 'b', 'd', 'c'], ['e']])
  expect(groups[0].latest.id).toBe('c')
  expect(groups[0].title).toBe('店铺子账号管理页接入模板')
  expect(groupTodos(list, (id) => tasks[id] as Task | undefined, (id) => (id === '24100006' ? '店铺子账号管理' : null))[0].title).toBe('店铺子账号管理')
})

test('在等别人回话的任务：同一个需求 worktree 里的合成一组，别的单独', () => {
  const t = (id: string, cwd: string, objectKey: string | null = null) => ({ id, cwd, objectKey, workspace: null }) as unknown as Task
  const list = [t('a', '/w/m-24100006-position'), t('b', '/w/x', 'slack:D1'), t('c', '/w/m-24100006-position')]
  expect(groupTasks(list).map((g) => g.map((x) => x.id))).toEqual([['a', 'c'], ['b']])
})
