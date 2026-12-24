import { expect, open, test } from 'nsh/test'
import type { App, StubResponse } from 'nsh/test'
import { formatTime } from './format'

/** headless 没有真实平台作画：截图会被拒，此时只当渲染冒烟。 */
async function shot(app: App, name: string): Promise<void> {
  try {
    await app.screenshot(`../../.superpowers/shot-story-${name}.png`)
  } catch (e) {
    if (!String((e as Error).message).includes('real platform')) throw e
  }
}

const label = (app: App, sel: string) => app.accessibility(sel)?.name ?? null

const B = 'http://127.0.0.1:47615/api'
const ID = '24100011'
const NAME = '统一登录（SSO）身份认证'
const url = (id: string) => `https://project.larksuite.com/p/story/detail/${id}`
const WT = { path: `/w/fe-wt/m-${ID}-sso-login`, repo: 'fe', repoPath: '/w/fe', branch: `feat/m-${ID}-sso-login`, exists: true }
const task = (id: string, day: number, o: Record<string, unknown> = {}) => ({
  id, source: 'adhoc', objectKey: `meegle:${ID}`, prompt: '出计划', status: 'done', summary: null, result: null, error: null, sessionId: `s-${id}`, resumePrompt: null,
  trigger: null, replyTarget: null, cwd: '/w/fe', workspace: null, costUsd: 0.5, createdAt: `2026-12-${day}T02:00:00.000Z`, startedAt: null, finishedAt: null, reviewedAt: null, dismissedAt: null, ...o,
})
const plan = task('plan', 20, { summary: '计划已写好，等你确认' })
const dev = task('dev', 21, { prompt: '按计划开发', status: 'waiting_you', cwd: WT.path, workspace: WT, summary: '页面做完了，等你走查' })
const side = task('side', 22, { prompt: '这个字段是哪来的', side: true, objectKey: null, cwd: WT.path, workspace: WT, summary: '查清楚了' })
const PLAN2 = '24100013'
const planning = task('planning', 22, { objectKey: `meegle:${PLAN2}`, prompt: `/bo-meegle-dev-kickstart ${url(PLAN2)}`, status: 'waiting_decision' })
const item = (id: string, title: string, due: string) => ({ id, kind: 'untested', title, url: url(id), tag: 'P1', due, start: '2026-12-01', detail: null })
const todo = (id: string, taskId: string, title: string) => ({ id, taskId, source: 'adhoc', from: null, title, detail: null, link: null, due: null, replyTarget: null, work: null, status: 'open', createdAt: '2026-12-21T05:00:00.000Z', doneAt: null })

