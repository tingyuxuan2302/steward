// Meegle 需求一键开发：先让 agent 按 bo-meegle-dev-kickstart 读需求、出 TODO、按规范起分支名，用 propose_dev 交你确认；
// 你在「待你决定」里确认后，agentd 建 worktree、在里面另起任务开发（见 decisions.ts 的 startDev）。
import { isShelved, type MeegleItem, type Task, type Worktree } from '@personal-agent/protocol'
import type { Ledger } from '../ledger/ledger.js'
import { continueMain, type ContinueDeps } from '../stories.js'

/** 任务挂在哪条 Meegle 需求上 */
export const meegleKey = (id: string) => `meegle:${id}`
export const meegleIdOfKey = (key: string | null | undefined): string | null => key?.match(/^meegle:(\d+)$/)?.[1] ?? null

/** 需求分支的规范：feat/m-{id}-{slug}，slug 是英文小写 1～2 个词，用 - 连 */
export const kickstartBranchRe = (id: string) => new RegExp(`^feat/m-${id}-[a-z][a-z0-9]*(-[a-z][a-z0-9]*)?$`)

export const branchRule = (id: string) =>
  `feat/m-${id}-{slug}，slug 是英文小写 1～2 个词（用 - 连），取需求最核心的业务名词，例如 store-booking、risk-rating、kyc；不要整句翻译标题`

/** 主仓信息：取主仓那一条 worktree */
export interface DevRepo {
  repo: string
  repoPath: string
}

/** 需求开发落在哪个仓库：带需求号分支的 worktree 最多的那个；一个都没有时为 null */
export function devRepoOf(list: Worktree[]): DevRepo | null {
  const counts = new Map<string, { repo: DevRepo; n: number }>()
  for (const w of list) {
    if (!w.meegleId || w.main) continue
    const c = counts.get(w.repoPath) ?? { repo: { repo: w.repo, repoPath: w.repoPath }, n: 0 }
    c.n++
    counts.set(w.repoPath, c)
  }
  return [...counts.values()].sort((a, b) => b.n - a.n)[0]?.repo ?? null
}

export function kickstartPrompt(item: MeegleItem, o: { repo: DevRepo; existing: Worktree | null; samples: string[]; instruction: string | null }): string {
  const target = o.existing
    ? `这个需求已经有 worktree：${o.existing.path}（分支 ${o.existing.branch}），propose_dev 用 worktree 参数传这个路径，不要另起分支。`
    : [
        `本机还没有这个需求的 worktree：propose_dev 用 newWorktree，repo 传 ${o.repo.repo}，branch 按规范起：${branchRule(item.id)}。`,
        ...(o.samples.length ? [`  这个仓库已有的需求分支，照这个粒度起：${o.samples.join('、')}`] : []),
        '  分支名不合规范时 propose_dev 会报错，按报错改了再提。',
      ].join('\n')
  const lines = [
    `/bo-meegle-dev-kickstart ${item.url}`,
    '',
    `需求：${item.title}（Meegle ${item.id}${item.detail ? `，${item.detail}` : ''}）`,
    '',
    '这一轮只出计划，交给我确认后再开发。和 skill 不同的地方，以这里为准：',
    '- 阶段一照做（拿项目、需求 ID、标题）。',
    `- 阶段二不做：不要 git worktree add、不要切分支、不要写 kickoff 文件、不要让我重开会话。worktree 由 agentd 在我确认后建。`,
    `- 阶段三、四照做：读需求文档、技术文档、设计稿，过滤出本仓库的范围，产出 TODO（4.2 的模板）。要看代码就只读主仓 ${o.repo.repoPath}（常驻主分支），一个文件都不要改，TODO 也先不落盘。`,
    '- 4.3 的确认不用 AskUserQuestion，改用 propose_dev 交给我（调用后本轮结束）：',
    `  - ${target.replace(/\n/g, '\n  ')}`,
    `  - question：一句话，例如「在 feat/m-${item.id}-xxx 开发「${item.title}」？」`,
    '  - context：需求要点、本仓库范围、读了哪些文档（带链接）、哪些没读到或打不开',
    '  - plan：TODO 文档全文（4.2 模板，裁掉无关小节），我可以改过再确认',
    '  - openQuestions：需求或接口里拿不准、要我或产品拍板的点，每条 { question, options }：question 一句话，options 给 2~4 个针对这个问题的候选答案（推荐的放第一个，标「（推荐）」），只能开放回答就不给；没有就不传',
    '  - blockers：开发被卡住时必须传，不要只写在 context 或「待确认事项」里：需求没写接口、技术文档打不开（403 / 无权限）、缺接口或 报表 模板 ID、设计稿打不开等。每条 { question, options }：question 说清卡在哪，options 给怎么拿到的做法（推荐的放第一个）。',
    '    有 blockers 时，openQuestions 只留和接口无关的问题；字段、数据来源、交互细节这类依赖接口的问题先不问，等我给了接口文档、你读完后重新 propose_dev 再列。plan 里拿不准的地方标「待接口」，不要猜接口名和字段。',
  ]
  if (o.instruction?.trim()) lines.push('', `我的补充：${o.instruction.trim()}`)
  return lines.join('\n')
}

