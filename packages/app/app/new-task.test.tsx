import { expect, open, test } from 'nsh/test'

const B = 'http://127.0.0.1:47615/api'
const task = (id: string, prompt: string, status: string) => ({
  id, source: 'adhoc', objectKey: null, prompt, status, summary: null, error: null, sessionId: `s-${id}`, cwd: '/', workspace: null,
  costUsd: 0, createdAt: '2026-12-21T10:00:00.000Z', startedAt: null, finishedAt: null,
})
const running = task('r1', '正在跑的活', 'running')
const created = task('n1', '总结今天的 MR', 'queued')
const network = (post: { status: number; body: unknown }) => ({
  [`GET ${B}/state`]: { body: { paused: false, running: 1, queued: 0, decisions: 0, slack: null, calendar: null, meegle: null, version: '0.1.0' } },
  [`GET ${B}/activity*`]: { body: [] },
  [`GET ${B}/today`]: { body: { events: [], meegle: [], meegleSyncedAt: null } },
  [`GET ${B}/tasks`]: { body: [running] },
  [`GET ${B}/tasks?sidebar=1`]: { body: [running] },
  [`GET ${B}/tasks?unreviewed=1`]: { body: [] },
  [`GET ${B}/tasks?status=done`]: { body: [] },
  [`GET ${B}/tasks?limit=*`]: { body: [running] },
  [`GET ${B}/decisions*`]: { body: [] },
  [`GET ${B}/todos?status=open`]: { body: [] },
  [`GET ${B}/todos?status=done`]: { body: [] },
  [`GET ${B}/worktrees`]: { body: [] },
  [`GET ${B}/tasks/r1`]: { body: { task: running, actions: [] } },
  [`GET ${B}/tasks/n1`]: { body: { task: created, actions: [] } },
  [`POST ${B}/tasks`]: post,
})

/** 从全局搜索进一条正在跑的对话 */
async function openRunning(post: { status: number; body: unknown }) {
  const app = await open('../AppHarness.tsx', { network: network(post), width: 1200, height: 800 })
  await app.waitFor('id:open-new-task')
  await app.keyboard.press('mod+k')
  await app.waitFor('id:global-search-command')
  await app.type('id:global-search-command', '正在跑')
  await app.waitFor('text:正在跑的活')
  await app.press('text:正在跑的活')
  await app.waitFor('id:task-title')
  expect(app.shows('id:composer')).toBe(false)
  return app
}
const posts = (app: Awaited<ReturnType<typeof open>>) => app.requests().filter((r) => r.method === 'POST')

test('mod+n dispatches a new global task from inside a running conversation', async () => {
  const app = await openRunning({ status: 201, body: created })
  await app.keyboard.press('mod+n')
  await app.waitFor('id:new-task-input')
  // 打开就能直接打字
  await app.keyboard.press('y')
  await app.waitUntil(() => app.value('id:new-task-input') === 'y')
  await app.clear('id:new-task-input')
  await app.type('id:new-task-input', '总结今天的 MR')
  await app.press('id:new-task-send')
  await app.waitUntil(() => app.requests().some((r) => r.url === `${B}/tasks/n1`))
  await app.waitUntil(() => !app.shows('id:new-task-input'))
  const sent = posts(app).filter((r) => r.url === `${B}/tasks`)
  expect(sent.length).toBe(1)
  const { clientId, ...rest } = JSON.parse(sent[0]!.body as string)
  expect(typeof clientId).toBe('string')
  expect(rest).toEqual({ prompt: '总结今天的 MR' })
})

test('escape closes the dialog without interrupting the conversation, and the draft survives', async () => {
  const app = await openRunning({ status: 201, body: created })
  await app.press('id:open-new-task')
  await app.waitFor('id:new-task-input')
  await app.type('id:new-task-input', '写了一半')
  await app.keyboard.press('escape')
  await app.waitUntil(() => !app.shows('id:new-task-input'))
  await app.wait(100)
  expect(app.texts().some((t) => t.includes('打断'))).toBe(false)
  expect(posts(app).length).toBe(0)
  await app.keyboard.press('mod+n')
  await app.waitFor('id:new-task-input')
  expect(app.value('id:new-task-input')).toBe('写了一半')
  // 和搜索只开一个
  await app.keyboard.press('mod+k')
  await app.waitFor('id:global-search-command')
  await app.waitUntil(() => !app.shows('id:new-task-input'))
  await app.keyboard.press('mod+n')
  await app.waitFor('id:new-task-input')
  await app.waitUntil(() => !app.shows('id:global-search-command'))
})

test('a failed dispatch keeps the dialog, the draft and the error', async () => {
  const app = await openRunning({ status: 500, body: { error: 'boom' } })
  await app.keyboard.press('mod+n')
  await app.waitFor('id:new-task-input')
  await app.type('id:new-task-input', '发不出去')
  await app.press('id:new-task-send')
  await app.waitFor('text:/^派活失败/')
  expect(app.value('id:new-task-input')).toBe('发不出去')
})
