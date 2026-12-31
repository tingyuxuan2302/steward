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
    await app.waitFor('id:wt-tab-title-dev')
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
  await app.waitFor('id:wt-tab-title-dev')
  expect(label(app, 'id:wt-tab-title-dev')).toBe('主对话')
})

test('需求的对话跑完：只要确认整个需求，确认后能撤回；对话自己写「这一轮做完了」', async () => {
  const done = { ...dev, status: 'done' }
  const app = await start(
    { [`GET ${B}/todos?status=open`]: { body: [] }, [`POST ${B}/things/finish`]: { body: { kept: 0, stories: stories('2026-12-22T03:00:00.000Z') } } },
    [side, done, plan],
  )
  await app.waitFor('id:thing-review:dev')
  await shot(app, 'review')
  // 展开后里面的对话没有自己的「确认完成」
  await app.press('id:thing-review:dev')
  await app.waitFor('id:review-task-dev')
  expect(app.shows('id:review-done-dev')).toBe(false)
  // 没有遗留的待办也先弹窗问，取消就不动
  await app.press('id:thing-reviewed-review:dev')
  await app.waitFor('id:finish-ask-what')
  expect(label(app, 'id:finish-ask-what')).toBe(NAME)
  await app.press('id:finish-ask-cancel')
  await app.waitUntil(() => !app.shows('id:finish-ask-cancel'))
  expect(app.requests().some((r) => r.url === `${B}/things/finish`)).toBe(false)
  await app.press('id:thing-reviewed-review:dev')
  await app.press('id:finish-ask-ok')
  await app.waitUntil(() => !app.shows('id:thing-review:dev'))
  const post = app.requests().find((r) => r.url === `${B}/things/finish`)!
  expect(JSON.parse(post.body as string)).toEqual({ storyId: ID, taskIds: ['dev'], todoIds: [] })
  await app.press(`id:side-group-${WT.path}`)
  await app.waitFor('text:/^这一轮做完了/')
  expect(app.shows('id:story-reopen')).toBe(true)
  expect(app.shows('id:reopen-dev')).toBe(false)
})

test('对话早看过了、还剩没做的待办：事项行和任务页都能确认，先列出会一起收掉的', async () => {
  const seen = { ...dev, status: 'done', reviewedAt: '2026-12-22T00:00:00.000Z', undoStatus: 'done' }
  const app = await start(
    { [`POST ${B}/things/finish`]: { body: { kept: 0, stories: stories('2026-12-22T03:00:00.000Z') } } },
    [side, seen, plan],
  )
  await app.waitFor('id:thing-reviewed-todo:td1')
  await shot(app, 'finish-today')
  await app.press(`id:side-group-${WT.path}`)
  await app.waitFor('id:review-dev')
  await shot(app, 'finish-task')
  expect(app.shows('id:reopen-dev')).toBe(false)
  await app.press('id:review-dev')
  await app.waitFor('id:finish-ask-item-td1')
  await app.keyboard.press('escape')
  await app.waitUntil(() => !app.shows('id:finish-ask-item-td1'))
  expect(app.requests().some((r) => r.url === `${B}/things/finish`)).toBe(false)
  // 真机上弹窗淡出要一拍，收完才点得到底下的按钮
  await app.wait(400)
  await app.press('id:review-dev')
  await app.press('id:finish-ask-ok')
  await app.waitUntil(() => app.requests().some((r) => r.url === `${B}/things/finish`))
  const post = app.requests().find((r) => r.url === `${B}/things/finish`)!
  expect(JSON.parse(post.body as string)).toEqual({ storyId: ID, taskIds: [], todoIds: ['td1'] })
  await app.waitFor('id:story-done')
})

test('同一个需求多出一项时，展开着的回话卡片不收起、写到一半的字还在', async () => {
  const card = {
    id: 'q1', taskId: 'dev', source: 'adhoc', from: null, question: '要不要现在提测？', context: 'c', suggestion: '提吧', replyTarget: null,
    status: 'pending', answer: null, createdAt: '2026-12-21T05:00:00.000Z', answeredAt: null, workspace: null, openQuestions: [],
  }
  const app = await start({ [`GET ${B}/todos?status=open`]: { body: [] }, [`GET ${B}/decisions*`]: { body: [card] } })
  await app.press('id:thing-d:q1')
  await app.waitFor('id:decision-text-q1')
  await app.clear('id:decision-text-q1')
  await app.type('id:decision-text-q1', '先等等')
  await app.keyboard.press('ctrl+y')
  await app.waitFor('text:/顺手记一条/')
  expect(app.shows('id:decision-text-q1')).toBe(true)
  expect(app.value('id:decision-text-q1')).toBe('先等等')
  // 去别的页再回来，写到一半的字还在
  await app.press(`id:thing-open-${ID}`)
  await app.waitFor('id:decision-text-q1')
  expect(app.value('id:decision-text-q1')).toBe('先等等')
})

