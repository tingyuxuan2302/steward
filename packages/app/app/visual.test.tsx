// 真窗口截图：nsh test --target macos app/visual.test.tsx（headless 下截不了图，只验证能渲染）
import { expect, open, test } from 'nsh/test'
import type { App } from 'nsh/test'
import { dayKey } from './format'

/** headless 没有真实平台作画：截图会被拒，此时只当渲染冒烟。 */
async function shot(app: App, path: string): Promise<void> {
  try {
    await app.screenshot(path)
  } catch (e) {
    if (!String((e as Error).message).includes('real platform')) throw e
  }
}

const B = 'http://127.0.0.1:47615/api'
const at = (m: number) => `2026-11-26T10:${String(m).padStart(2, '0')}:00.000Z`
const acts = [
  { id: 6, at: at(42), kind: 'blocked', taskId: 't2', source: 'adhoc', text: 'Bash: git push origin master（已拦截：禁止推送到受保护分支 master）', link: null },
  { id: 5, at: at(41), kind: 'task_done', taskId: 't1', source: 'slack', text: '已回复产品：导出字段来自 报表 模板的 amount 列', link: null },
  { id: 4, at: at(40), kind: 'action', taskId: 't1', source: 'slack', text: 'mcp__slack__send_message: {"channel":"D123","text":"字段来源…"}', link: 'https://example.com/m/1' },
  { id: 3, at: at(30), kind: 'paused', taskId: null, source: null, text: '总开关已关闭，对外动作全部暂停', link: null },
  { id: 2, at: at(29), kind: 'resumed', taskId: null, source: null, text: '总开关已打开，恢复运行', link: null },
  { id: 1, at: at(20), kind: 'task_created', taskId: 't1', source: 'slack', text: '帮我看下导出字段从哪来的，回复产品', link: null },
]
const network = {
  [`GET ${B}/state`]: { body: { paused: false, running: 1, queued: 1, decisions: 1, slack: { status: 'ok', detail: 'acme' }, calendar: { status: 'ok', detail: '今天 4 个日程' }, version: '0.1.0' } },
  [`GET ${B}/decisions*`]: {
    body: [
      {
        id: 'd1', taskId: 't1', source: 'slack', from: '产品', question: '要不要答应产品周五上线导出改版？', context: '产品在私信里问：导出改版周五能上线吗？我查了排期，FE 节点还没填。',
        suggestion: '收到，我确认下排期今天内回复你', replyTarget: { channel: 'D1', threadTs: null, permalink: 'https://example.com/p1' },
        status: 'pending', answer: null, createdAt: at(43), answeredAt: null,
      },
    ],
  },
  [`GET ${B}/activity*`]: { body: acts },
  [`GET ${B}/todos*`]: {
    body: [
      { id: 'td1', taskId: 't7', source: 'slack', from: '小黄', title: '用 iPhone 16 模拟器录 demo-app 手机端素材发给小黄', detail: '先 pull demo-app 最新 main；录 3 遍，交付 .mov 和录制脚本', link: 'https://example.com/p1', due: null, replyTarget: { channel: 'D1', threadTs: null, permalink: 'https://example.com/p1' }, status: 'open', createdAt: at(44), doneAt: null },
      { id: 'td2', taskId: null, source: null, from: null, title: '给运营确认导出改版文案', detail: null, link: null, due: '2026-11-20', replyTarget: null, status: 'open', createdAt: at(45), doneAt: null },
    ],
  },
  [`GET ${B}/tasks?status*`]: { body: [] },
  [`GET ${B}/worktrees`]: {
    body: [
      { repo: 'demo-app', repoPath: '/Users/me/code/demo-app', path: '/Users/me/code/demo-app', branch: 'main', main: true, meegleId: null, lastCommitAt: null, lastSubject: null, dirty: 0 },
      { repo: 'demo-app', repoPath: '/Users/me/code/demo-app', path: '/Users/me/code/demo-app-wt/feat-mobile-ui-refine', branch: 'feat/mobile-ui-refine', main: false, meegleId: null, lastCommitAt: null, lastSubject: null, dirty: 3 },
      { repo: 'shop-admin', repoPath: '/Users/me/code/shop-admin', path: '/Users/me/code/shop-admin', branch: 'master', main: true, meegleId: null, lastCommitAt: null, lastSubject: null, dirty: 0 },
      { repo: 'shop-admin', repoPath: '/Users/me/code/shop-admin', path: '/Users/me/code/shop-admin-wt/feat-m-24100015-shop-onboarding', branch: 'feat/m-24100015-shop-onboarding', main: false, meegleId: '24100015', lastCommitAt: null, lastSubject: null, dirty: 0 },
    ],
  },
}

for (const scheme of ['light', 'dark'] as const) {
  test(`activity ${scheme}`, async () => {
    const app = await open('../AppHarness.tsx', { network, colorScheme: scheme, width: 1200, height: 720 })
    await app.press('id:nav-history')
    await app.press('id:history-mode-activity')
    await app.waitFor('text:/已回复产品/')
    await shot(app, `../../.superpowers/shot-activity-${scheme}.png`)
  })
}

test('offline light', async () => {
  const app = await open('../AppHarness.tsx', { network: { ...network, [`GET ${B}/state`]: { error: 'refused' } }, width: 1200, height: 720 })
  await app.waitFor('text:agentd 未运行')
  await shot(app, '../../.superpowers/shot-offline.png')
})

