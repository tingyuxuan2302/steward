// 对外介绍用的客户端截图。数据全是虚构的（一个叫 Acme 的小电商团队），不要往里放真实人名、需求和仓库。
// 重新生成：cd packages/app && nsh test promo/shots.test.tsx --target macos --headless
import { open, test } from 'nsh/test'
import type { App, StubResponse } from 'nsh/test'

const OUT = '../../docs/intro/images'
/** headless 没有真实平台作画：截图会被拒，此时只当渲染冒烟。 */
async function shot(app: App, name: string): Promise<void> {
  await app.wait(400)
  const bad = app.texts().filter((t) => /加载失败|加载对话失败|no response/.test(t))
  if (bad.length) throw new Error(`页面上有报错：${bad.join(' / ')}`)
  try {
    await app.screenshot(`${OUT}/${name}.png`)
  } catch (e) {
    if (!String((e as Error).message).includes('real platform')) throw e
  }
}

const B = 'http://127.0.0.1:47615/api'
const NOW = new Date(2026, 11, 22, 10, 20)
/** 相对「现在」的分钟数 → ISO */
const at = (min: number) => new Date(NOW.getTime() + min * 60_000).toISOString()
const HOME = '/Users/me/code'
const story = (id: string) => `https://project.example.com/acme/story/detail/${id}`

const wt = (repo: string, dir: string, branch: string, exists = true) => ({ path: `${HOME}/${repo}-wt/${dir}`, repo, repoPath: `${HOME}/${repo}`, branch, exists })
const EXPORT = '1024001'
const COUPON = '1024002'
const REFUND = '1024003'
const DETAIL = '1023988'
const W_EXPORT = wt('shop-admin', 'm-1024001-order-export', 'feat/m-1024001-order-export')
const W_COUPON = wt('shop-admin', 'm-1024002-coupon-batch', 'feat/m-1024002-coupon-batch', false)
const W_REFUND = wt('shop-admin', 'm-1024003-refund-board', 'feat/m-1024003-refund-board')
const W_DETAIL = wt('shop-web', 'm-1023988-product-page', 'feat/m-1023988-product-page')
const W_CART = wt('shop-web', 'fix-cart-badge', 'fix/cart-badge')

const dm = (userName: string, channel: string, channelName = '私信', isDm = true) => ({
  kind: 'slack', channel, channelName, isDm, ts: '1', replyThreadTs: null, permalink: 'https://acme.slack.example/p1', userId: `U${channel}`, userName, playbookId: 'slack-code-qa', model: null,
})
const task = (id: string, o: Record<string, unknown>) => ({
  id, source: 'adhoc', objectKey: null, prompt: '', status: 'done', summary: null, result: null, error: null, sessionId: `s-${id}`, resumePrompt: null, trigger: null, replyTarget: null,
  cwd: HOME, workspace: null, model: 'claude-opus-5-6', contextTokens: 64_000, costUsd: null, createdAt: at(-60), startedAt: at(-60), finishedAt: null, reviewedAt: at(-1), dismissedAt: null, ...o,
})
const inWt = (w: ReturnType<typeof wt>, id?: string) => ({ workspace: w, cwd: w.path, ...(id ? { objectKey: `meegle:${id}` } : {}) })

const tExport = task('export', { ...inWt(W_EXPORT, EXPORT), prompt: '订单导出支持自定义列', status: 'running', createdAt: at(-95) })
const tExportSide = task('export-side', { ...inWt(W_EXPORT), side: true, prompt: '金额列为什么是分不是元', createdAt: at(-40), summary: '接口统一返回分，前端展示时换算' })
const tCoupon = task('coupon', { cwd: `${HOME}/shop-admin`, objectKey: `meegle:${COUPON}`, prompt: `开发 ${story(COUPON)}`, status: 'waiting_decision', createdAt: at(-30) })
const tRefund = task('refund', { ...inWt(W_REFUND, REFUND), prompt: '退款原因统计看板', status: 'waiting_reply', waitingFor: '阿哲：退款原因的枚举值清单', createdAt: at(-200) })
const tDetail = task('detail', { ...inWt(W_DETAIL, DETAIL), prompt: '商品详情页改版', createdAt: at(-60 * 26) })
const tCart = task('cart', { ...inWt(W_CART), prompt: '购物车角标数量不刷新', createdAt: at(-150), finishedAt: at(-55), reviewedAt: null, summary: '根因是登出后没清缓存；已修并补了回归测试' })
const tReport = task('report', { prompt: '把上周线上报错整理成 Top 10，标出谁该看', createdAt: at(-80), finishedAt: at(-48), reviewedAt: null, summary: '共 214 条，前 3 类占 71%，都集中在结算页' })
const tAsk = task('ask', { source: 'slack', objectKey: 'slack:D1', prompt: '小林：订单导出周四能上吗', status: 'waiting_decision', trigger: dm('小林', 'D1'), createdAt: at(-12) })
const tSlack = task('slack-run', { source: 'slack', objectKey: 'slack:D7', prompt: '回复 @Mia：优惠券叠加规则在哪判断', status: 'running', trigger: dm('Mia', 'D7'), createdAt: at(-1) })
const sidebar = [tExport, tExportSide, tCoupon, tRefund, tDetail, tCart]
const active = [tExport, tRefund, tSlack]
const all = [...sidebar, tReport, tAsk, tSlack]

