import { unwatchFile, watchFile } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { parse } from 'yaml'
import { z } from 'zod'
import type { Paths } from './paths.js'

export interface ApprovalObjects {
  /** ~/.claude.json 里 mcpServers 的名字 */
  server: string
  /** 按 { business, keys } 批量查对象的工具名 */
  tool: string
  /** 可选的业务 key */
  businesses: string[]
}

export interface ApprovalConfig {
  origin: string | null
  objects: ApprovalObjects | null
}

export interface ReleaseConfig {
  /** GitLab 域名和仓库路径（group/repo） */
  gitlabHost: string
  project: string
  /** 两个地区的生产产物页；{app} 换成产物目录名，页面里要埋 commit-sha */
  assets: { hk: string; us: string }
  /** 待办里出现这些词（正则）才要求美国也上线 */
  usPattern: string
}

export interface Config {
  port: number
  model: string
  /** 同时跑几个任务，0 为不限 */
  maxConcurrency: number
  defaultCwd: string
  protectedBranches: string[]
  repos: string[]
  /** 额外算作对外写动作的命令（正则），例如公司内部 CLI 的发送、审批命令 */
  writeCommandPatterns: string[]
  /** backend：auto 优先 App token（钥匙串），没有就用本机 slackctl */
  slack: { pollSeconds: number; maxRepliesPerHour: number; backend: 'auto' | 'app' | 'slackctl'; debounceSeconds: number }
  /** Google 日历经本机 gws 读取；calendarIds 默认只读主日历 */
  calendar: { enabled: boolean; pollSeconds: number; calendarIds: string[] }
  /**
   * Meegle 经本机 meegle CLI 读取：我的待修缺陷（Open / Reopened）、漏排期、已排期未提测。
   * projectKey 是空间 simple_name（链接里 /xxx/story/detail 的 xxx），不配就不拉；节点名对应需求流程里的两个开发节点。
   */
  /** systemRepos：缺陷的新 / 老系统各在哪个主仓（repos 里的目录名），派修 bug 时自动在那新开 worktree */
  meegle: {
    enabled: boolean
    pollSeconds: number
    projectKey: string | null
    host: string
    serverNode: string
    frontendNode: string
    /** 生产部署成功后要推进的发布节点 */
    releaseNode: string
    systemRepos: { new: string | null; old: string | null }
    /** 按标题 / 关联需求猜缺陷属于新 / 老系统的正则（不分大小写）；不配就不猜，只认你手动标的 */
    systemPatterns: { new: string | null; old: string | null }
    /** 缺陷上「关联需求」的自定义字段 key；不配只读系统自带的关联字段 */
    storyField: string | null
    /** 需求上「技术文档链接」的自定义字段 key；配了才提醒「服务端已贴技术文档」 */
    techDocField: string | null
    /** 盯我参与的工作项下找我的评论：派任务分析、拟回复，你确认才发 */
    comments: { enabled: boolean; pollSeconds: number }
  }
  /**
   * 审批系统（自带 MCP + OAuth）。origin 形如 https://approval.example.com，不配就不能用 wait_for_approval。
   * objects：审批系统查不了时的兜底，按「业务 + 对象 key」去本机 Claude Code 配好的某个 HTTP MCP 查对象状态。
   */
  approval: ApprovalConfig
  /** 盯 release MR 上线进度；不配（null）就不盯 */
  release: ReleaseConfig | null
  /**
   * runner：terminal（默认）在伪终端里跑交互式 claude，客户端能看到它的终端、接着打字；sdk 是老的 Agent SDK 后台执行。
   * claudePath 是 claude CLI；terminalIdleMinutes：任务做完后终端留多久（期间可以接着跟它说话），之后回收。
   */
  runner: 'terminal' | 'sdk'
  /** 周报：每周 weekday（1=周一…7=周日）的 time（本机 HH:MM）自动按 weekly-report skill 写；节假日在客户端手动提前写 */
  weeklyReport: { enabled: boolean; weekday: number; time: string }
  /** 从你的纠正和回答里学（见 learning/）；model 是提炼用的模型，便宜的就够 */
  learning: { enabled: boolean; model: string }
  claudePath: string
  terminalIdleMinutes: number
}

