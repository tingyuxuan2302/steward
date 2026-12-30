// app.test.tsx 的入口：token 直接给，WebSocket 换成假连接；ctrl+<n> 往推送流里塞一帧（headless 推不了真 WS）。
import { keymap, mount } from 'nsh'
import type { ClientMessage, StreamMessage } from '../protocol/src/index'
import { Root } from './app/Root'
import { restoreUserAvatar } from './app/avatar'
import { startApp } from './app/boot'
import type { StreamConn } from './app/net/stream'

/** 每条连接自己一个队列：主推送流、任务终端各开一条，像 agentd 那样广播给所有连接 */
interface FakeConn {
  queue: string[]
  wake: ((v: string | null) => void) | null
}
const conns: FakeConn[] = []
void restoreUserAvatar()
const deliver = (c: FakeConn, s: string) => {
  if (c.wake) {
    const w = c.wake
    c.wake = null
    w(s)
  } else c.queue.push(s)
}
const push = (m: StreamMessage) => {
  const s = JSON.stringify(m)
  for (const c of conns) deliver(c, s)
}

/** 假终端：t1 在线，订阅时回放一段输出；打进去的字原样回显（真 claude 也会回显） */
const REPLAY = [
  '\x1b[38;5;174m╭───────────────────────────────────────────╮\x1b[0m',
  '\x1b[38;5;174m│\x1b[0m ✻ Welcome to \x1b[1mClaude Code\x1b[0m                    \x1b[38;5;174m│\x1b[0m',
  '\x1b[38;5;174m╰───────────────────────────────────────────╯\x1b[0m',
  '',
  '\x1b[2m> 修导出字段：订单详情页备注字段显示成英文\x1b[0m',
  '',
  '\x1b[32m●\x1b[0m 正在看导出字段的来源',
  '',
  '\x1b[32m●\x1b[0m \x1b[1mBash\x1b[0m(git grep -n remark -- src/locales)',
  '  ⎿  src/locales/zh-CN.json:812:  "remark": "Anti-social"',
  '',
  '\x1b[31m●\x1b[0m \x1b[1mBash\x1b[0m(git push origin master)',
  '  ⎿  \x1b[31m已拦截：禁止推送到受保护分支 master\x1b[0m',
  '',
  '> ',
].join('\r\n')
const ptyAlive = new Map<string, boolean>()
const onClientFrame = (c: FakeConn, text: string) => {
  const m = JSON.parse(text) as ClientMessage
  const reply = (r: StreamMessage) => deliver(c, JSON.stringify(r))
  if (m.type === 'pty-subscribe') {
    reply({ type: 'pty', id: m.id, data: REPLAY, reset: true })
    reply({ type: 'pty-state', id: m.id, terminal: { alive: ptyAlive.get(m.id) ?? true } })
  } else if (m.type === 'pty-input' && (ptyAlive.get(m.id) ?? true)) reply({ type: 'pty', id: m.id, data: m.data })
}

const conn = (): StreamConn => {
  const c: FakeConn = { queue: [], wake: null }
  conns.push(c)
  return {
    read: () => (c.queue.length ? Promise.resolve(c.queue.shift()!) : new Promise((r) => (c.wake = r))),
    write: async (text) => onClientFrame(c, text),
    close: async () => {
      const i = conns.indexOf(c)
      if (i >= 0) conns.splice(i, 1)
      if (c.wake) c.wake(null)
    },
  }
}
/** 让当前连接都读到 null（断线），流会按退避重连 */
const drop = () => {
  for (const c of conns.splice(0)) {
    if (c.wake) {
      const w = c.wake
      c.wake = null
      w(null)
    }
  }
}

const at = '2026-11-26T10:00:00.000Z'
keymap.bind('ctrl+1', () => push({ type: 'activity', item: { id: 101, at, kind: 'task_done', taskId: 't1', source: 'adhoc', text: '已回复产品关于导出字段', link: null } }))
keymap.bind('ctrl+2', () =>
  push({ type: 'activity', item: { id: 102, at, kind: 'blocked', taskId: 't1', source: 'adhoc', text: 'Bash: git push origin master（已拦截：禁止推送到受保护分支 master）', link: null } }),
)