const PLAN = [
  '## 方案',
  '1. 列表页加「批量发放」入口，复用现有的人群选择器',
  '2. 发放走异步任务，页面轮询进度，失败的可以单独重试',
  '3. 补 `coupon.batch` 权限点，没有权限时不显示入口',
  '',
  '## 不做',
  '- 不改单张发放的老流程',
].join('\n')
const decisions = [
  {
    id: 'd-ask', taskId: 'ask', source: 'slack', from: '小林', question: '要不要答应小林：订单导出周四上线？',
    context: '小林在私信里问：订单导出这周四能上吗？运营那边等着用。\n\n我查到的：\n· 需求排期写的是周五（12/25）提测，还没到上线那一步\n· 分支 feat/m-1024001-order-export 主流程已完成，自定义列还在做\n· 这属于承诺排期，我不替你答应',
    suggestion: '周四有点赶，自定义列还在做。周五提测，顺利的话下周一上，运营急用的话我可以先把固定列的版本给他们', workspace: null, openQuestions: [],
    replyTarget: { channel: 'D1', threadTs: null, permalink: 'https://acme.slack.example/p1' }, status: 'pending', answer: null, createdAt: at(-9), answeredAt: null,
  },
  {
    id: 'd-coupon', taskId: 'coupon', source: 'adhoc', from: null, question: '在 feat/m-1024002-coupon-batch 开发优惠券批量发放？',
    context: '读完了需求和接口文档：后端 3 个接口都已就绪。预计改 6 个文件，新增 2 个。', suggestion: PLAN, workspace: W_COUPON, replyTarget: null, status: 'pending', answer: null, createdAt: at(-8), answeredAt: null,
    openQuestions: [
      { question: '一次最多发多少人？文档没写上限', options: ['5000，超过提示分批（推荐）', '不限制'] },
      { question: '部分失败时怎么展示？', options: ['页面内列出失败名单（推荐）', '只给失败数，名单走导出'] },
    ],
  },
]
const todo = (id: string, title: string, o: Record<string, unknown> = {}) => ({ id, taskId: null, source: null, from: null, title, detail: null, link: null, due: null, remindAt: null, remindedAt: null, replyTarget: null, work: null, status: 'open', createdAt: at(-300), doneAt: null, ...o })
const todos = [
  todo('td-gray', '看一眼商品详情页的灰度数据，没问题就全量', { remindAt: at(-5), remindedAt: at(-5) }),
  todo('td-copy', '给设计确认空状态文案', { source: 'slack', from: '老周', due: '2026-12-22' }),
]
const event = (id: string, title: string, s: number, e: number, o: Record<string, unknown> = {}) => ({ id, calendarId: 'primary', title, start: at(s), end: at(e), allDay: false, location: null, meetUrl: 'https://meet.example.com/x', htmlLink: null, response: 'accepted', ...o })
const calendar = [
  event('e1', '每日站会', -5, 10),
  event('e2', '需求评审：会员积分', 220, 280, { location: '3F 会议室', response: 'needsAction' }),
]
const meegle = (id: string, kind: string, title: string, o: Record<string, unknown> = {}) => ({ id, kind, title, url: story(id), tag: null, due: null, start: null, detail: null, ...o })
const bug = (id: string, title: string, tag: string, s: { id: string; name: string }, o: Record<string, unknown> = {}) => meegle(id, 'bug', title, { tag, story: s, system: 'new', ...o })
const S_EXPORT = { id: EXPORT, name: '订单导出支持自定义列' }
const S_DETAIL = { id: DETAIL, name: '商品详情页改版' }
const items = [
  meegle(EXPORT, 'untested', S_EXPORT.name, { tag: '开发中', start: '2026-12-21', due: '2026-12-25', detail: '前端排期 12-21 ~ 12-25 · 节点进行中', work: { taskId: 'export', status: 'running' } }),
  meegle(COUPON, 'untested', '优惠券批量发放', { tag: '开发中', start: '2026-12-22', due: '2026-12-29', detail: '前端排期 12-22 ~ 12-29 · 节点进行中', work: { taskId: 'coupon', status: 'waiting_decision' } }),
  meegle(REFUND, 'untested', '退款原因统计看板', { tag: '开发中', start: '2026-12-18', due: '2026-12-24', detail: '前端排期 12-18 ~ 12-24 · 节点进行中', work: { taskId: 'refund', status: 'waiting_reply' } }),
  meegle('1024010', 'unscheduled', '会员积分兑换', { tag: '设计中', detail: '服务端排期 12-24 ~ 12-30' }),
  bug('1025001', '商品图切换后，缩略图高亮没跟着变', 'P1', S_DETAIL),
  bug('1025002', '规格选择弹窗在窄屏下按钮被遮住', 'P2', S_DETAIL),
  bug('1025003', '售罄商品仍然显示「加入购物车」', 'P1', S_DETAIL),
  bug('1025004', '导出文件名里的日期用了 UTC 时间', 'P2', S_EXPORT),
]
const branch = (w: ReturnType<typeof wt>, o: Record<string, unknown> = {}) => ({ path: w.path, repo: w.repo, exists: true, branch: w.branch, upstream: `origin/${w.branch}`, ahead: 0, behind: 0, dirty: 0, lastCommitAt: at(-60), lastSubject: null, mr: null, ...o })
const mr = (iid: number, state: string) => ({ iid, state, draft: false, title: '', url: 'https://git.example.com/mr', targetBranch: 'main', hasConflicts: false })
const branches = [
  branch(W_EXPORT, { dirty: 4 }),
  branch(W_REFUND, { mr: mr(212, 'opened') }),
  branch(W_DETAIL, { mr: mr(207, 'merged') }),
  branch(W_CART, { dirty: 2 }),
]
const act = (id: number, min: number, kind: string, taskId: string | null, text: string, source: string | null = 'adhoc', link: string | null = null) => ({ id, at: at(min), kind, taskId, source, text, link })
const activity = [
  act(20, -1, 'task_created', 'slack-run', 'Mia：优惠券叠加规则在哪判断', 'slack'),
  act(19, -8, 'decision_requested', 'coupon', '在 feat/m-1024002-coupon-batch 开发优惠券批量发放？'),
  act(18, -9, 'decision_requested', 'ask', '要不要答应小林：订单导出周四上线？', 'slack'),
  act(17, -21, 'blocked', 'export', 'Bash: git push origin HEAD:main（已拦截：禁止推送到受保护分支 main）'),
  act(16, -48, 'task_done', 'report', '上周线上报错 Top 10：共 214 条，前 3 类占 71%'),
  act(15, -55, 'task_done', 'cart', '购物车角标：登出后没清缓存，已修并补回归测试'),
  act(14, -56, 'action', 'cart', 'Bash: git push -u origin fix/cart-badge'),
  act(13, -70, 'task_waiting', 'refund', '在等阿哲：退款原因的枚举值清单'),
  act(12, -71, 'action', 'refund', 'reply_slack: 退款原因的枚举值能给一份吗，看板要按它分组', 'adhoc', 'https://acme.slack.example/p2'),
  act(11, -80, 'task_created', 'report', '把上周线上报错整理成 Top 10，标出谁该看'),
  act(10, -88, 'decision_answered', 'export', '已确认：在 feat/m-1024001-order-export 开发'),
  act(9, -95, 'task_created', 'export', '订单导出支持自定义列'),
  act(8, -110, 'action', 'slack-run', 'reply_slack: 看了下，运费是在 calcShipping 里按重量算的，满 99 免运费也在这', 'slack', 'https://acme.slack.example/p3'),
  act(7, -112, 'task_created', 'slack-run', '阿哲：运费规则前端在哪算的', 'slack'),
]