const stories = (doneAt: string | null = null) => ({ [ID]: { title: NAME, doneAt }, [PLAN2]: { title: '门店预约管理', doneAt: null } })
const network = (over: Record<string, StubResponse> = {}, tasks: unknown[] = [side, planning, dev, plan]) => ({
  [`GET ${B}/state`]: { body: { paused: false, running: 0, queued: 0, decisions: 0, slack: { status: 'ok', detail: '' }, stories: stories(), version: '0.1.0' } },
  [`GET ${B}/activity*`]: { body: [] },
  [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: { body: [] },
  [`GET ${B}/tasks?sidebar=1`]: { body: tasks },
  [`GET ${B}/tasks?unreviewed=1`]: { body: [] },
  [`GET ${B}/decisions*`]: { body: [] },
  [`GET ${B}/meegle`]: { body: [item(ID, NAME, '2099-01-01'), item('24100025', '月结单改版', '2099-01-01')] },
  [`GET ${B}/branches`]: {
    body: [
      { path: WT.path, repo: 'fe', branch: WT.branch, exists: true, upstream: null, ahead: null, behind: null, dirty: 3, lastCommitAt: null, lastSubject: null },
      { path: '/w/fe-wt/feat-a', repo: 'fe', branch: 'feat/a', exists: true, upstream: 'o', ahead: 0, behind: 0, dirty: 0, lastCommitAt: '2026-12-01T00:00:00.000Z', lastSubject: null },
    ],
  },
  [`GET ${B}/todos?status=open`]: { body: [todo('td1', 'dev', '走查 SSO 页面')] },
  ...Object.fromEntries((tasks as { id: string }[]).flatMap((t) => [
    [`GET ${B}/tasks/${t.id}`, { body: { task: t, actions: [], transcriptTotal: 0 } }],
    [`GET ${B}/tasks/${t.id}/transcript*`, { body: { total: 0, entries: [] } }],
  ])),
  [`GET ${B}/worktrees`]: { body: [] },
  [`GET ${B}/terminals*`]: { body: [] },
  ...over,
})
const start = (over: Record<string, StubResponse> = {}, tasks?: unknown[], colorScheme: 'light' | 'dark' = 'light') =>
  open('../AppHarness.tsx', { network: network(over, tasks), colorScheme, platform: 'macos', width: 1200, height: 800 })

for (const scheme of ['light', 'dark'] as const)
  test(`一个需求一行、一页：左侧树写需求名，点进主对话，旧会话收进历史 ${scheme}`, async () => {
    const app = await start({}, undefined, scheme)
    await app.waitFor(`id:side-title-${WT.path}`)
    await app.waitFor(`text:${NAME}`)
    // 计划会话没有 worktree：并进同一行；另一个还在出计划的需求单独一行；没需求号的照旧写分支名
    expect(label(app, `id:side-title-${WT.path}`)).toBe(NAME)
    expect(label(app, `id:side-sub-${WT.path}`)).toBe(WT.branch)
    expect(app.shows(`id:side-group-story:${ID}`)).toBe(false)
    expect(label(app, `id:side-title-story:${PLAN2}`)).toBe('门店预约管理')
    expect(label(app, `id:side-sub-story:${PLAN2}`)).toBe('还没建 worktree')
    expect(label(app, 'id:side-title-/w/fe-wt/feat-a')).toBe('feat/a')
    await shot(app, `today-${scheme}`)
    await app.press(`id:side-group-${WT.path}`)
    await app.waitFor('id:wt-tab-dev')
    expect(label(app, 'id:wt-tab-title-dev')).toBe('主对话')
    expect(label(app, 'id:task-title')).toBe(NAME)
    expect(app.shows('id:wt-tab-close-dev')).toBe(false)
    expect(app.shows('id:wt-tab-side')).toBe(true)
    expect(app.shows('id:wt-tab-plan')).toBe(false)
    await shot(app, `page-${scheme}`)
    // 看过附属对话再从左侧进来，还是主对话
    await app.press('id:wt-tab-side')
    await app.waitUntil(() => app.requests().some((r) => r.url === `${B}/tasks/side`))
    expect(label(app, 'id:task-title')).toBe(NAME)
    await app.press(`id:side-group-${WT.path}`)
    await app.waitFor('id:story-finish')
    await app.press('id:wt-tab-history')
    await app.chooseMenuItem(`${formatTime(plan.createdAt)}  出计划`)
    await app.waitFor('id:wt-tab-plan')
    await shot(app, `history-${scheme}`)
  })

test('今日页待办按需求收成一行；排期覆盖今天的在 Meegle 区照样列出，已提测的不列', async () => {
  const app = await start({
    [`GET ${B}/meegle`]: {
      body: [
        item(ID, NAME, '2099-01-01'),
        item('24100025', '月结单改版', '2099-01-01'),
        { ...item('24100026', '合规存档', '2099-01-01'), kind: 'submitted' },
        { ...item('24100027', '早就提测了的', '2026-12-02'), kind: 'submitted' },
      ],
    },
  })
  await app.waitFor('id:thing-todo:td1')
  expect(app.shows('id:review-task-plan')).toBe(false)
  expect(app.shows('id:review-task-side')).toBe(false)
  expect(app.shows(`id:today-meegle-${ID}`)).toBe(true)
  expect(app.shows('id:today-meegle-24100025')).toBe(true)
  expect(app.shows('id:today-meegle-24100026')).toBe(false)
  expect(app.shows('text:排期内已提测')).toBe(false)
  expect(app.shows('id:today-meegle-24100027')).toBe(false)
  // 两边都能展开：待办直接操作；Meegle 那一行接着做叫「继续」
  await app.press('id:thing-todo:td1')
  await app.press(`id:today-meegle-${ID}`)
  await app.waitFor('text:继续')
  await shot(app, 'today-open')
  await app.press(`id:thing-open-${ID}`)
  await app.waitFor('id:story-finish')
  expect(label(app, 'id:wt-tab-title-dev')).toBe('主对话')
})

test('一轮做完只在「待你处理」占一行；确认之后写「这一轮做完了」，不写已完成', async () => {
  const done = { ...dev, status: 'done' }
  const seen = { ...done, reviewedAt: '2026-12-22T00:00:00.000Z' }
  const app = await start(
    { [`GET ${B}/todos?status=open`]: { body: [] }, [`POST ${B}/tasks/review`]: { body: [seen] } },
    [side, done, plan],
  )
  await app.waitFor('id:thing-review:dev')
  expect(app.shows(`id:today-meegle-${ID}`)).toBe(true)
  await shot(app, 'review')
  await app.press('id:thing-reviewed-review:dev')
  await app.waitUntil(() => !app.shows('id:thing-review:dev'))
  // 确认了，需求还没完成：仍在 Meegle 区里
  await app.waitFor(`id:today-meegle-${ID}`)
  await app.press(`id:side-group-${WT.path}`)
  await app.waitFor('text:/^这一轮做完了/')
})

test('需求完成由你点，能撤回；有对话在跑时点不了', async () => {
  const app = await start({
    [`POST ${B}/stories/${ID}/finish`]: { body: { kept: 1, stories: stories('2026-12-22T03:00:00.000Z') } },
    [`POST ${B}/stories/${ID}/reopen`]: { body: { kept: 0, stories: stories() } },
  })
  await app.press(`id:side-group-${WT.path}`)
  await app.press('id:story-finish')
  await app.waitFor('id:story-done')
  await app.waitFor('text:/还有 1 条没到点的提醒/')
  await shot(app, 'done')
  await app.press('id:story-reopen')
  await app.waitFor('id:story-finish')

  const busy = await start({}, [{ ...dev, status: 'running' }, plan])
  await busy.press(`id:side-group-${WT.path}`)
  await busy.waitFor('id:story-finish')
  expect(busy.enabled('id:story-finish')).toBe(false)
})

test('需求页里「＋」开的是附属对话', async () => {
  const app = await start({ [`POST ${B}/tasks`]: { status: 201, body: { ...side, id: 'side', status: 'queued' } } })
  await app.press(`id:side-group-${WT.path}`)
  await app.press('id:wt-tab-new')
  await app.chooseMenuItem('新对话')
  await app.type('id:new-chat-input', '问一句')
  await app.press('id:new-chat-send')
  await app.waitUntil(() => app.requests().some((r) => r.method === 'POST' && r.url === `${B}/tasks`))
  const post = app.requests().find((r) => r.method === 'POST' && r.url === `${B}/tasks`)!
  expect(JSON.parse(post.body as string)).toMatchObject({ prompt: '问一句', side: true, workspace: { path: WT.path } })
})

test('对话太长要先压缩：刚发的话立刻显示成气泡，并写明在压缩', async () => {
  const long = { ...dev, status: 'queued', resumePrompt: '你继续做', contextTokens: 240_000, model: 'claude-opus-5-5' }
  const app = await start({}, [long])
  await app.press(`id:side-group-${WT.path}`)
  await app.waitFor('id:chat-undelivered')
  await app.waitFor('text:你继续做')
  expect(label(app, 'id:chat-preparing')).toContain('先压缩上下文')
  await shot(app, 'compacting')
})