keymap.bind('ctrl+3', () =>
  push({ type: 'task', task: { id: 't2', source: 'adhoc', objectKey: null, prompt: '别的任务', status: 'running', summary: null, result: null, error: null, sessionId: null, resumePrompt: null, trigger: null, replyTarget: null, cwd: '/', workspace: null, costUsd: null, createdAt: at, startedAt: null, finishedAt: null } }),
)
keymap.bind('ctrl+4', () =>
  push({ type: 'task', task: { id: 't9', source: 'adhoc', objectKey: null, prompt: '残留的任务', status: 'running', summary: null, result: null, error: null, sessionId: null, resumePrompt: null, trigger: null, replyTarget: null, cwd: '/w/fe-wt/feat-a', workspace: { path: '/w/fe-wt/feat-a', repo: 'fe', repoPath: '/w/fe', branch: 'feat/a', exists: true }, costUsd: null, createdAt: at, startedAt: null, finishedAt: null } }),
)
keymap.bind('ctrl+5', drop)
// ctrl+g：feat-a 的 git 状态推过来（新 worktree 的状态晚到）
keymap.bind('ctrl+g', () =>
  push({ type: 'branches', items: [{ path: '/w/fe-wt/feat-a', exists: true, branch: 'feat/a', upstream: null, ahead: null, behind: null, dirty: 2, lastCommitAt: null, lastSubject: null }] }),
)
// ctrl+q：t9 先排队（真实任务是 排队 → 在跑 → 做完）
keymap.bind('ctrl+q', () =>
  push({ type: 'task', task: { id: 't9', source: 'adhoc', objectKey: null, prompt: '残留的任务', status: 'queued', summary: null, result: null, error: null, sessionId: null, resumePrompt: null, trigger: null, replyTarget: null, cwd: '/w/fe-wt/feat-a', workspace: { path: '/w/fe-wt/feat-a', repo: 'fe', repoPath: '/w/fe', branch: 'feat/a', exists: true }, costUsd: null, createdAt: at, startedAt: null, finishedAt: null } }),
)
// ctrl+e：ctrl+4 推的 t9 做完了（侧边栏状态从转圈切成 ✓）
keymap.bind('ctrl+e', () =>
  push({ type: 'task', task: { id: 't9', source: 'adhoc', objectKey: null, prompt: '残留的任务', status: 'done', summary: null, result: null, error: null, sessionId: null, resumePrompt: null, trigger: null, replyTarget: null, cwd: '/w/fe-wt/feat-a', workspace: { path: '/w/fe-wt/feat-a', repo: 'fe', repoPath: '/w/fe', branch: 'feat/a', exists: true }, costUsd: null, createdAt: at, startedAt: at, finishedAt: at } }),
)
keymap.bind('ctrl+7', () =>
  push({ type: 'activity', item: { id: 103, at, kind: 'task_created', taskId: 's1', source: 'slack', text: '回复 @产品 的私信：导出字段从哪来', link: null } }),
)
keymap.bind('ctrl+8', () =>
  push({ type: 'activity', item: { id: 104, at: new Date().toISOString(), kind: 'task_failed', taskId: 't1', source: 'adhoc', text: '今天失败的任务', link: null } }),
)
keymap.bind('ctrl+9', () =>
  push({ type: 'activity', item: { id: 105, at: new Date().toISOString(), kind: 'task_failed', taskId: 't1', source: 'slack', text: "Claude Code returned an error result: API Error: Request blocked before it reached Anthropic's API (HTTP 403)", link: null } }),
)
keymap.bind('ctrl+6', () =>
  push({
    type: 'decision',
    decision: {
      id: 'd1', taskId: 't1', source: 'slack', from: '产品', question: '要不要答应周五上线？', context: '产品在私信里问能否周五上线', suggestion: '收到，我确认下排期后回复你',
      replyTarget: { channel: 'D1', threadTs: null, permalink: 'https://example.com/p1' }, status: 'pending', answer: null, createdAt: at, answeredAt: null, workspace: null, openQuestions: [],
    },
  }),
)
keymap.bind('ctrl+0', () =>
  push({
    type: 'decision',
    decision: {
      id: 'd2', taskId: 't1', source: 'slack', from: 'QA', question: '在 shop-onboarding 里修备注字段的展示？', context: 'QA 说订单详情页备注字段显示成了英文', suggestion: '改 locale 里 remark 的中文文案',
      replyTarget: { channel: 'D1', threadTs: null, permalink: 'https://example.com/p2' }, status: 'pending', answer: null, createdAt: at, answeredAt: null,
      workspace: { path: '/w/shop-admin-wt/m-1-shop-onboarding', repo: 'shop-admin', repoPath: '/w/shop-admin', branch: 'feat/m-1-shop-onboarding', exists: true },
      openQuestions: [],
    },
  }),
)
// 带附带问题的开发确认：确认前要逐条回答
keymap.bind('ctrl+d', () =>
  push({
    type: 'decision',
    decision: {
      id: 'd3', taskId: 't13', source: 'slack', from: '小森', question: '在 task-center 里改关闭原因页？', context: '小森说关闭原因页排序会错', suggestion: '改拖拽排序传 sort_val',
      replyTarget: { channel: 'D1', threadTs: null, permalink: 'https://example.com/p3' }, status: 'pending', answer: null, createdAt: at, answeredAt: null,
      workspace: { path: '/w/shop-admin-wt/m-1-shop-onboarding', repo: 'shop-admin', repoPath: '/w/shop-admin', branch: 'feat/m-1-shop-onboarding', exists: true },
      openQuestions: [
        { question: '跟进表单的拖拽排序要不要一起改？', options: ['一起改（推荐）', '只改关闭原因页'] },
        { question: '「其他」放在哪？', options: [] },
      ],
    },
  }),
)
// 开发卡住的提案：只答阻塞项，答完让它去解决；要你拍板的问题先不露出来
keymap.bind('ctrl+u', () =>
  push({
    type: 'decision',
    decision: {
      id: 'd4', taskId: 't14', source: 'adhoc', from: null, question: '在 feat/m-1-sub-account 开发 店铺子账号管理？', context: '技术文档 403 打不开', suggestion: '- [ ] 列表页（待接口）',
      replyTarget: null, status: 'pending', answer: null, createdAt: at, answeredAt: null,
      workspace: { path: '/w/shop-admin-wt/m-1-sub-account', repo: 'shop-admin', repoPath: '/w/shop-admin', branch: 'feat/m-1-sub-account', exists: false },
      openQuestions: [
        { question: '技术文档 403，接口从哪拿？', options: ['我去要接口文档贴给你（推荐）', '先帮我申请文档权限', '先什么都不做，我来指示你先做什么'], blocking: true },
        { question: '新页面放哪个子应用？', options: ['admin-next（推荐）'] },
      ],
    },
  }),
)