for (const scheme of ['light', 'dark'] as const) {
  test(`decisions ${scheme}`, async () => {
    const app = await open('../AppHarness.tsx', { network, colorScheme: scheme, width: 1200, height: 720 })
    await app.press('id:today-decision-d1')
    await app.waitFor('id:decision-text-d1')
    await shot(app, `../../.superpowers/shot-decisions-${scheme}.png`)
  })
}

/** 今天的日程：全天 1 个、已结束 1 个（不展示）、进行中 1 个（待回复）、稍后 1 个 */
function calendarFixture() {
  const at = (m: number) => new Date(Date.now() + m * 60_000).toISOString()
  const d = new Date()
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const base = { calendarId: 'primary', allDay: false, location: null, meetUrl: null, htmlLink: 'https://calendar.google.com/event?eid=x', response: null }
  return [
    { ...base, id: 'c1', title: '季度规划日', start: day, end: day, allDay: true },
    { ...base, id: 'c2', title: '站会', start: at(-120), end: at(-105) },
    { ...base, id: 'c3', title: '前端周会：发布节奏与 canary 泳道', start: at(-10), end: at(50), location: '3F 大会议室', meetUrl: 'https://meet.google.com/abc', response: 'needsAction' },
    { ...base, id: 'c4', title: '和产品对 KYC 改版', start: at(90), end: at(120), meetUrl: 'https://meet.google.com/def' },
  ]
}

test('today light', async () => {
  const now = new Date().toISOString()
  const app = await open('../AppHarness.tsx', {
    network: {
      ...network,
      [`GET ${B}/activity*`]: { body: [{ id: 9, at: now, kind: 'blocked', taskId: 't2', source: 'adhoc', text: 'Bash: git push origin master（已拦截：禁止推送到受保护分支 master）', link: null }, { id: 8, at: now, kind: 'task_done', taskId: 't1', source: 'slack', text: '完成', link: null }] },
      [`GET ${B}/tasks?status*`]: { body: [{ id: 't3', source: 'slack', objectKey: null, prompt: '回复 @产品：导出字段从哪来', status: 'running', summary: null, error: null, sessionId: null, resumePrompt: null, trigger: null, cwd: '/', costUsd: null, createdAt: now, startedAt: null, finishedAt: null }] },      [`GET ${B}/calendar`]: { body: calendarFixture() },
      [`GET ${B}/tasks?unreviewed=1`]: { body: [{ id: 't9', source: 'adhoc', objectKey: null, prompt: '目前客户端渲染组件，有没有比较流行的 UI 设计和交互，给我找一些', status: 'done', summary: '整理了 A2UI、AG-UI、assistant-ui 等几种方案', error: null, sessionId: null, resumePrompt: null, trigger: null, cwd: '/', costUsd: null, createdAt: now, startedAt: null, finishedAt: now, reviewedAt: null }] },
      [`GET ${B}/todos*`]: {
        body: [
          ...(network[`GET ${B}/todos*`].body as object[]),
          { id: 'td3', taskId: 't1', source: 'slack', from: '小周', title: '按小周给的规格处理 商品导入 CSV 模版', detail: null, link: null, due: null, replyTarget: null, status: 'open', createdAt: at(46), doneAt: null,
            work: { taskId: 'w1', status: 'done', summary: '模版已生成', result: '模版已生成', error: null, finishedAt: now } },
        ],
      },
    },
    width: 1200,
    height: 900,
  })
  await app.waitFor('id:today-handle')
  await shot(app, '../../.superpowers/shot-today-light.png')
  await app.press('id:today-attention-check-9')
  await app.waitFor('id:today-attention-delete-picked')
  await shot(app, '../../.superpowers/shot-today-check-light.png')
})

test('meegle light', async () => {
  const story = { id: '24100008', name: '新后台优化-订单需求' }
  const bug = (id: string, title: string, tag: string, o: Record<string, unknown> = {}) => ({ id, kind: 'bug', title, url: `https://meegle.example/issue/${id}`, tag, due: null, detail: null, story, system: 'new', systemPinned: false, ...o })
  const items = [
    { id: '24000222', kind: 'untested', title: '会员画像管理后台', url: 'https://meegle.example/story/24000222', tag: 'In Development', due: '2020-12-07', detail: '前端排期 12-07 ~ 12-07 · 节点进行中', work: null },
    { id: '24000333', kind: 'unscheduled', title: '门店预约', url: 'https://meegle.example/story/24000333', tag: '设计中', due: null, detail: '服务端排期 12-10 ~ 12-12', work: null },
    bug('24100002', '【新后台订单撤销】新建弹窗不回撤 + 允许当日订单调整时，「市场」标必填但留空仍可提交', 'P1'),
    bug('24100003', '【新后台商品资料】基础信息编辑页数值字段输入负数被自动改为 0，无提示', 'P2'),
    bug('24100028', '【新后台订单检查】订单对账概览不返回「执行中」的任务', 'P2', { systemPinned: true }),
    bug('24100007', '【商家导入】【后台】模板下载失败时提示裸 key', 'P2', { story: { id: '24100004', name: '【商家】批量导入流程优化' }, system: 'old' }),
    bug('24100029', '【消息】线上，谷歌邮箱 App 端邮件顶部 logo 头图样式异常', 'P3', { story: null, system: null }),
  ]
  const app = await open('../AppHarness.tsx', { network: { ...network, [`GET ${B}/meegle`]: { body: items } }, width: 1200, height: 900 })
  await app.press('id:nav-meegle')
  await app.waitFor('id:meegle-bugs')
  await shot(app, '../../.superpowers/shot-meegle-light.png')
  await app.press('id:meegle-bug-group-check-24100008')
  await app.press('id:meegle-fix-open')
  await app.waitFor('id:meegle-fix-run')
  await shot(app, '../../.superpowers/shot-meegle-batch-light.png')
  await app.press('id:meegle-group-by-system')
  await app.waitFor('id:meegle-bug-group-unknown')
  await shot(app, '../../.superpowers/shot-meegle-system-light.png')
})

