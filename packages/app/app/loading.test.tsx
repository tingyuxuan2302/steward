import { expect, open, test } from 'nsh/test'
import type { App } from 'nsh/test'

const B = 'http://127.0.0.1:47615/api'
const todo = (id: string, title: string) => ({
  id, taskId: null, source: null, from: null, title, detail: null, link: null, due: '2026-11-20', replyTarget: null, status: 'open', createdAt: '2026-11-26T10:00:00.000Z', doneAt: null,
})
const ran = { ...todo('td1', '录素材'), work: { taskId: 'r1', status: 'queued', summary: null, result: null, error: null } }
const network = (delay: number, status = 200) => ({
  [`GET ${B}/state`]: { body: { paused: false, running: 0, queued: 0, decisions: 0, slack: null, calendar: null, meegle: null, version: '0.1.0' } },
  [`GET ${B}/activity*`]: { body: [] },
  [`GET ${B}/decisions*`]: { body: [] },
  [`GET ${B}/tasks*`]: { body: [] },
  [`GET ${B}/worktrees`]: { body: [] },
  [`GET ${B}/todos*`]: { body: [todo('td1', '录素材'), todo('td2', '确认文案')] },
  [`POST ${B}/todos/td1`]: { status, body: status === 200 ? ran : { error: '服务端出错' }, delay },
})
const openTodo = async (delay: number, status?: number) => {
  const app = await open('../AppHarness.tsx', { network: network(delay, status), width: 1200, height: 800 })
  await app.press('id:todo-td1')
  await app.waitFor('id:todo-run-td1')
  return app
}
const posts = (app: App) => app.requests().filter((r) => r.method === 'POST').length

test('服务端没返回前，被点的按钮转圈、不能重复提交；同组其他按钮不转', async () => {
  const app = await openTodo(1500)
  await app.press('id:todo-run-td1')
  await app.waitFor('id:todo-run-td1-loading')
  expect(app.shows('id:todo-done-td1-loading')).toBe(false)
  expect(app.enabled('id:todo-done-td1')).toBe(false)
  // 转圈的这颗是真禁用，按不下去
  expect(app.enabled('id:todo-run-td1')).toBe(false)
  await expect(app.press('id:todo-run-td1')).rejects.toThrow('disabled')
  expect(posts(app)).toBe(1)
  await app.waitUntil(() => !app.shows('id:todo-run-td1-loading'), { timeout: 5000 })
  expect(posts(app)).toBe(1)
})

test('输入框回车发出去的，对应的按钮也转圈', async () => {
  const app = await openTodo(1500)
  await app.type('id:todo-instruction-td1', '只录 1 遍')
  await app.keyboard.press('Enter')
  await app.waitFor('id:todo-run-td1-loading')
  expect(posts(app)).toBe(1)
})

test('请求失败后停止转圈，可以再点', async () => {
  const app = await openTodo(400, 500)
  await app.press('id:todo-run-td1')
  await app.waitFor('id:todo-run-td1-loading')
  await app.waitFor('text:服务端出错')
  expect(app.shows('id:todo-run-td1-loading')).toBe(false)
  expect(app.enabled('id:todo-run-td1')).toBe(true)
})

test('很快就返回的请求不闪转圈', async () => {
  const app = await openTodo(20)
  await app.press('id:todo-run-td1')
  await app.waitUntil(() => !app.enabled('id:todo-run-td1'))
  expect(app.shows('id:todo-run-td1-loading')).toBe(false)
})