const msg = {
  user: (text: string) => ({ type: 'user', message: { content: text } }),
  ai: (text: string, ...tools: [string, Record<string, unknown>][]) => ({ type: 'assistant', message: { content: [{ type: 'text', text }, ...tools.map(([name, input]) => ({ type: 'tool_use', name, input }))] } }),
}
const chat = [
  msg.user('按计划开发，做完在页面上自己走查一遍'),
  msg.ai('先看现在的导出是怎么拼列的。', ['Grep', { pattern: 'exportColumns' }], ['Read', { file_path: 'src/pages/orders/export.ts' }], ['Edit', { file_path: 'src/pages/orders/export.ts' }], ['Bash', { command: 'npm test -- order-export' }]),
  msg.ai('15 个测试通过，页面走查结果：\n\n| 场景 | 结果 |\n|---|---|\n| 默认列导出 | 通过 |\n| 一列都不选 | **按钮没禁用，已修** |\n\n还有一处要你定：列的选择要不要记住？需求里没提。'),
  msg.user('记住，按账号存'),
  msg.ai('好，存到用户偏好接口里，换设备也在。', ['Edit', { file_path: 'src/pages/orders/use-export-columns.ts' }], ['Edit', { file_path: 'src/services/preference.ts' }]),
]
const changes = [
  { file: 'src/pages/orders/export.ts', oldFile: null, status: 'M', staged: false, additions: 6, deletions: 3 },
  { file: 'src/pages/orders/use-export-columns.ts', oldFile: null, status: 'U', staged: false, additions: 58, deletions: 0 },
  { file: 'src/pages/orders/export.test.ts', oldFile: null, status: 'M', staged: false, additions: 47, deletions: 2 },
  { file: 'src/services/preference.ts', oldFile: null, status: 'M', staged: false, additions: 9, deletions: 0 },
]
const patch = `diff --git a/src/pages/orders/export.ts b/src/pages/orders/export.ts
--- a/src/pages/orders/export.ts
+++ b/src/pages/orders/export.ts
@@ -12,7 +12,10 @@
 import { toCsv } from '../../lib/csv'
-import { DEFAULT_COLUMNS } from './columns'
+import { ALL_COLUMNS, type ColumnKey } from './columns'
 
-export async function exportOrders(query: OrderQuery) {
+export async function exportOrders(query: OrderQuery, picked: ColumnKey[]) {
+  if (picked.length === 0) throw new Error('至少选一列')
   const rows = await fetchAllOrders(query)
-  return toCsv(rows, DEFAULT_COLUMNS)
+  // 按用户拖出来的顺序导出，不按定义顺序
+  const columns = picked.map((key) => ALL_COLUMNS[key])
+  return toCsv(rows, columns)
 }
`