test('history light', async () => {
  const d = new Date()
  d.setHours(10, 54, 0, 0)
  const t = (id: string, user: string, ch: string, min: number, summary: string, o: Record<string, unknown> = {}) => ({
    id, source: 'slack', objectKey: null, prompt: `${user} 在 私信 给我发了一条 Slack 消息`, status: 'done', summary, result: null, error: null, sessionId: null, resumePrompt: null,
    trigger: { kind: 'slack', channel: ch, channelName: '私信', isDm: true, ts: '1', replyThreadTs: null, permalink: 'p', userId: ch, userName: user, playbookId: 'x', model: null },
    cwd: '/', costUsd: null, createdAt: new Date(d.getTime() - min * 60_000).toISOString(), startedAt: null, finishedAt: null, ...o,
  })
  const list = [
    t('h1', '小周 (Zoe)', 'D1', 0, '小周在纠正自己，不用处理'),
    t('h2', '小周 (Zoe)', 'D1', 1, '按「对方在交代信息」处理，已记进待办'),
    t('h3', '小周 (Zoe)', 'D1', 2, '闲聊，没有回复'),
    t('h4', 'Google Calendar', 'D3', 200, '日程提醒，不用处理'),
    t('h5', 'Dave (Li Si)', 'D2', 13 * 60 + 5, '', { status: 'failed', summary: null, error: 'API Error: Request blocked before it reached Anthropic\'s API (HTTP 403)' }),
    t('h6', '小黄', 'D4', 16 * 60, '已用你定的原文回复小黄：「好的，拉到了，录好发你。」'),
  ]
  const app = await open('../AppHarness.tsx', { network: { ...network, [`GET ${B}/tasks?limit=*`]: { body: list } }, width: 1200, height: 720 })
  await app.press('id:nav-history')
  await app.waitFor('text:/^3 条/')
  await app.press(`id:thread-${dayKey(list[0].createdAt)}-slack:D1`)
  await shot(app, '../../.superpowers/shot-history-light.png')
})

test('task detail light', async () => {
  const now = new Date().toISOString()
  const prompt = [
    '我的待办：用 iPhone 16 模拟器录 demo-app 宣传视频的手机端素材，发给小黄',
    '',
    '说明：\n先在 ~/code/demo-app pull 最新 main\n客户「张三」会话 101，录 3 遍',
    '',
    '上一次你做到这里：\n原因查清了：「最新」是本机 worktree `feat/mobile-ui-refine` 里还没推送的改动。\n\n## 原因\n1. **新界面只在你本机，远端主干上没有。**\n   - 这个分支比 `origin/main` 多一笔本地提交 `8365b9d4`\n2. **我只认 `origin/main`，没查本机其他 worktree。**',
  ].join('\n')
  const task = { id: 'tk1', source: 'adhoc', objectKey: null, prompt, status: 'done', summary: '已重录', result: '已按本机 worktree 重录 3 遍\n\n## 做了什么\n- 产物：`~/Desktop/demo-app-promo-v4/raw-1.mov`\n- **ffprobe**：1179×2556，13.2s', error: null, sessionId: null, resumePrompt: null, trigger: null, cwd: '/Users/me/code/demo-app-wt/feat-mobile-ui-refine', workspace: { path: '/Users/me/code/demo-app-wt/feat-mobile-ui-refine', repo: 'demo-app', repoPath: '/Users/me/code/demo-app', branch: 'feat/mobile-ui-refine', exists: true }, costUsd: 1.23, createdAt: now, startedAt: null, finishedAt: now }
  const app = await open('../AppHarness.tsx', {
    network: {
      ...network,
      [`GET ${B}/tasks/tk1`]: { body: { task, actions: [], transcriptTotal: 0 } },
      [`GET ${B}/tasks/tk1/transcript*`]: { body: { total: 0, entries: [] } },
      [`GET ${B}/todos*`]: { body: [{ id: 'td9', taskId: 'tk1', source: null, from: null, title: '录 demo-app 素材', detail: null, link: null, due: null, replyTarget: null, status: 'open', createdAt: now, doneAt: null, work: { taskId: 'tk1', status: 'done', summary: '已重录', result: '已重录', error: null, finishedAt: now } }] },
    },
    width: 1200,
    height: 900,
  })
  await app.press('text:录 demo-app 素材')
  await app.press('id:todo-work-td9')
  await app.waitFor('id:chat-input')
  await app.waitFor('id:wt-tab-new')
  await shot(app, '../../.superpowers/shot-task-detail-light.png')
})