const regex = z.string().min(1).refine((p) => {
  try {
    new RegExp(p)
    return true
  } catch {
    return false
  }
}, '不是合法的正则')
const assetUrl = z.string().regex(/^https:\/\/.*\{app\}/, '要是带 {app} 的 https 地址')

const schema = z
  .object({
    port: z.number().int().min(1).max(65535),
    model: z.string().min(1),
    maxConcurrency: z.number().int().min(0).max(16),
    defaultCwd: z.string().min(1),
    protectedBranches: z.array(z.string().min(1)),
    repos: z.array(z.string().min(1)),
    runner: z.enum(['terminal', 'sdk']),
    claudePath: z.string().min(1),
    terminalIdleMinutes: z.number().int().min(1).max(24 * 60),
    writeCommandPatterns: z.array(regex),
    slack: z
      .object({
        pollSeconds: z.number().int().min(20).max(3600),
        maxRepliesPerHour: z.number().int().min(1).max(200),
        backend: z.enum(['auto', 'app', 'slackctl']),
        debounceSeconds: z.number().int().min(0).max(600),
      })
      .partial(),
    calendar: z
      .object({
        enabled: z.boolean(),
        pollSeconds: z.number().int().min(60).max(3600),
        calendarIds: z.array(z.string().min(1)).min(1),
      })
      .partial(),
    meegle: z
      .object({
        enabled: z.boolean(),
        pollSeconds: z.number().int().min(120).max(3600),
        projectKey: z.string().regex(/^[A-Za-z0-9_-]+$/, '只能是字母数字和 _ -'),
        host: z.string().regex(/^[A-Za-z0-9.-]+$/, '只填域名'),
        serverNode: z.string().min(1),
        frontendNode: z.string().min(1),
        releaseNode: z.string().min(1),
        systemRepos: z.object({ new: z.string().min(1), old: z.string().min(1) }).partial(),
        systemPatterns: z.object({ new: regex, old: regex }).partial(),
        storyField: z.string().regex(/^\w+$/, '只填字段 key'),
        techDocField: z.string().regex(/^\w+$/, '只填字段 key'),
        comments: z.object({ enabled: z.boolean(), pollSeconds: z.number().int().min(60).max(3600) }).partial().strict(),
      })
      .partial(),
    approval: z
      .object({
        origin: z.string().regex(/^https:\/\/[A-Za-z0-9.:-]+$/, '只填 https://域名，不带路径'),
        objects: z.object({ server: z.string().min(1), tool: z.string().min(1), businesses: z.array(z.string().min(1)).min(1) }).strict(),
      })
      .partial()
      .strict(),
    release: z
      .object({
        gitlabHost: z.string().regex(/^[A-Za-z0-9.-]+$/, '只填域名'),
        project: z.string().regex(/^[\w.-]+(\/[\w.-]+)+$/, '写成 group/repo'),
        assets: z.object({ hk: assetUrl, us: assetUrl }).strict(),
        usPattern: regex.default('(?<![A-Za-z])US(?![A-Za-z])|美国'),
      })
      .strict(),
    weeklyReport: z
      .object({
        enabled: z.boolean(),
        weekday: z.number().int().min(1).max(7),
        time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '格式是 HH:MM'),
      })
      .partial(),
    learning: z.object({ enabled: z.boolean(), model: z.string().min(1) }).partial().strict(),
  })
  .partial()
  .strict()