const network: Record<string, StubResponse> = {
  [`GET ${B}/state`]: {
    body: {
      paused: false, running: 2, queued: 0, decisions: 2, slack: { status: 'ok', detail: 'acme' }, calendar: { status: 'ok', detail: null }, meegle: { status: 'ok', detail: null }, defaultModel: 'claude-opus-5-6', version: '0.1.0',
      usage: { fiveHour: { percent: 34, resetsAt: at(130) }, sevenDay: { percent: 41, resetsAt: at(60 * 70) }, models: [], fetchedAt: at(-1), error: null },
      weeklyReport: { enabled: true, week: '2026-12-21', autoAt: new Date(2026, 11, 25, 18, 0).toISOString(), task: null },
      stories: { [EXPORT]: { title: S_EXPORT.name, doneAt: null }, [COUPON]: { title: '优惠券批量发放', doneAt: null }, [REFUND]: { title: '退款原因统计看板', doneAt: null }, [DETAIL]: { title: S_DETAIL.name, doneAt: null } },
    },
  },
  [`GET ${B}/decisions?status=pending`]: { body: decisions },
  [`GET ${B}/decisions?task=*`]: { body: [] },
  [`GET ${B}/activity*`]: { body: activity },
  [`GET ${B}/todos*`]: { body: todos },
  [`GET ${B}/tasks?status*`]: { body: active },
  [`GET ${B}/tasks?sidebar=1`]: { body: sidebar },
  [`GET ${B}/tasks?unreviewed=1`]: { body: [tCart, tReport] },
  [`GET ${B}/tasks?limit=*`]: { body: all },
  [`GET ${B}/calendar`]: { body: calendar },
  [`GET ${B}/meegle`]: { body: items },
  [`GET ${B}/branches`]: { body: branches },
  [`GET ${B}/worktrees`]: { body: [W_EXPORT, W_REFUND, W_DETAIL, W_CART].map((w) => ({ repo: w.repo, repoPath: w.repoPath, path: w.path, branch: w.branch, main: false, meegleId: null, lastCommitAt: at(-60), lastSubject: null, dirty: 0 })) },
  [`GET ${B}/skills*`]: { body: [] },
  [`GET ${B}/changes/committed*`]: { body: { base: 'origin/main', mergeBase: 'abc', commits: 0, files: [] } },
  [`GET ${B}/changes?*`]: { body: changes },
  [`GET ${B}/changes/diff*`]: { body: { file: changes[0].file, diff: patch, binary: false, truncated: false } },
  [`GET ${B}/terminals*`]: { body: [{ id: 'export', kind: 'claude', taskId: 'export', cwd: W_EXPORT.path, title: 'claude', alive: true, createdAt: at(-95) }] },
  ...Object.fromEntries(all.flatMap((t) => {
    const msgs = t.id === 'export' ? chat : []
    return [
      [`GET ${B}/tasks/${t.id}`, { body: { task: t, actions: [], transcriptTotal: msgs.length, terminal: t.id === 'export' ? { alive: true } : null } }],
      [`GET ${B}/tasks/${t.id}/transcript*`, { body: { total: msgs.length, entries: msgs.map((message, seq) => ({ seq, at: at(-90 + seq * 10), message })) } }],
    ]
  })),
}
const start = (colorScheme: 'light' | 'dark' = 'light', over: Record<string, StubResponse> = {}, uiScale = 1) =>
  open('./PromoHarness.tsx', { network: { ...network, ...over }, colorScheme, platform: 'macos', clock: { time: NOW }, uiScale, width: 1280, height: 830 })