for (const scheme of ['light', 'dark'] as const) {
  test(`task terminal ${scheme}`, async () => {
    const now = new Date().toISOString()
    const task = { id: 'tk2', source: 'adhoc', objectKey: null, prompt: '修导出字段：订单详情页备注字段显示成英文', status: 'running', summary: null, result: null, error: null, sessionId: 's', resumePrompt: null, trigger: null, cwd: '/Users/me/code/shop-admin-wt/m-1-shop-onboarding', workspace: { path: '/Users/me/code/shop-admin-wt/m-1-shop-onboarding', repo: 'shop-admin', repoPath: '/Users/me/code/shop-admin', branch: 'feat/m-1-shop-onboarding', exists: true }, model: 'claude-opus-5-5', contextTokens: 209_900, terminalDialog: { from: 'opsdesk', text: '确认写入？', at: now }, costUsd: null, createdAt: now, startedAt: now, finishedAt: null }
    const app = await open('../AppHarness.tsx', {
      network: {
        ...network,
        [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: { body: [task] },
        [`GET ${B}/tasks/tk2`]: { body: { task, actions: [], transcriptTotal: 0, terminal: { alive: true } } },
        [`GET ${B}/tasks/tk2/transcript*`]: { body: { total: 0, entries: [] } },
        [`GET ${B}/terminals?task=tk2`]: {
          body: [
            { id: 'tk2', kind: 'claude', taskId: 'tk2', cwd: task.cwd, title: 'claude', alive: true, createdAt: now },
            { id: 'sh-1', kind: 'shell', taskId: 'tk2', cwd: task.cwd, title: 'm-1-shop-onboarding', alive: true, createdAt: now },
          ],
        },
        [`GET ${B}/activity*`]: { body: [{ id: 901, at: now, kind: 'task_created', taskId: 'tk2', source: 'adhoc', text: '修导出字段：订单详情页备注字段显示成英文', link: null }] },
      },
      platform: 'macos',
      width: 1200,
      height: 800,
    })
    await app.setColorScheme(scheme)
    await app.press('id:nav-history')
    await app.press('id:history-mode-activity')
    await app.press('id:activity-901')
    await app.press('id:wt-shell-sh-1')
    await app.waitUntil(() => app.shows('id:task-terminal') && !app.shows('id:terminal-status'))
    await app.waitUntil(() => app.texts().some((t) => t.includes('禁止推送到受保护分支')))
    await shot(app, `../../.superpowers/shot-task-terminal-${scheme}.png`)
    // 对话页拉出来的终端抽屉
    await app.press('id:wt-tab-tk2')
    await app.press('id:chat-dialog-terminal')
    await app.waitFor('id:terminal-drawer')
    await app.waitUntil(() => app.texts().some((t) => t.includes('禁止推送到受保护分支')))
    await shot(app, `../../.superpowers/shot-terminal-drawer-${scheme}.png`)
    await app.press('id:terminal-drawer-close')
    await app.waitUntil(() => !app.shows('id:terminal-drawer'))
    // 同一 worktree 里开新对话的草稿
    const titleW = () => app.layout('id:wt-tab-title-tk2')?.width ?? 0
    const fromMenu = async () => {
      await app.press('id:wt-tab-new')
      await app.chooseMenuItem('新对话')
    }
    for (const open of [fromMenu, () => app.keyboard.press('mod+t')]) {
      await open()
      await app.waitFor('id:new-chat-input')
      await app.wait(300)
      // 起草时原来那条的标题不能被压没，点它回到原对话
      expect(titleW()).toBeGreaterThan(0)
      await app.press('id:wt-tab-tk2')
      await app.waitUntil(() => !app.shows('id:new-chat-input'))
      await app.wait(300)
      expect(titleW()).toBeGreaterThan(0)
    }
    // 切回原对话后草稿页签还在，点它回到草稿
    expect(app.shows('id:wt-tab-draft')).toBe(true)
    await shot(app, `../../.superpowers/shot-new-chat-kept-${scheme}.png`)
    await app.press('id:wt-tab-draft')
    await app.waitFor('id:new-chat-input')
    await app.wait(300)
    await shot(app, `../../.superpowers/shot-new-chat-${scheme}.png`)
  })
}

test('dev decision worktree light', async () => {
  const app = await open('../AppHarness.tsx', { network, width: 1200, height: 800 })
  await app.keyboard.press('ctrl+0')
  // d2 和 d1 是同一个任务的两张卡片：合成一件事，先点开这件事
  await app.waitFor('text:2 项')
  await app.press('text:2 项')
  if (!app.shows('id:decision-worktree-d2')) await app.press('id:today-decision-d2')
  await app.waitFor('id:decision-worktree-d2')
  await shot(app, '../../.superpowers/shot-decision-worktree.png')
})

test('dev decision open questions light', async () => {
  const app = await open('../AppHarness.tsx', { network, width: 1200, height: 800 })
  await app.keyboard.press('ctrl+d')
  await app.press('id:today-decision-d3')
  await app.press('id:decision-open-d3-0-opt-0')
  await app.waitFor('text:还有 1 个问题没回答')
  await shot(app, '../../.superpowers/shot-decision-open-questions.png')
})

test('dev decision blocked light', async () => {
  const app = await open('../AppHarness.tsx', { network, width: 1200, height: 800 })
  await app.keyboard.press('ctrl+u')
  await app.press('id:today-decision-d4')
  await app.press('id:decision-open-d4-0-opt-2')
  await app.type('id:decision-hold-d4', '先看下老仓同类页面')
  await shot(app, '../../.superpowers/shot-decision-blocked.png')
})

test('decision timed todo light', async () => {
  const now = new Date().toISOString()
  const d = {
    id: 'd9', taskId: 't1', source: 'slack', from: '阿哲', question: '阿哲提出：门店去旧字段（m-24100018）本周末上线，后台前端下周一（12/21）发布，你同意这个发布排期吗？',
    context: '原消息：阿哲（Leo）@ 你和另一位同学说验证已通过；提议本周末发布，后台前端下周一发布，问大家是否 OK。\n我查到的：最近提交 2026-12-14「门店资料去掉旧附件下载与上传项」，已经发到 canary1-admin 测过。',
    suggestion: 'OK，后台前端下周一发布没问题，我这边提前把 m-24100018 的分支走完集成测试，周一跟着发 release/saas。',
    replyTarget: { channel: 'C1', threadTs: '1.2', permalink: 'https://example.com/p9' }, status: 'pending', answer: null, createdAt: now, answeredAt: null, workspace: null, openQuestions: [],
  }
  const app = await open('../AppHarness.tsx', { network: { ...network, [`GET ${B}/decisions*`]: { body: [d] } }, width: 1200, height: 800 })
  await app.press('id:today-decision-d9')
  await app.press('id:decision-remind-toggle-d9')
  await app.waitFor('id:decision-remind-d9')
  await shot(app, '../../.superpowers/shot-decision-remind.png')
  await app.press('id:decision-remind-at-d9')
  await app.wait(300)
  await shot(app, '../../.superpowers/shot-decision-remind-picker.png')
})

test('todo remind light', async () => {
  const now = new Date()
  const later = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 6, 10, 0).toISOString()
  const todos = [
    { id: 'td8', taskId: 't7', source: 'slack', from: '阿哲', title: '后台前端发布 m-24100018（release + saas）', detail: null, link: 'https://example.com/p9', due: null, remindAt: later, remindedAt: null, replyTarget: null, status: 'open', createdAt: now.toISOString(), doneAt: null, work: null },
    { id: 'td9', taskId: null, source: null, from: null, title: '找阿哲确认周末上线结果', detail: null, link: null, due: null, remindAt: now.toISOString(), remindedAt: now.toISOString(), replyTarget: null, status: 'open', createdAt: now.toISOString(), doneAt: null, work: null },
  ]
  const app = await open('../AppHarness.tsx', { network: { ...network, [`GET ${B}/todos*`]: { body: todos } }, width: 1200, height: 800 })
  await app.press('id:todo-td8')
  await app.waitFor('id:todo-remind-at-td8')
  await shot(app, '../../.superpowers/shot-todo-remind.png')
})