export async function loadConfig(p: Paths): Promise<Config> {
  const home = dirname(p.root)
  const defaults: Config = {
    port: 47615,
    model: 'claude-opus-5-6',
    maxConcurrency: 2,
    defaultCwd: home,
    protectedBranches: ['master', 'main', 'release*', 'sit*'],
    repos: [],
    writeCommandPatterns: [],
    runner: 'terminal',
    claudePath: 'claude',
    terminalIdleMinutes: 30,
    slack: { pollSeconds: 60, maxRepliesPerHour: 20, backend: 'auto', debounceSeconds: 45 },
    calendar: { enabled: true, pollSeconds: 300, calendarIds: ['primary'] },
    weeklyReport: { enabled: true, weekday: 5, time: '18:00' },
    learning: { enabled: true, model: 'sonnet' },
    meegle: { enabled: true, pollSeconds: 600, projectKey: null, host: 'project.larksuite.com', serverNode: 'Server Development', frontendNode: 'Admin Frontend Development', releaseNode: 'FE Release', systemRepos: { new: null, old: null }, systemPatterns: { new: null, old: null }, storyField: null, techDocField: null, comments: { enabled: true, pollSeconds: 180 } },
    approval: { origin: null, objects: null },
    release: null,
  }
  let raw: unknown = {}
  try {
    raw = parse(await readFile(p.config, 'utf8')) ?? {}
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new Error(`config.yaml 字段 ${issue.path.join('.') || '(根)'} 不合法：${issue.message}`)
  }
  const { slack, calendar, meegle, weeklyReport, approval, learning, ...rest } = parsed.data
  return {
    ...defaults,
    ...rest,
    slack: { ...defaults.slack, ...slack },
    calendar: { ...defaults.calendar, ...calendar },
    weeklyReport: { ...defaults.weeklyReport, ...weeklyReport },
    approval: { ...defaults.approval, ...approval },
    learning: { ...defaults.learning, ...learning },
    meegle: {
      ...defaults.meegle,
      ...meegle,
      systemRepos: { ...defaults.meegle.systemRepos, ...meegle?.systemRepos },
      systemPatterns: { ...defaults.meegle.systemPatterns, ...meegle?.systemPatterns },
      comments: { ...defaults.meegle.comments, ...meegle?.comments },
    },
  }
}

/** 改了能直接生效的：用到它们的地方每次都现读 config */
export const HOT_KEYS = ['maxConcurrency', 'model', 'repos', 'protectedBranches', 'writeCommandPatterns', 'claudePath', 'terminalIdleMinutes', 'weeklyReport', 'learning'] as const

/**
 * 把新读到的配置换到正在用的 config 上（就地改，各处拿的都是同一个对象）。
 * 只换 HOT_KEYS；其余改了的（端口、轮询间隔、Slack/日历/Meegle 等启动时就定下的）列出来，要重启才生效。
 */
export function applyConfig(target: Config, next: Config): { applied: string[]; needRestart: string[] } {
  const applied: string[] = []
  const needRestart: string[] = []
  for (const key of Object.keys(next) as (keyof Config)[]) {
    if (JSON.stringify(target[key]) === JSON.stringify(next[key])) continue
    if ((HOT_KEYS as readonly string[]).includes(key)) {
      Object.assign(target, { [key]: next[key] })
      applied.push(key)
    } else needRestart.push(key)
  }
  return { applied, needRestart }
}

/** 盯着 config.yaml：改了就重新读、套用。写错了不动现有配置，只报错。返回停止监听的函数 */
export function watchConfig(
  p: Paths,
  target: Config,
  on: { onApplied: (keys: string[]) => void; onNeedRestart: (keys: string[]) => void; onError: (e: Error) => void },
  intervalMs = 2000,
): () => void {
  // 同一处「要重启」只提示一次，改回去再改才会再提示
  let warned = ''
  const reload = async () => {
    try {
      const { applied, needRestart } = applyConfig(target, await loadConfig(p))
      if (applied.length) on.onApplied(applied)
      const w = needRestart.join(',')
      if (w && w !== warned) on.onNeedRestart(needRestart)
      warned = w
    } catch (e) {
      on.onError(e instanceof Error ? e : new Error(String(e)))
    }
  }
  // 编辑器常用「写临时文件再改名」保存，fs.watch 会跟丢，轮询 mtime 最稳
  const listener = (cur: { mtimeMs: number }, prev: { mtimeMs: number }) => {
    if (cur.mtimeMs !== prev.mtimeMs) void reload()
  }
  watchFile(p.config, { interval: intervalMs }, listener)
  return () => unwatchFile(p.config, listener)
}