/** 确认开发后，开发任务里补上的 kickstart 后半程（阶段五、六） */
export function kickstartDevLines(id: string): string[] {
  return [
    '',
    `这是 Meegle 需求 ${id} 的开发，按 bo-meegle-dev-kickstart 的阶段五、六走（worktree 已经建好，阶段一到四已经做完，就是上面确认过的方案）：`,
    `- 开工前先把确认过的方案（含我对问题的决定）按 skill 4.1 落盘成 TODO 文档，判断不了位置就放 .claude/tasks/m-${id}-todo.md。`,
    '- 阶段五按 TODO 开发；阶段六在真实页面上逐条走查自测，自测记录追加到 TODO 文档末尾。没走查过不算完成。',
  ]
}

/** 提示词里带着这条缺陷的链接（「让它修」一条一行写的就是缺陷 url）；后面不能紧跟数字，免得 …/123 认成 …/1234 */
export const mentionsBug = (prompt: string, url: string): boolean => {
  for (let at = prompt.indexOf(url); at >= 0; at = prompt.indexOf(url, at + 1)) if (!/\d/.test(prompt[at + url.length] ?? '')) return true
  return false
}

/**
 * 给每条需求标上「开始开发」派出的最近一个任务、每条缺陷标上「让它修」派出的最近一个任务，
 * 客户端据此显示在做 / 等你确认 / 做完了，在修的缺陷不让重复派
 */
export function withWork(items: MeegleItem[], ledger: Pick<Ledger, 'latestTaskFor' | 'tasksMentioning'>): MeegleItem[] {
  return items.map((i) => {
    const keyed = ledger.latestTaskFor(meegleKey(i.id))
    // 缺陷：挂在 meegle:<id> 上的（只派这一条时）和提示词里带着链接的（一次派多条时）取较新的
    const mentioned = i.kind === 'bug' ? (ledger.tasksMentioning(i.url).find((x) => mentionsBug(x.prompt, i.url)) ?? null) : null
    const t = mentioned && (!keyed || mentioned.createdAt > keyed.createdAt) ? mentioned : keyed
    return { ...i, work: t ? { taskId: t.id, status: t.status, ...(isShelved(t) ? { shelved: true } : {}) } : null }
  })
}

export interface StartMeegleDevDeps {
  ledger: Ledger
  queue: { enqueue: (t: Task) => void }
  items: () => MeegleItem[]
  worktrees: () => Promise<Worktree[]>
  /** 主对话正在跑时怎么把话递给它，见 stories.ts */
  say?: ContinueDeps['say']
}

/** 「开始开发」：同一条需求已经有任务在跑或在等你确认时不重复开；已经有主对话的接着它做，不另起会话 */
export async function startMeegleDev(id: string, instruction: string | null, deps: StartMeegleDevDeps): Promise<Task> {
  const item = deps.items().find((i) => i.id === id)
  if (!item) throw new Error('这条需求已经不在 Meegle 列表里了')
  if (item.kind === 'bug') throw new Error('缺陷还不支持一键开发')
  const key = meegleKey(id)
  const busy = deps.ledger.activeTaskFor(key)
  if (busy) throw new Error(busy.status === 'waiting_decision' ? '它已经出了计划，在「待你处理」里等你确认' : '已经在做这条需求了')
  const main = deps.ledger.mainTaskFor(key)
  if (main) {
    const text = instruction?.trim()
      ? `接着做需求「${item.title}」，我的补充：${instruction.trim()}`
      : `接着做需求「${item.title}」：先看一眼做到哪了、还差什么，再往下做；要我拍板的照旧来问我。`
    return continueMain(main, text, deps)
  }
  const list = await deps.worktrees()
  const existing = list.find((w) => w.meegleId === id && !w.main) ?? null
  const repo = existing ? { repo: existing.repo, repoPath: existing.repoPath } : devRepoOf(list)
  if (!repo) throw new Error('config.yaml 的 repos 里找不到放需求分支的仓库（没有任何带 m-{需求号} 的分支）')
  const samples = list.filter((w) => w.repoPath === repo.repoPath && w.meegleId && w.branch?.startsWith('feat/m-')).map((w) => w.branch!).slice(0, 6)
  const task = deps.ledger.createTask({
    source: 'adhoc',
    objectKey: key,
    prompt: kickstartPrompt(item, { repo, existing, samples, instruction }),
    // 在主仓里出计划：能读到仓库的 CLAUDE.md 和代码；prompt 里交代了一个文件都不改
    cwd: repo.repoPath,
  })
  deps.queue.enqueue(task)
  return task
}