test('todo worktree light', async () => {
  const now = new Date().toISOString()
  const todo = { id: 'td7', taskId: null, source: null, from: null, title: '修导出字段的中文文案', detail: '订单详情页备注字段显示成英文', link: null, due: null, replyTarget: null, status: 'open', createdAt: now, doneAt: null, work: null }
  const app = await open('../AppHarness.tsx', { network: { ...network, [`GET ${B}/todos*`]: { body: [todo] } }, width: 1200, height: 800 })
  await app.press('id:todo-td7')
  await app.press('id:todo-worktree-td7')
  await app.press('text:＋ 新开分支… >> nth=0')
  await app.type('id:todo-branch-td7', 'feat/m-1-export-locale')
  await shot(app, '../../.superpowers/shot-todo-worktree.png')
})


test('sidebar task tree', async () => {
  const now = Date.now()
  const ago = (min: number) => new Date(now - min * 60000).toISOString()
  const base = { source: 'adhoc', objectKey: null, summary: null, result: null, error: null, sessionId: null, resumePrompt: null, trigger: null, replyTarget: null, cwd: '/', costUsd: null, startedAt: null, finishedAt: null }
  const ws = (branch: string) => ({ path: `/w/shop-admin-wt/${branch.replace('/', '-')}`, repo: 'shop-admin', repoPath: '/w/shop-admin', branch, exists: true })
  const dm = { channel: 'D1', channelName: '', isDm: true, userName: '小林', ts: '1', threadTs: null, permalink: '', text: '' }
  const side = [
    { ...base, id: 's1', prompt: '继续 m-24100024 任务中心：列表页筛选项', status: 'running', workspace: ws('feat/m-24100024-task-center'), createdAt: ago(12) },
    { ...base, id: 's2', prompt: '排查任务中心导出按钮权限', status: 'done', workspace: ws('feat/m-24100024-task-center'), createdAt: ago(60 * 26) },
    { ...base, id: 's3', prompt: '在浏览器中验证 OAuth 跳转', status: 'waiting_reply', workspace: ws('fix/oauth-authorize-sso-redirect'), createdAt: ago(60 * 70) },
    { ...base, id: 's4', prompt: '排查通行密钥需求关联的接口', status: 'failed', workspace: ws('feat/m-24100030-passkey'), createdAt: ago(60 * 24 * 7) },
    { ...base, id: 's5', prompt: '导出字段从哪来的？', status: 'done', workspace: null, trigger: dm, source: 'slack', createdAt: ago(40) },
    { ...base, id: 's6', prompt: '帮我看下这个报错', status: 'cancelled', workspace: null, createdAt: ago(60 * 5) },
    { ...base, id: 's7', prompt: '迁移商品批量变更页', status: 'done', workspace: { path: '/w/shop-console-wt/feat-m-24100021-store-screen', repo: 'shop-console', repoPath: '/w/shop-console', branch: 'feat/m-24100021-store-screen', exists: true }, createdAt: ago(30) },
  ]
  for (const scheme of ['light', 'dark'] as const) {
    const app = await open('../AppHarness.tsx', {
      network: {
        ...network,
        [`GET ${B}/tasks?sidebar=1`]: { body: side },
        [`GET ${B}/branches`]: {
          body: [
            { path: ws('feat/m-24100024-task-center').path, exists: true, branch: 'feat/m-24100024-task-center', upstream: 'origin/feat/m-24100024-task-center', ahead: 2, behind: 0, dirty: 5, lastCommitAt: null, lastSubject: null, mr: { iid: 1432, state: 'opened', draft: false, title: 't', url: 'https://gitlab/x', targetBranch: 'master', hasConflicts: false } },
            { path: ws('fix/oauth-authorize-sso-redirect').path, exists: true, branch: 'fix/oauth-authorize-sso-redirect', upstream: null, ahead: null, behind: null, dirty: 0, lastCommitAt: null, lastSubject: null },
            { path: ws('feat/m-24100030-passkey').path, exists: true, branch: 'feat/m-24100030-passkey', upstream: 'origin/feat/m-24100030-passkey', ahead: 0, behind: 0, dirty: 0, lastCommitAt: null, lastSubject: null, mr: { iid: 1418, state: 'merged', draft: false, title: 't', url: 'https://gitlab/x', targetBranch: 'master', hasConflicts: false } },
          ],
        },
      },
      platform: 'macos',
      colorScheme: scheme,
      width: 1200,
      height: 720,
    })
    await app.waitFor('id:side-group-/w/shop-admin-wt/feat-m-24100024-task-center')
    await shot(app, `../../.superpowers/shot-sidebar-tree-${scheme}.png`)
    await app.press('id:side-title-/w/shop-admin-wt/feat-m-24100024-task-center')
    await app.waitFor('id:wt-tab-s2')
    await app.hover('id:wt-tab-s2')
    await shot(app, `../../.superpowers/shot-worktree-tabs-${scheme}.png`)
  }
})