test('确认完成弹窗里的待办能直接去对应的对话；周报替需求记的、手动加的去需求主对话', async () => {
  const seen = { ...dev, status: 'done', reviewedAt: '2026-12-22T00:00:00.000Z' }
  const weekly = task('weekly', 22, { objectKey: 'weekly-report:2026-12-21', prompt: '/weekly-report', reviewedAt: '2026-12-22T00:00:00.000Z' })
  const long = `推进 Meegle 上 m-${ID} 的后台前端开发节点，再把提测说明和分支名补到评论区`
  const app = await start(
    { [`GET ${B}/todos?status=open`]: { body: [todo('td1', 'dev', '走查 SSO 页面'), todo('td2', 'weekly', long), { ...todo('td3', '', `问下 m-${ID} 的上线时间`), taskId: null }] } },
    [side, seen, plan, weekly],
  )
  await app.press('text:确认完成')
  await app.waitFor('id:finish-ask-item-td2')
  await app.wait(400)
  await shot(app, 'finish-ask')
  await app.press('id:finish-ask-item-td2')
  await app.waitFor('id:wt-tab-title-dev')
  expect(app.shows('id:finish-ask-cancel')).toBe(false)
  expect(app.requests().some((r) => r.url === `${B}/things/finish`)).toBe(false)
})

test('确认完成失败：原因写在点的那一行下面，待办不动', async () => {
  const seen = { ...dev, status: 'done', reviewedAt: '2026-12-22T00:00:00.000Z' }
  const app = await start({ [`POST ${B}/things/finish`]: { status: 404, body: { error: 'not found' } } }, [side, seen, plan])
  await app.press('id:thing-reviewed-todo:td1')
  await app.press('id:finish-ask-ok')
  await app.waitFor('id:thing-finish-error-todo:td1')
  await shot(app, 'finish-error')
  expect(app.shows('id:thing-todo:td1')).toBe(true)
})

test('以前标过「需求完成」的还能撤回', async () => {
  const app = await start({
    [`GET ${B}/state`]: { body: { paused: false, running: 0, queued: 0, decisions: 0, slack: { status: 'ok', detail: '' }, stories: stories('2026-12-22T03:00:00.000Z'), version: '0.1.0' } },
    [`POST ${B}/stories/${ID}/reopen`]: { body: { kept: 0, stories: stories() } },
  })
  await app.press(`id:side-group-${WT.path}`)
  await app.press('id:story-reopen')
  await app.waitUntil(() => !app.shows('id:story-done'))
})

test('需求页里「＋」开的是附属对话', async () => {
  const app = await start({ [`POST ${B}/tasks`]: { status: 201, body: { ...side, id: 'side', status: 'queued' } } })
  await app.press(`id:side-group-${WT.path}`)
  await app.press('id:wt-tab-new')
  await app.chooseMenuItem('新对话')
  // 真机上原生菜单选完要过一拍才切过去
  await app.waitFor('id:new-chat-input')
  await app.type('id:new-chat-input', '问一句')
  await app.press('id:new-chat-send')
  await app.waitUntil(() => app.requests().some((r) => r.method === 'POST' && r.url === `${B}/tasks`))
  const post = app.requests().find((r) => r.method === 'POST' && r.url === `${B}/tasks`)!
  expect(JSON.parse(post.body as string)).toMatchObject({ prompt: '问一句', side: true, workspace: { path: WT.path } })
})