// 任务 t1 的实时日志：ctrl+a 置为运行中，ctrl+b 推两段增量，ctrl+c 推一条完整的 assistant 消息（seq 接在已加载的 120 条后面）
keymap.bind('ctrl+a', () =>
  push({ type: 'task', task: { id: 't1', source: 'adhoc', objectKey: null, prompt: '回复产品', status: 'running', summary: null, result: null, error: null, sessionId: 's', resumePrompt: null, trigger: null, replyTarget: null, cwd: '/', workspace: null, costUsd: null, createdAt: at, startedAt: at, finishedAt: null } }),
)
keymap.bind('ctrl+b', () => {
  push({ type: 'delta', taskId: 't1', text: '正在看导出' })
  push({ type: 'delta', taskId: 't1', text: '字段的来源' })
})
keymap.bind('ctrl+c', () =>
  push({ type: 'transcript', taskId: 't1', entry: { seq: 120, at, message: { type: 'assistant', message: { content: [{ type: 'text', text: '正在看导出字段的来源。' }] } } } }),
)

// ctrl+t：t1 的终端关了（空闲超时）
keymap.bind('ctrl+t', () => {
  ptyAlive.set('t1', false)
  push({ type: 'pty-state', id: 't1', terminal: { alive: false } })
})

// ctrl+y：story.test 里的 dev 任务又留了一条待办（同一件事多出一项）
keymap.bind('ctrl+y', () =>
  push({ type: 'todo', todo: { id: 'td9', taskId: 'dev', source: 'adhoc', from: null, title: '顺手记一条', detail: null, link: null, due: null, replyTarget: null, work: null, status: 'open', createdAt: at, doneAt: null } }),
  // 光标在输入框里时也要收到
  { when: 'always' },
)

void startApp({ loadToken: async () => 'tkn', connect: async () => conn(), retryDelay: () => 0 })
mount(Root)