test('task chat light', async () => {
  const now = new Date().toISOString()
  const task = { id: 'tk3', source: 'adhoc', objectKey: null, prompt: '修导出字段：订单详情页备注字段显示成英文', status: 'running', summary: null, result: null, error: null, sessionId: 's', resumePrompt: null, trigger: null, cwd: '/Users/me/code/fe', workspace: null, costUsd: null, createdAt: now, startedAt: now, finishedAt: null }
  const msgs = [
    { type: 'user', message: { content: '修导出字段：订单详情页备注字段显示成英文' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: '先找一下这个字段在哪里渲染。' }, { type: 'tool_use', name: 'Bash', input: { command: 'git grep -n anti_social packages/' } }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/Users/me/code/fe/packages/kyc/detail.tsx' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: '找到了，原因是 `ANTI_SOCIAL` 枚举没走 `t()`：\n\n1. `detail.tsx` 第 88 行直接渲染了枚举值\n2. locale 里缺 **zh-HK** 的词条\n\n要我两处一起改吗？' }] } },
    { type: 'user', message: { content: '一起改，顺便补单测' } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Edit', input: { file_path: '/Users/me/code/fe/packages/kyc/detail.tsx' } }] } },
  ]
  const app = await open('../AppHarness.tsx', {
    network: {
      ...network,
      [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: { body: [task] },
      [`GET ${B}/tasks/tk3`]: { body: { task, actions: [], transcriptTotal: msgs.length, terminal: { alive: true } } },
      [`GET ${B}/tasks/tk3/transcript*`]: { body: { total: msgs.length, entries: msgs.map((message, seq) => ({ seq, at: now, message })) } },
      [`GET ${B}/terminals?task=tk3`]: { body: [] },
      [`GET ${B}/activity*`]: { body: [{ id: 903, at: now, kind: 'task_created', taskId: 'tk3', source: 'adhoc', text: task.prompt, link: null }] },
    },
    width: 1200,
    height: 800,
  })
  await app.press('id:nav-history')
  await app.press('id:history-mode-activity')
  await app.press('id:activity-903')
  await app.waitFor('text:一起改，顺便补单测')
  await shot(app, '../../.superpowers/shot-task-chat-light.png')
})

test('task chat confirm light', async () => {
  const now = new Date().toISOString()
  const pendingConfirm = { tool: 'mcp__plugin_slack_slack__slack_send_message', toolUseId: 'u1', reason: '要用你的身份在 Slack 发消息（不是 reply_slack 回当前会话），确认后才会发出', detail: 'channel_id: U07ABCDEF\nmessage: 你好，门店营业时间这个需求，能发一下服务端的技术文档吗？', edit: { field: 'message', value: 'Hi，小夏\n门店营业时间这个需求，能发一下服务端的技术文档吗？\n\n1. 接口路径\n2. 字段说明', rest: 'channel_id: U07ABCDEF' }, at: now }
  const task = { id: 'tk3', source: 'adhoc', objectKey: null, prompt: '先跟服务端要技术文档', status: 'running', summary: null, result: null, error: null, sessionId: 's', resumePrompt: null, trigger: null, cwd: '/Users/me/code/fe', workspace: null, costUsd: null, createdAt: now, startedAt: now, finishedAt: null, pendingConfirm }
  const msgs = [
    { type: 'user', message: { content: '先跟服务端要技术文档' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: '我先查她在 Slack 上的账号，然后私信要技术文档。' }] } },
  ]
  const app = await open('../AppHarness.tsx', {
    network: {
      ...network,
      [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: { body: [task] },
      [`GET ${B}/tasks/tk3`]: { body: { task, actions: [], transcriptTotal: msgs.length, terminal: { alive: true } } },
      [`GET ${B}/tasks/tk3/transcript*`]: { body: { total: msgs.length, entries: msgs.map((message, seq) => ({ seq, at: now, message })) } },
      [`GET ${B}/terminals?task=tk3`]: { body: [] },
      [`GET ${B}/activity*`]: { body: [{ id: 903, at: now, kind: 'task_created', taskId: 'tk3', source: 'adhoc', text: task.prompt, link: null }] },
    },
    width: 1200,
    height: 800,
  })
  await app.press('id:nav-history')
  await app.press('id:history-mode-activity')
  await app.press('id:activity-903')
  await app.waitFor('id:chat-confirm-edit')
  await shot(app, '../../.superpowers/shot-task-chat-confirm-light.png')
  await app.type('id:chat-confirm-edit', '，谢谢')
  await app.waitFor('id:chat-confirm-reset')
  await shot(app, '../../.superpowers/shot-task-chat-confirm-edited-light.png')
})

test('task chat terminal dialog light', async () => {
  const now = new Date().toISOString()
  const terminalDialog = { from: 'opsdesk', text: '即将修改菜单组 crm 的 HK canary 上的 节点 ops_task，写入线上环境：HK prod（写入 HK / prod）。\n开发中的功能只发 canary。确认今天就是发布日、确实要写入线上，再勾选下面这项。\n❯ 今天就是发布日，确认写入线上 *: not set\nThis field is required\nAccept', at: now }
  const task = { id: 'tk4', source: 'adhoc', objectKey: null, prompt: 'CRM 任务中心 6 条缺陷', status: 'waiting_you', summary: null, result: null, error: null, sessionId: 's', resumePrompt: null, trigger: null, cwd: '/Users/me/code/fe', workspace: null, costUsd: null, createdAt: now, startedAt: now, finishedAt: now, terminalDialog }
  const msgs = [
    { type: 'user', message: { content: '这几个缺陷一起处理' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: '24100031「重新发起」已推到 In Testing。还需要你做：把这个权限挂到「运营工作台」节点上，然后发布 HK canary。' }] } },
  ]
  const app = await open('../AppHarness.tsx', {
    network: {
      ...network,
      [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: { body: [task] },
      [`GET ${B}/tasks/tk4`]: { body: { task, actions: [], transcriptTotal: msgs.length, terminal: { alive: true } } },
      [`GET ${B}/tasks/tk4/transcript*`]: { body: { total: msgs.length, entries: msgs.map((message, seq) => ({ seq, at: now, message })) } },
      [`GET ${B}/terminals?task=tk4`]: { body: [] },
      [`GET ${B}/activity*`]: { body: [{ id: 904, at: now, kind: 'task_created', taskId: 'tk4', source: 'adhoc', text: task.prompt, link: null }] },
    },
    width: 1200,
    height: 800,
  })
  await app.press('id:nav-history')
  await app.press('id:history-mode-activity')
  await app.press('id:activity-904')
  await app.waitFor('id:chat-dialog')
  await shot(app, '../../.superpowers/shot-task-chat-dialog-light.png')
})

test('task chat MCP form light', async () => {
  const now = new Date().toISOString()
  const pendingConfirm = {
    tool: 'opsdesk', toolUseId: 'form-1', reason: 'MCP「opsdesk」要你确认后才会继续', at: now,
    detail: '即将修改菜单组 crm 的 HK canary 上的 节点 ops_task，写入线上环境：HK prod（写入 HK / prod）。\n开发中的功能只发 canary。确认今天就是发布日、确实要写入线上，再勾选下面这项。',
    form: { from: 'opsdesk', fields: [{ name: 'confirm', label: '今天就是发布日，确认写入线上', description: null, required: true, type: 'boolean', default: null }] },
  }
  const task = { id: 'tk5', source: 'adhoc', objectKey: null, prompt: 'CRM 任务中心 6 条缺陷', status: 'running', summary: null, result: null, error: null, sessionId: 's', resumePrompt: null, trigger: null, cwd: '/Users/me/code/fe', workspace: null, costUsd: null, createdAt: now, startedAt: now, finishedAt: null, pendingConfirm }
  const msgs = [
    { type: 'user', message: { content: '把权限挂到 运营工作台节点上' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: '现在更新节点。' }] } },
  ]
  const app = await open('../AppHarness.tsx', {
    network: {
      ...network,
      [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: { body: [task] },
      [`GET ${B}/tasks/tk5`]: { body: { task, actions: [], transcriptTotal: msgs.length, terminal: { alive: true } } },
      [`GET ${B}/tasks/tk5/transcript*`]: { body: { total: msgs.length, entries: msgs.map((message, seq) => ({ seq, at: now, message })) } },
      [`GET ${B}/terminals?task=tk5`]: { body: [] },
      [`GET ${B}/activity*`]: { body: [{ id: 905, at: now, kind: 'task_created', taskId: 'tk5', source: 'adhoc', text: task.prompt, link: null }] },
    },
    width: 1200,
    height: 800,
  })
  await app.press('id:nav-history')
  await app.press('id:history-mode-activity')
  await app.press('id:activity-905')
  await app.waitFor('id:chat-form')
  await shot(app, '../../.superpowers/shot-task-chat-form-light.png')
  await app.press('id:chat-form-confirm-true')
  await shot(app, '../../.superpowers/shot-task-chat-form-picked-light.png')
})