test('新对话能选模型：切走再回来还在，发出去带上', async () => {
  const app = await start({ [`POST ${B}/tasks`]: { status: 201, body: { ...side, id: 'side', status: 'queued' } } })
  await app.press(`id:side-group-${WT.path}`)
  await app.press('id:wt-tab-new')
  await app.chooseMenuItem('新对话')
  await app.waitFor('id:new-chat-model')
  await app.press('id:new-chat-model')
  await app.waitFor('text:Sonnet 5.6  claude-sonnet-5-6')
  await shot(app, 'new-chat-model-open')
  await app.press('text:Sonnet 5.6  claude-sonnet-5-6')
  await app.waitUntil(() => app.texts().includes('Sonnet 5.6'))
  await app.press('id:wt-tab-dev')
  await app.waitUntil(() => !app.shows('id:new-chat-model'))
  await app.press('id:wt-tab-draft')
  await app.waitFor('id:new-chat-model')
  expect(app.texts()).toContain('Sonnet 5.6')
  await app.type('id:new-chat-input', '问一句')
  await shot(app, 'new-chat-model')
  await app.press('id:new-chat-send')
  await app.waitUntil(() => app.requests().some((r) => r.method === 'POST' && r.url === `${B}/tasks`))
  const post = app.requests().find((r) => r.method === 'POST' && r.url === `${B}/tasks`)!
  expect(JSON.parse(post.body as string)).toMatchObject({ prompt: '问一句', model: 'claude-sonnet-5-6' })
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

test('排队的对话写明在等什么；没在动的不转圈，在压缩的不说排队', async () => {
  const q = (id: string, queuedFor: string | null, extra = {}) => ({ ...dev, id, prompt: `任务 ${id}`, status: 'queued', startedAt: null, cwd: `/w/${id}`, workspace: null, objectKey: null, sessionId: null, queuedFor, ...extra })
  const app = await start({
    [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: {
      body: [q('q1', 'limit'), q('q2', 'compacting'), q('q3', 'same_object'), q('q4', null), q('q5', 'paused'), q('q6', 'asleep')],
    },
  })
  await app.waitFor('id:running-chat-q1')
  await app.waitFor('text:排队中 · 同时执行的任务已达上限')
  await app.waitFor('text:正在压缩上下文')
  await app.waitFor('text:排队中 · 等同一件事的上一个任务')
  await app.waitFor('text:排队中 · 已暂停，恢复后开跑')
  await app.waitFor('text:排队中 · 等电脑唤醒')
  await app.waitFor('text:排队中')
  expect(app.shows('id:running-chat-queued-q1')).toBe(true)
  expect(app.shows('id:running-chat-queued-q2')).toBe(false)
  await shot(app, 'queued-reasons')
})

test('全局任务平铺在项目上面，没有「全局」这一层；排期任务写需求名，需求已有一行的并进去、能从页签点到', async () => {
  const loose = (id: string, o: Record<string, unknown>) => task(id, 23, { objectKey: null, cwd: '/', status: 'done', ...o })
  const schedule = (id: string, story: string, name: string) =>
    loose(id, { objectKey: `meegle-schedule:${story}`, prompt: `给 Meegle 需求 ${story}「${name}」的「后台前端开发」节点排期，直接写进 Meegle，不用问我。\n链接：x` })
  const app = await start({}, [loose('disk', { prompt: '优化磁盘空间' }), schedule('sch-new', '24100099', '【A】注册「新」流程'), schedule('sch-sso', ID, NAME), side, planning, dev, plan])
  await app.waitFor('id:side-group-task:disk')
  expect(app.shows('text:全局')).toBe(false)
  expect(label(app, 'id:side-title-task:disk')).toBe('优化磁盘空间')
  expect(label(app, 'id:side-title-task:sch-new')).toBe('排期 · 【A】注册「新」流程')
  // 在项目上面、和项目行左对齐
  const row = app.layout('id:side-group-task:disk')!
  const repo = app.layout('id:side-repo-fe')!
  expect(row.y < repo.y).toBe(true)
  expect(row.x).toBe(repo.x)
  await shot(app, 'loose')
  // 项目折叠起来，平铺的不受影响
  await app.press('id:side-repo-fe')
  await app.waitUntil(() => !app.shows(`id:side-group-${WT.path}`))
  expect(app.shows('id:side-group-task:disk')).toBe(true)
  await app.press('id:side-repo-fe')
  // 需求已经有一行：不另占行，点进主对话，排期在旁边的页签里
  expect(app.shows('id:side-group-task:sch-sso')).toBe(false)
  await app.waitFor(`id:side-group-${WT.path}`)
  await app.press(`id:side-group-${WT.path}`)
  await app.waitFor('id:wt-tab-title-dev')
  await app.press('id:wt-tab-sch-sso')
  await app.waitUntil(() => app.requests().some((r) => r.url === `${B}/tasks/sch-sso`))
  await app.waitFor('id:wt-tab-dev')
})

for (const scheme of ['light', 'dark'] as const)
  test(`已完成的需求页里也能标记待办、写备注；失败留在表单里，记下后今日页列出来 ${scheme}`, async () => {
    const made = { ...todo('td-new', 'dev', NAME), detail: '上线一周后看登录成功率' }
    const app = await start({
      [`GET ${B}/state`]: { body: { paused: false, running: 0, queued: 0, decisions: 0, slack: { status: 'ok', detail: '' }, stories: stories('2026-12-22T03:00:00.000Z'), version: '0.1.0' } },
      [`GET ${B}/todos?status=open`]: { body: [] },
      [`POST ${B}/todos`]: { status: 201, body: made },
    }, undefined, scheme)
    await app.press(`id:side-group-${WT.path}`)
    await app.waitFor('id:story-done')
    await app.press('id:mark-todo')
    await app.waitFor('id:mark-todo-form')
    await shot(app, `mark-todo-${scheme}`)
    // 内容清空了不能存；取消就收起
    await app.clear('id:mark-todo-title')
    expect(app.accessibility('id:mark-todo-save')?.disabled).toBe(true)
    await app.press('id:mark-todo-cancel')
    expect(app.shows('id:mark-todo-form')).toBe(false)
    await app.press('id:mark-todo')
    await app.type('id:mark-todo-note', made.detail)
    await app.press('id:mark-todo-save')
    await app.waitFor('id:mark-todo-done')
    expect(app.shows('id:mark-todo-form')).toBe(false)
    await shot(app, `mark-todo-done-${scheme}`)
    const post = app.requests().find((r) => r.method === 'POST' && r.url === `${B}/todos`)!
    expect(JSON.parse(post.body as string)).toEqual({ title: NAME, detail: made.detail, taskId: 'dev', remindAt: null })
    await app.press('id:task-back')
    await app.waitFor('id:thing-todo:td-new')
  })

test('标记待办失败：原因写在表单里，写的备注还在', async () => {
  const app = await start({ [`POST ${B}/todos`]: { status: 500, body: { error: '磁盘满了' } } })
  await app.press(`id:side-group-${WT.path}`)
  await app.press('id:mark-todo')
  await app.type('id:mark-todo-note', '记得看数据')
  await app.press('id:mark-todo-save')
  await app.waitFor('id:mark-todo-error')
  expect(app.shows('id:mark-todo-form')).toBe(true)
  expect(app.shows('id:mark-todo-done')).toBe(false)
})

test('标记待办能选提醒时间：带上时间发出去，写明什么时候提醒；到点前收在「以后的待办」；选了还能取消', async () => {
  const next = new Date()
  next.setMonth(next.getMonth() + 1, 15)
  next.setHours(10, 0, 0, 0)
  const app = await start({
    [`GET ${B}/todos?status=open`]: { body: [] },
    [`POST ${B}/todos`]: { status: 201, body: { ...todo('td-at', 'dev', NAME), remindAt: next.toISOString(), remindedAt: null } },
  })
  const pick = async () => {
    await app.press('id:mark-todo-remind-at')
    await app.waitFor('text:›')
    await app.press('text:›')
    await app.waitFor('text:15')
    await app.wait(300)
    await shot(app, 'mark-todo-picker')
    await app.press('text:15')
    await app.keyboard.press('Escape')
    await app.waitFor('id:mark-todo-remind-clear')
  }
  await app.press(`id:side-group-${WT.path}`)
  await app.press('id:mark-todo')
  await pick()
  await app.press('id:mark-todo-remind-clear')
  await app.waitFor('text:不提醒')
  await pick()
  await shot(app, 'mark-todo-picked')
  await app.press('id:mark-todo-save')
  await app.waitFor('id:mark-todo-done')
  expect(label(app, 'id:mark-todo-done')).toContain('10:00 提醒你')
  await shot(app, 'mark-todo-timed')
  const post = app.requests().find((r) => r.method === 'POST' && r.url === `${B}/todos`)!
  expect(JSON.parse(post.body as string).remindAt).toBe(next.toISOString())
  await app.press('id:task-back')
  await app.press('id:today-later')
  await app.waitFor('id:todo-td-at')
})