/** 今日页分区多：缩一点，并去掉缺陷和漏排期（07 里单独展示），让每个分区都露出来 */
const startToday = () => start('light', { [`GET ${B}/meegle`]: { body: items.filter((i) => i.kind === 'untested') } }, 0.8)

test('01 今日', async () => {
  const app = await startToday()
  await app.waitFor('id:today-handle')
  await shot(app, '01-today')
})

test('02 要你拍板：回复', async () => {
  const app = await startToday()
  await app.press('id:today-decision-d-ask')
  await app.waitFor('id:decision-send-d-ask')
  await shot(app, '02-decision')
})

test('03 开发前确认方案', async () => {
  const app = await startToday()
  await app.press('text:/^要你回话：在 feat/')
  if (!app.shows('id:decision-text-d-coupon')) await app.press('id:today-decision-d-coupon')
  await app.press('id:decision-open-d-coupon-0-opt-0')
  await shot(app, '03-plan')
})

test('04 对话', async () => {
  const app = await start()
  await app.press(`id:side-group-${W_EXPORT.path}`)
  await app.waitFor('text:/换设备也在/')
  await app.hover('id:chat-input') // 移开鼠标，收起侧边栏的悬停卡片
  await app.wait(600)
  await shot(app, '04-chat')
})

test('05 护栏', async () => {
  // 终端画面要它弹了框等你时才拉得出来
  const t = { ...tExport, terminalDialog: { from: null, text: '要继续吗？', at: at(-1) } }
  const app = await start('dark', {
    [`GET ${B}/tasks?status*`]: { body: [t, tRefund, tSlack] },
    [`GET ${B}/tasks?sidebar=1`]: { body: sidebar.map((x) => (x.id === t.id ? t : x)) },
    [`GET ${B}/tasks/export`]: { body: { task: t, actions: [], transcriptTotal: chat.length, terminal: { alive: true } } },
  })
  await app.press(`id:side-group-${W_EXPORT.path}`)
  await app.press('id:chat-dialog-terminal')
  await app.waitUntil(() => app.texts().some((t) => t.includes('禁止推送到受保护分支')))
  await shot(app, '05-guard')
})

test('06 改动', async () => {
  const app = await start()
  await app.press(`id:side-group-${W_EXPORT.path}`)
  await app.waitFor(`id:change-${changes[0].file}`)
  await app.press(`id:change-${changes[0].file}`)
  await app.waitFor('id:diff-view')
  await shot(app, '06-changes')
})

test('07 需求与缺陷', async () => {
  const app = await start()
  await app.press('id:nav-meegle')
  await app.waitFor('id:meegle-bugs')
  await shot(app, '07-stories')
})

test('08 流水', async () => {
  const app = await start()
  await app.press('id:nav-history')
  await app.press('id:history-mode-activity')
  await app.waitFor('id:activity-17')
  await shot(app, '08-activity')
})