for (const scheme of ['light', 'dark'] as const) {
  test(`task changes ${scheme}`, async () => {
    const now = new Date().toISOString()
    const path = '/Users/me/code/shop-admin-wt/m-24100004-shop-import'
    const ws = { path, repo: 'shop-admin', repoPath: '/Users/me/code/shop-admin', branch: 'feat/m-24100004-shop-import', exists: true }
    const task = { id: 'tk3', source: 'adhoc', objectKey: null, prompt: '开发 m-24100004 商家批量导入', status: 'done', summary: null, result: null, error: null, sessionId: 's', resumePrompt: null, trigger: null, cwd: path, workspace: ws, costUsd: 2.1, createdAt: now, startedAt: now, finishedAt: now }
    const changes = [
      { file: 'apps/admin-next/src/pages/shop-import/index.tsx', oldFile: null, status: 'M', staged: false, additions: 86, deletions: 17 },
      { file: 'apps/admin-next/src/pages/shop-import/columns.tsx', oldFile: null, status: 'U', staged: false, additions: 66, deletions: 0 },
      { file: 'apps/admin-next/src/services/corp.ts', oldFile: 'apps/admin-next/src/services/company.ts', status: 'R', staged: true, additions: 3, deletions: 1 },
      { file: 'packages/share/locales/zh-CN.json', oldFile: null, status: 'M', staged: false, additions: 4, deletions: 0 },
      { file: 'README.md', oldFile: null, status: 'D', staged: false, additions: 0, deletions: 12 },
    ]
    const patch = [
      'diff --git a/apps/admin-next/src/pages/shop-import/index.tsx b/apps/admin-next/src/pages/shop-import/index.tsx',
      '--- a/apps/admin-next/src/pages/shop-import/index.tsx',
      '+++ b/apps/admin-next/src/pages/shop-import/index.tsx',
      '@@ -1,8 +1,9 @@',
      " import { QueryTable } from '@share/components'",
      "-import { columns } from './old-columns'",
      "+import { columns } from './columns'",
      "+import { ImportButton } from './import-button'",
      ' ',
      ' export default function CorpImport() {',
      '   return (',
      '-    <QueryTable templateId="corp_import" columns={columns} />',
      '+    <QueryTable templateId="corp_import" columns={columns} toolbar={<ImportButton />} />',
      '   )',
      ' }',
      '',
    ].join('\n')
    const app = await open('../AppHarness.tsx', {
      network: {
        ...network,
        [`GET ${B}/tasks?sidebar=1`]: { body: [task] },
        [`GET ${B}/tasks/tk3`]: { body: { task, actions: [], transcriptTotal: 0 } },
        [`GET ${B}/tasks/tk3/transcript*`]: { body: { total: 0, entries: [] } },
        [`GET ${B}/branches`]: { body: [{ path, exists: true, branch: ws.branch, upstream: `origin/${ws.branch}`, ahead: 1, behind: 0, dirty: 5, lastCommitAt: null, lastSubject: null }] },
        [`GET ${B}/changes?*`]: { body: changes },
        [`GET ${B}/changes/committed*`]: { body: { base: 'origin/master', mergeBase: 'abc1234', commits: 1, files: [changes[2], changes[3]] } },
        [`GET ${B}/changes/diff*`]: { body: { file: changes[0].file, diff: patch, binary: false, truncated: false } },
      },
      colorScheme: scheme,
      platform: 'macos',
      width: 1200,
      height: 760,
    })
    await app.hover(`id:side-group-${path}`)
    await app.waitFor(`id:side-changes-${path}`)
    await app.press(`id:side-changes-${path}`)
    await app.waitFor(`id:change-${changes[0].file}`)
    await shot(app, `../../.superpowers/shot-task-git-panel-${scheme}.png`)
    await app.press(`id:change-${changes[0].file}`)
    await app.waitFor('id:diff-view')
    await shot(app, `../../.superpowers/shot-task-changes-${scheme}.png`)
    await app.press('id:wt-tab-tk3')
    await app.press('id:git-panel-close')
    await app.waitFor('id:git-panel-open')
    await shot(app, `../../.superpowers/shot-task-git-collapsed-${scheme}.png`)
  })
}

for (const scheme of ['light', 'dark'] as const) {
  test(`settings ${scheme}`, async () => {
    const app = await open('../AppHarness.tsx', { network, colorScheme: scheme, width: 1200, height: 800 })
    await app.press('id:nav-settings')
    await app.press('id:palette-paper')
    await app.waitFor('id:settings')
    await shot(app, `../../.superpowers/shot-settings-${scheme}.png`)
  })
}

test('login banner light', async () => {
  const st = network[`GET ${B}/state`].body
  const app = await open('../AppHarness.tsx', {
    network: { ...network, [`GET ${B}/state`]: { body: { ...st, meegle: { status: 'off', detail: 'meegle 未登录', login: 'meegle auth login' }, calendar: { status: 'off', detail: 'gws 未登录', login: 'gws auth login -s calendar --readonly' } } } },
    width: 1200,
    height: 700,
  })
  await app.waitFor('id:login-banner-meegle')
  await shot(app, '../../.superpowers/shot-login-banner.png')
})
