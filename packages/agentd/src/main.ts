#!/usr/bin/env node
import { execFile, execFileSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import type { MeegleItem } from '@personal-agent/protocol'
import { startServer } from './api/server.js'
import { badged } from './slack/plugin-send.js'
import { slackPluginKey } from './slack/plugin.js'
import { ChannelMeegle } from './slack/channel-meegle.js'
import { loadConfig, watchConfig } from './config.js'
import { installLaunchd, uninstallLaunchd } from './launchd.js'
import { installGitHooks, writeProtectedBranches } from './guard/githooks.js'
import { Ledger } from './ledger/ledger.js'
import { ensureDataDir, readToken, resolvePaths } from './paths.js'
import { meegleIdsInText } from './todo-thread.js'
import { TaskQueue } from './queue.js'
import { ReplyLimiter } from './agent/tools.js'
import { answerDecision } from './decisions.js'
import { handoffTask } from './handoff.js'
import { completeTodo, runTodo } from './todos.js'
import { runTask, sdkQuery, SHUTDOWN } from './runner/runner.js'
import { GwsCalendar, findGws, gwsExec } from './calendar/gws.js'
import { CalendarPoller } from './calendar/poller.js'
import { MeegleClient, findMeegle, localDay, meegleExec, withTokenGuard } from './meegle/cli.js'
import { startMeegleDev, withWork } from './meegle/develop.js'
import { startMeegleSchedule } from './meegle/schedule.js'
import { WeeklyReport } from './weekly-report.js'
import { Learner } from './learning/learner.js'
import { sdkAsk } from './learning/distill.js'
import { MeeglePoller } from './meegle/poller.js'
import { MeegleCommentWatcher } from './meegle/comments.js'
import { ReleaseWatcher } from './release/watcher.js'
import { MrFollower } from './mr/follow.js'
import { ApprovalWatcher } from './approval/watcher.js'
import { objectClient } from './approval/objects.js'
import { configureApproval } from './approval/settings.js'
import { approvalInstance } from './approval/instance.js'
import { approvalRpc, deleteCreds as deleteApprovalCreds, login as approvalLogin, readCreds as readApprovalCreds } from './approval/auth.js'
import { SystemPins } from './meegle/system.js'
import { SlackClient } from './slack/client.js'
import { SlackctlListener, listenerSpawn } from './slack/listener.js'
import { SlackctlClient, findSlackctl, slackctlExec } from './slack/slackctl.js'
import { SlackPoller } from './slack/poller.js'
import { watchWake } from './wake.js'
import { deleteSlackToken, readSlackToken, saveSlackToken } from './slack/token.js'
import { listWorktreePaths, listWorktrees, moveHintsOf, openWorktree, removeWorktree, resolveWorkspace, shouldMoveWorkspace, toWorkspace, worktreeAt } from './worktrees.js'
import { BranchWatcher } from './branches.js'
import { UsagePoller } from './usage.js'
import { HookHub, type HookInput } from './pty/hooks.js'
import { nodePtySpawn, Terminals } from './pty/terminals.js'
import { listSessions, listShellsIn, openShell, sessionOf } from './pty/shells.js'
import { TerminalRunner } from './runner/terminal-runner.js'
import { anthropicReachable, NetworkRetry } from './network-retry.js'
import { systemAwake } from './power.js'
import { retryTask } from './retry.js'
import { MAX_RESUMES, recoverTasks, rememberInterrupted, REOPEN_NOTE } from './recovery.js'

/** 多久看一遍侧边栏 worktree 的 git 状态 */
const BRANCH_POLL_MS = 20_000
/** Claude 用量多久拉一次：客户端常驻显示，一分钟够跟上 */
const USAGE_POLL_MS = 60_000
/** release 上线进度：每轮每个 MR 几次 glab 请求 + 读产物，2 分钟一轮够用 */
const RELEASE_POLL_MS = 2 * 60_000
/** 审批单 / 对象状态：一次查询很轻，审批通过后一分钟内接着干 */
const APPROVAL_POLL_MS = 60_000
/** 定时待办到点检查：提醒精确到分钟，15 秒看一次够准 */
const REMINDER_POLL_MS = 15_000
/** 周报到点没有：一分钟看一次 */
const WEEKLY_REPORT_POLL_MS = 60_000
/** 有没有到点该提炼的学习信号；没有时只查一次库 */
const LEARN_POLL_MS = 10_000
const LOGIN_RETRY_MS = 30_000
/** 因为断网失败的任务：多久看一次网络恢复没有（没有这种任务时不联网） */
const NETWORK_RETRY_POLL_MS = 30_000
/** Meegle 登录失效期间多久探一次登没登录（只跑 meegle auth status，很轻） */
const MEEGLE_LOGIN_CHECK_MS = 5_000
/** 待修缺陷多久拉一次（排期那部分慢，仍按 meegle.pollSeconds） */
const MEEGLE_BUG_POLL_MS = 60_000

const VERSION = '0.1.0'
const exec = promisify(execFile)

async function currentBranch(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await exec('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5000 })
    const b = stdout.trim()
    return b && b !== 'HEAD' ? b : null
  } catch {
    return null
  }
}

async function runDaemon(): Promise<void> {
  const home = homedir()
  const paths = resolvePaths(home)
  await ensureDataDir(paths)
  const config = await loadConfig(paths)
  configureApproval(config.approval)
  const token = await readToken(paths)
  const ledger = Ledger.open(paths)
  ledger.foldSupersededReviews()
  const hooksDir = join(paths.root, 'git-hooks')
  installGitHooks(hooksDir)
  writeProtectedBranches(hooksDir, config.protectedBranches)
  // 上次被重启打断的任务：重新排队、续同一个 claude 会话（队列建好后入队）
  const recoveryFile = join(paths.root, 'recovery.json')
  const recovered = recoverTasks(ledger, recoveryFile)
  if (recovered.gaveUp.length) console.log(`[agentd] ${recovered.gaveUp.length} 个任务连续 ${MAX_RESUMES} 次因 agentd 崩溃中断，不再续跑`)
  if (recovered.failed.length) console.log(`[agentd] 标记 ${recovered.failed.length} 个中断任务为失败`)
  let pushState = () => {}
  const replyLimiter = new ReplyLimiter(config.slack.maxRepliesPerHour)
  let poller: SlackPoller | null = null
  const slackSnap = () => JSON.stringify([poller?.status(), poller?.inbox().map((i) => [i.key, i.count, i.blockedBy, i.held])])
  // 剧本读不到时不生成任务，但状态和收件箱会变，也要推
  const flushSlack = () => {
    const before = slackSnap()
    void poller?.flushDue().then((n) => (n || slackSnap() !== before) && pushState())
  }
  const slackFor = () => {
    const c = poller?.connection()
    return c ? { poster: badged(c.client, c.me, slackPluginKey()), me: c.me } : null
  }
  // 终端模式：claude 在伪终端里跑；输出推给订阅了这个任务终端的客户端
  let server: Awaited<ReturnType<typeof startServer>> | null = null
  const terminals = new Terminals({
    dir: join(paths.root, 'terminals'),
    onOutput: (id, data) => server?.pushPty(id, data),
    onState: (id, alive) => {
      server?.pushPtyState(id, { alive })
      const session = sessionOf(id, sessionDeps)
      if (session) server?.push({ type: 'terminal-session', session })
    },
  })
  const sessionDeps = {
    terminals,
    getTask: (id: string) => ledger.getTask(id),
  }
  /** 每个任务上次查过的目录（连同停没停稳）：钩子很频繁，没变就不再跑 git */
  const cwdChecked = new Map<string, string>()
  /** 每个任务连着几次钩子报在同一个目录：每次工具调用前后各报一次，连着 STAY_HOOKS 次 ≈ 在那里连着执行了两条命令，不是路过 */
  const cwdStreak = new Map<string, { cwd: string; n: number }>()
  const STAY_HOOKS = 3
  const bornAt = (path: string): Date | null => {
    try {
      return statSync(path).birthtime
    } catch {
      return null
    }
  }
  /** claude cd 进了某个 worktree：没挂的补挂；从主仓挪进 worktree、进了任务中途自己新建的 worktree、或纠正补挂时猜错的，改挂过去（见 shouldMoveWorkspace） */
  const adoptWorktree = (id: string, cwd: string, stayed: boolean) => {
    const key = `${cwd}\0${stayed}`
    if (cwdChecked.get(id) === key) return
    cwdChecked.set(id, key)
    const task = ledger.getTask(id)
    if (!task || task.workspace?.path === cwd) return
    void worktreeAt(config.repos, cwd)
      .then((w) => {
        if (!w || cwdChecked.get(id) !== key) return
        const t = ledger.getTask(id)
        if (!t) return
        const pinned = t.objectKey ? ledger.boundWorktree(t.objectKey) : null
        if (!shouldMoveWorkspace(t.workspace, w, t.createdAt, bornAt(w.path), moveHintsOf(t, pinned, stayed))) return
        if (t.workspace) ledger.moveWorkspace(id, toWorkspace(w))
        else ledger.adoptWorkspace(id, toWorkspace(w))
      })
      .catch(() => {})
  }
  // 重启前已经 cd 进 worktree 的任务：按记下的目录补挂一次（续跑的会话从启动目录开始，不一定马上再报）
  for (const t of ledger.listTasks({
    status: ['queued', 'running', 'waiting_decision', 'waiting_reply'],
  })) {
    const live = ledger.liveCwd(t.id)
    if (live) adoptWorktree(t.id, live, false)
  }
  const hub = new HookHub({
    onCwd: (id, cwd) => {
      ledger.setLiveCwd(id, cwd)
      const prev = cwdStreak.get(id)
      const n = prev?.cwd === cwd ? prev.n + 1 : 1
      cwdStreak.set(id, { cwd, n })
      adoptWorktree(id, cwd, n >= STAY_HOOKS)
    },
  })

  /**
   * 任务里新开 shell 的目录：claude 当前所在目录（它会话里 cd 进了哪个仓库）所在 git 仓库的根；
   * 不在仓库里就用那个目录本身，还没收到过钩子就用任务的目录。目录记在 ledger 里，agentd 重启也不丢。
   */
  const shellCwd = (taskId: string): string => {
    const cwd = ledger.liveCwd(taskId) ?? ledger.getTask(taskId)!.cwd
    try {
      return (
        execFileSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2000,
        }).trim() || cwd
      )
    } catch {
      return cwd
    }
  }
  const terminalRunner =
    config.runner === 'terminal'
      ? new TerminalRunner({
          ledger,
          config,
          currentBranch,
          hooksDir,
          get slack() {
            return slackFor()
          },
          replyLimiter,
          get slackPlugin() {
            return slackPluginKey()
          },
          get meegle() {
            return meegleClient
          },
          terminals,
          hub,
          spawn: nodePtySpawn,
          baseUrl: `http://127.0.0.1:${config.port}`,
          startNow: (t) => queue.startNow(t),
        })
      : null
  /** 「排期」派出的任务：结束后马上整拉一轮 Meegle，排好的需求从漏排期挪走，不用等 10 分钟 */
  const scheduleTasks = new Set<string>()
  const afterScheduleTasks = () => {
    let done = false
    for (const id of scheduleTasks) {
      const t = ledger.getTask(id)
      if (t && (t.status === 'queued' || t.status === 'running')) continue
      scheduleTasks.delete(id)
      done = true
    }
    if (done) void refreshMeegle().catch(() => {})
  }
  const queue = new TaskQueue({
    ledger,
    maxConcurrency: config.maxConcurrency,
    // 合盖期间的短暂唤醒只收消息，不开跑任务
    awake: systemAwake,
    run: (t, abort) =>
      terminalRunner
        ? terminalRunner.run(t, abort)
        : runTask(
            t,
            {
              ledger,
              config,
              query: sdkQuery,
              currentBranch,
              hooksDir,
              slack: slackFor(),
              replyLimiter,
              slackPlugin: slackPluginKey(),
              meegle: meegleClient,
            },
            abort,
          ),
    // 会话的任务结束后，把这期间攒下的消息合成下一个任务
    onSettled: () => {
      pushState()
      flushSlack()
      afterScheduleTasks()
    },
  })
  // 待你决定的任务在重启后保留；决定回答后会重新入队
  const slackctlBin = findSlackctl()
  const slackctl = slackctlBin ? new SlackctlClient(slackctlExec(slackctlBin)) : null
  poller = new SlackPoller({
    ledger,
    paths,
    defaultCwd: config.defaultCwd,
    enqueue: (t) => queue.enqueue(t),
    debounceMs: config.slack.debounceSeconds * 1000,
    connect: async () => {
      if (config.slack.backend !== 'slackctl') {
        const t = await readSlackToken()
        if (t)
          return {
            key: `app:${t.slice(-6)}`,
            label: '',
            client: new SlackClient(t),
          }
        if (config.slack.backend === 'app') return null
      }
      return slackctl ? { key: 'slackctl', label: 'slackctl', client: slackctl } : null
    },
  })
  const channelMeegle = new ChannelMeegle(() => poller?.connection()?.client ?? null)
  const gwsBin = config.calendar.enabled ? findGws() : null
  const calendar = new CalendarPoller({
    calendar: gwsBin ? new GwsCalendar(gwsExec(gwsBin)) : null,
    calendarIds: config.calendar.calendarIds,
    onChange: (events) => server?.push({ type: 'calendar', events }),
  })
  if (!config.calendar.enabled) calendar.disable('config.yaml 里关掉了')
  // 侧边栏里各 worktree 的 git 状态：定时看，任务一有动静（多半刚提交、切了分支）就提前看
  const branches = new BranchWatcher({
    // 侧边栏的行以现存的 worktree 为准（对话没了行还在，删了 worktree 才消失）；任务所在但已不存在的目录也看，好标「已删除」
    paths: async () => [
      ...(await listWorktreePaths(config.repos).catch(() => [])),
      ...ledger.sidebarTasks().flatMap((t) => (t.workspace ? [t.workspace.path] : [])),
    ],
    onChange: (items) => server?.push({ type: 'branches', items }),
  })
  ledger.onChange((m) => {
    if (m.type === 'task' && m.task.workspace) branches.soon()
  })
  const meegleBin = findMeegle()
  const mc = config.meegle
  // 缺陷的新老系统：你在 App 里手动标过的
  const systemPins = new SystemPins(join(paths.root, 'meegle-system.json'), mc.systemPatterns)
  const meegleView = (items: MeegleItem[]) => withWork(systemPins.apply(items, mc.systemRepos), ledger)
  const usage = new UsagePoller()
  const meegleClient: MeegleClient | null =
    mc.enabled && mc.projectKey && meegleBin
      ? new MeegleClient(withTokenGuard(meegleExec(meegleBin)), {
          ...mc,
          projectKey: mc.projectKey,
        })
      : null
  const meegle = new MeeglePoller({
    client: meegleClient,
    off: !mc.enabled ? 'config.yaml 里关掉了' : !mc.projectKey ? 'config.yaml 里没配 meegle.projectKey' : '本机没有 meegle CLI',
    onChange: (items) => {
      ledger.rememberStories(items.filter((i) => i.kind !== 'bug'))
      server?.push({ type: 'meegle', items: meegleView(items) })
    },
  })
  // 提测后的需求不在 Meegle 列表里了，名字按 worktree 分支里的需求号单独查；查过一次没有的（多半是缺陷号）不再查
  const titleAsked = new Set<string>()
  const fillStoryTitles = async () => {
    if (!meegleClient) return
    const known = ledger.stories()
    const ids = [...new Set(branches.items().flatMap((b) => meegleIdsInText(b.branch ?? '')))].filter((id) => !known[id]?.title && !titleAsked.has(id))
    if (!ids.length) return
    try {
      ledger.rememberStories(await meegleClient.storyTitles(ids))
      for (const id of ids) titleAsked.add(id)
    } catch {
      // 没登录、断网：下一轮再查
    }
  }
  // 周报：到点自动派任务；节假日客户端手动提前写
  const weeklyReport = new WeeklyReport({
    ledger,
    queue,
    config: () => config.weeklyReport,
    log: (m) => console.log(m),
  })
  /** 客户端「立即刷新」用：在下面定时拉取那里接上 */
  let refreshMeegle: () => Promise<void> = async () => {}
  server = await startServer(
    {
      ledger,
      queue,
      config,
      token,
      version: VERSION,
      attachmentsDir: paths.attachments,
      slackStatus: () => poller!.status(),
      calendarStatus: () => calendar.status(),
      calendarEvents: () => calendar.events(),
      meegleStatus: () => meegle.status(),
      usage: () => usage.usage(),
      slackInbox: () => poller!.inbox(),
      meegleItems: () => meegleView(meegle.items()),
      refreshMeegle: async () => {
        await refreshMeegle()
        return meegleView(meegle.items())
      },
      setMeegleSystem: async (ids, system) => {
        await systemPins.set(ids, system)
        const items = meegleView(meegle.items())
        server?.push({ type: 'meegle', items })
        return items
      },
      weeklyReport: {
        status: () => weeklyReport.status(),
        start: (instruction) => weeklyReport.start(instruction),
      },
      startMeegleSchedule: (id) => {
        const t = startMeegleSchedule(id, {
          ledger,
          queue,
          items: () => meegle.items(),
          options: { projectKey: mc.projectKey ?? '', frontendNode: mc.frontendNode, serverNode: mc.serverNode },
          today: localDay(Date.now()),
        })
        scheduleTasks.add(t.id)
        return t
      },
      branches: () => branches.items(),
      startMeegleDev: (id, instruction) =>
        startMeegleDev(id, instruction, {
          ledger,
          queue,
          items: () => meegle.items(),
          worktrees: () => listWorktrees(config.repos),
          ...(terminalRunner ? { say: (tid: string, text: string) => terminalRunner.say(tid, text, { fromAgentd: true }) } : {}),
        }),
      answerDecision: (id, answer, ws) =>
        answerDecision(
          id,
          answer,
          {
            ledger,
            queue,
            slack: slackFor()?.poster ?? null,
            meegle: meegleClient,
            repos: config.repos,
            resolveWorkspace: (req) => resolveWorkspace(config.repos, req),
            ...(terminalRunner
              ? { relocate: (tid, o) => terminalRunner.relocate(tid, o) }
              : {}),
          },
          ws ?? null,
        ),
      handoffTask: (id, ws, note) =>
        handoffTask(id, ws, note, {
          ledger,
          queue,
          resolveWorkspace: (req) => resolveWorkspace(config.repos, req),
          ...(terminalRunner
            ? { relocate: (tid, o) => terminalRunner.relocate(tid, o) }
            : {}),
        }),
      completeTodo: (id, reply) =>
        completeTodo(id, reply, {
          ledger,
          slack: slackFor()?.poster ?? null,
        }),
      runTodo: (id, instruction, ws) =>
        runTodo(
          id,
          instruction,
          {
            ledger,
            queue,
            cwd: config.defaultCwd,
            resolveWorkspace: (req) => resolveWorkspace(config.repos, req),
            ...(terminalRunner
              ? { relocate: (tid, o) => terminalRunner.relocate(tid, o) }
              : {}),
          },
          ws,
        ),
      terminal: {
        hook: (id, token, event, body, signal) => hub.handle(id, token, event, body as HookInput, signal),
        mcpContext: (id, token) => hub.toolContext(id, token),
        info: (id) => terminals.info(id),
        replay: (id) => terminals.replay(id),
        input: (id, data) => terminalRunner?.input(id, data) ?? terminals.write(id, data),
        resize: (id, cols, rows) => terminals.resize(id, cols, rows),
        close: (id) => terminals.kill(id),
        sessions: (taskId) => listSessions(taskId, sessionDeps),
        shellsIn: (cwd) => listShellsIn(cwd, terminals),
        openShell: ({ taskId, cwd, cols, rows, command }) =>
          openShell(
            { terminals, spawn: nodePtySpawn },
            {
              taskId,
              cwd: cwd ?? (taskId ? shellCwd(taskId) : home),
              cols,
              rows,
              command,
            },
          ),
        remove: async (id) => {
          await terminals.forget(id)
          server?.push({ type: 'terminal-removed', id })
        },
        switchModel: async (id) => terminalRunner?.switchModel(id) ?? 'next-run',
        reopen: async (id) => {
          if (!terminalRunner) throw new Error('没有开终端模式')
          return terminalRunner.reopen(id)
        },
        say: async (id, text) => {
          if (!terminalRunner) throw new Error('没有开终端模式')
          return terminalRunner.say(id, text)
        },
        interrupt: (id) => terminalRunner?.interrupt(id) ?? false,
        stopBackground: async (id) => {
          if (!terminalRunner) throw new Error('没有开终端模式')
          await terminalRunner.stopBackground(id)
        },
        confirm: (id, allow, edited, form) => {
          if (!terminalRunner) throw new Error('没有开终端模式')
          terminalRunner.confirm(id, allow, edited, form)
        },
      },
      channelMeegleIds: (channel) => channelMeegle.ids(channel),
      worktrees: {
        list: () => listWorktrees(config.repos),
        resolve: (req) => resolveWorkspace(config.repos, req),
        open: (path, app) => openWorktree(config.repos, path, app),
        // 删完马上重看一遍：没有任务的 worktree 删了不会有任务变动来触发，侧边栏那一行要及时消失
        remove: (path, force) => removeWorktree(config.repos, path, { force }).then(() => branches.soon(200)),
      },
    },
    { port: config.port },
  )
  pushState = server.pushState
  console.log(`[agentd] ${VERSION} 监听 127.0.0.1:${server.port}`)
  // 服务起来了再续跑：claude 的钩子要连回这里
  for (const t of recovered.resumed) queue.enqueue(t)
  if (recovered.resumed.length) console.log(`[agentd] 接着跑 ${recovered.resumed.length} 个上次没跑完的任务`)
  // 重启前开着、在等你接着说话的终端：重新打开，停在输入框
  if (terminalRunner && recovered.reopen.length) {
    let n = 0
    for (const id of recovered.reopen)
      await terminalRunner
        .reopen(id, REOPEN_NOTE)
        .then((r) => void (r === 'reopened' && n++))
        .catch((e: unknown) => console.log(`[agentd] 终端 ${id} 没能重新打开：${e instanceof Error ? e.message : String(e)}`))
    if (n) console.log(`[agentd] 重新打开 ${n} 个重启前开着的终端`)
  }

  let polling = false
  const pollOnce = async () => {
    if (polling) return
    polling = true
    // 新收到的消息（进了收件箱或直接生成了任务）也要推，App 才能马上显示
    const before = slackSnap()
    await poller!.tick()
    if (slackSnap() !== before) pushState()
    polling = false
  }
  // slackctl 时起实时监听；每分钟的搜索保留作补漏
  let listener: SlackctlListener | null = null
  const ensureListener = () => {
    if (listener || !slackctlBin || poller!.backendKey() !== 'slackctl') return
    listener = new SlackctlListener({
      spawn: listenerSpawn(slackctlBin),
      onEvent: (e) => {
        if (e.kind === 'message') void poller!.ingest([e.message]).then(pushState)
        // 等几秒再读：刚发的消息 history 里可能还没有
        else if (e.kind === 'own')
          setTimeout(
            () =>
              void poller!
                .checkOwnReplies({ channel: e.channel })
                .then((n) => n && pushState())
                .catch(() => {}),
            3000,
          )
        else if (e.kind === 'reconnected' || e.kind === 'connected') void pollOnce()
        else {
          poller!.reportError(e.detail, e.login)
          pushState()
        }
      },
    })
    listener.start()
    console.log('[agentd] slackctl 实时监听已启动')
  }
  void pollOnce().then(ensureListener)
  const timer = setInterval(() => void pollOnce().then(ensureListener), config.slack.pollSeconds * 1000)
  const flushTimer = setInterval(flushSlack, 5000)
  // 睡眠期间实时监听收不到推送、醒来也不会补发：一醒就搜一轮；搜索索引有延迟，30 秒后再补一轮
  const stopWake = watchWake({
    onWake: (ms) => {
      console.log(`[agentd] 系统刚唤醒（停了 ${Math.round(ms / 1000)} 秒），立即搜索一轮 Slack`)
      void pollOnce().then(ensureListener)
      setTimeout(() => void pollOnce(), 30_000)
    },
  })

  const pollCalendar = async () => {
    const before = JSON.stringify(calendar.status())
    await calendar.tick()
    if (JSON.stringify(calendar.status()) !== before) pushState()
  }
  void pollCalendar()
  const calendarTimer = setInterval(() => void pollCalendar(), config.calendar.pollSeconds * 1000)

  /** 正在跑的那一轮；同一时间只跑一轮 */
  let meegleRun: Promise<void> | null = null
  const pollMeegle = (o: { gaps?: boolean } = {}): Promise<void> => {
    if (meegleRun) return meegleRun
    const before = JSON.stringify(meegle.status())
    meegleRun = meegle
      .tick(o)
      .then(() => {
        if (JSON.stringify(meegle.status()) !== before) pushState()
        return meegle.status().status === 'ok' ? fillStoryTitles() : undefined
      })
      .finally(() => (meegleRun = null))
    return meegleRun
  }
  // 你在客户端点「立即刷新」：正在跑的那一轮（可能只拉了缺陷）跑完后，再完整拉一轮
  refreshMeegle = async () => {
    await meegleRun?.catch(() => {})
    await pollMeegle()
  }
  void pollMeegle()
  const meegleTimer = setInterval(() => void pollMeegle(), mc.pollSeconds * 1000)
  // 缺陷单独每分钟拉一次：一条查询不到 1 秒，新提给你的缺陷不用等整轮（默认 10 分钟）
  const meegleBugTimer = setInterval(() => void pollMeegle({ gaps: false }), MEEGLE_BUG_POLL_MS)
  // 登录失效时每 5 秒探一次：你跑完 meegle auth login，几秒内横幅撤掉并开始重新拉，不用干等一整轮（默认 10 分钟）
  let meegleChecking = false
  const meegleLoginCheck = setInterval(() => {
    if (meegleChecking || meegleRun || !meegle.status().login) return
    meegleChecking = true
    void meegle
      .checkLogin()
      .then((ok) => {
        if (!ok) return
        pushState()
        void pollMeegle()
      })
      .finally(() => (meegleChecking = false))
  }, MEEGLE_LOGIN_CHECK_MS)
  // 其余没读到的情况（比如启动时那一轮失败）30 秒整轮重试一次；日历登录失效时也一样，不用等满一轮（默认 5 分钟）
  const meegleLoginRetry = setInterval(() => {
    if (meegle.status().status === 'off' && !meegle.status().login) void pollMeegle()
    if (calendar.status().login) void pollCalendar()
  }, LOGIN_RETRY_MS)

  // 评论里找我的：派任务分析、拟回复。登录失效、还没读到过列表时不查
  const comments =
    meegleClient && mc.comments.enabled
      ? new MeegleCommentWatcher({
          ledger,
          client: meegleClient,
          isMyBug: (id) => meegle.items().some((i) => i.kind === 'bug' && i.id === id),
          worktrees: () => listWorktrees(config.repos),
          projectKey: mc.projectKey!,
          defaultCwd: config.defaultCwd,
          enqueue: (t) => queue.enqueue(t),
          log: (m) => console.log(m),
        })
      : null
  const commentTimer = setInterval(() => {
    if (meegle.status().status !== 'off') void comments?.tick()
  }, mc.comments.pollSeconds * 1000)

  void branches.tick()
  const branchTimer = setInterval(() => void branches.tick(), BRANCH_POLL_MS)

  // 待办里提到的 release MR：后台盯合入和生产上线，上线了自动勾掉待办
  const release = config.release && new ReleaseWatcher({
    config: config.release,
    listOpenTodos: () => ledger.listTodos({ status: 'open' }),
    setRelease: (id, watch) => void ledger.setTodoRelease(id, watch),
    complete: (id) => void ledger.completeTodo(id),
    cwd: paths.root,
  })
  // agent 提的 MR：合入、部署有进展就接着它的会话，去 Meegle 推进状态、写评论
  const mrs = new MrFollower({
    ledger,
    releaseNode: config.meegle.releaseNode,
    cwd: paths.root,
    enqueue: (t) => queue.enqueue(t),
    log: (m) => console.log(m),
  })
  void release?.tick()
  void mrs.tick()
  const releaseTimer = setInterval(() => {
    void release?.tick()
    void mrs.tick()
  }, RELEASE_POLL_MS)

  // 任务在等的审批：有结果了接着那个任务的会话做
  const approvals = new ApprovalWatcher({
    ledger,
    instance: approvalInstance,
    objects: objectClient(),
    enqueue: (t) => queue.enqueue(t),
    log: (m) => console.log(m),
  })
  void approvals.tick()
  const approvalTimer = setInterval(() => void approvals.tick(), APPROVAL_POLL_MS)

  // 因为断网、睡眠失败的任务：网络恢复后自动接着跑
  const networkRetry = new NetworkRetry({
    ledger,
    awake: systemAwake,
    reachable: () => anthropicReachable(),
    retry: (id) =>
      retryTask(id, {
        ledger,
        enqueue: (t) => queue.enqueue(t),
        closeTerminal: (tid) => terminals.kill(tid),
      }),
    log: (m) => console.log(m),
  })
  const tickNetworkRetry = () => void networkRetry.tick().then((n) => n && pushState())
  tickNetworkRetry()
  const networkRetryTimer = setInterval(tickNetworkRetry, NETWORK_RETRY_POLL_MS)

  // 定时待办：到点推一次，App 弹系统通知；启动时先补上停机期间错过的
  ledger.fireDueReminders()
  const reminderTimer = setInterval(() => ledger.fireDueReminders(), REMINDER_POLL_MS)

  // 周报：每分钟看一次到点没有；启动时先补上停机期间错过的（只补本周）
  const tickWeeklyReport = () => {
    if (weeklyReport.tick()) pushState()
  }
  tickWeeklyReport()
  const weeklyReportTimer = setInterval(tickWeeklyReport, WEEKLY_REPORT_POLL_MS)

  // 从你的纠正和回答里学：卡片怎么答的、草稿怎么改的、你在 Slack 怎么回的
  const learner = new Learner({
    ledger,
    ask: sdkAsk(() => config.learning.model),
    enabled: () => config.learning.enabled,
    slack: () => poller!.connection(),
    log: (m) => console.log(m),
  })
  const learnTimer = setInterval(() => void learner.tick(), LEARN_POLL_MS)

  const pollUsage = () => void usage.tick().then((changed) => changed && pushState())
  pollUsage()
  const usageTimer = setInterval(pollUsage, USAGE_POLL_MS)

  // config.yaml 改了就重新读：能直接生效的就地换上，其余的提示要重启
  const stopWatch = watchConfig(paths, config, {
    onApplied: (keys) => {
      if (keys.includes('maxConcurrency')) queue.setMaxConcurrency(config.maxConcurrency)
      if (keys.includes('protectedBranches')) writeProtectedBranches(hooksDir, config.protectedBranches)
      console.log(`[agentd] config.yaml 已生效：${keys.join(', ')}`)
      pushState()
    },
    onNeedRestart: (keys) => console.log(`[agentd] config.yaml 里 ${keys.join(', ')} 要重启 agentd 才生效`),
    onError: (e) => console.log(`[agentd] config.yaml 没有生效：${e.message}`),
  })

  const shutdown = async () => {
    console.log('[agentd] 正在退出')
    // 运行中的记为中断、排队的保持原状；都记进 recovery.json，下次启动接着跑
    stopWatch()
    rememberInterrupted(recoveryFile, queue.ids(), terminalRunner?.idleTerminals() ?? [])
    clearInterval(timer)
    clearInterval(flushTimer)
    stopWake()
    clearInterval(calendarTimer)
    clearInterval(meegleTimer)
    clearInterval(meegleLoginRetry)
    clearInterval(meegleLoginCheck)
    clearInterval(meegleBugTimer)
    clearInterval(commentTimer)
    clearInterval(branchTimer)
    clearInterval(usageTimer)
    clearInterval(releaseTimer)
    clearInterval(approvalTimer)
    clearInterval(networkRetryTimer)
    clearInterval(reminderTimer)
    clearInterval(weeklyReportTimer)
    clearInterval(learnTimer)
    learner.stop()
    branches.stop()
    listener?.stop()
    queue.shutdown(SHUTDOWN)
    // 做完在等你接着聊的终端不在队列里，一并结束
    await (terminalRunner?.shutdown() ?? terminals.killAll()).catch(() => {})
    // 攒着还没处理的消息落成排队任务（队列已停，不会开跑），下次启动时接着跑
    await poller!.flushDue(true).catch(() => {})
    await server.close()
    setTimeout(() => process.exit(0), 2000).unref()
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
}

/** 从终端读一行，不回显（用于输入 token）。 */
async function readSecret(prompt: string): Promise<string> {
  process.stdout.write(prompt)
  if (!process.stdin.isTTY) {
    let data = ''
    for await (const chunk of process.stdin) data += chunk
    return data.trim()
  }
  process.stdin.setRawMode(true)
  process.stdin.resume()
  return new Promise((resolve) => {
    let buf = ''
    const onData = (b: Buffer) => {
      for (const ch of b.toString('utf8')) {
        if (ch === '\r' || ch === '\n') {
          process.stdin.setRawMode(false)
          process.stdin.pause()
          process.stdin.off('data', onData)
          process.stdout.write('\n')
          resolve(buf.trim())
          return
        }
        if (ch === '\u0003') process.exit(130)
        if (ch === '\u007f') buf = buf.slice(0, -1)
        else buf += ch
      }
    }
    process.stdin.on('data', onData)
  })
}

async function slackCommand(sub: string | undefined): Promise<void> {
  if (sub === 'login') {
    const token = await readSecret('粘贴 Slack User OAuth Token（xoxp-…，不会显示）：')
    if (!token.startsWith('xoxp-')) throw new Error('需要 xoxp- 开头的 User OAuth Token')
    const who = await new SlackClient(token).authTest()
    await saveSlackToken(token)
    console.log(`已保存到钥匙串：${who.team} / ${who.userId}。agentd 下一轮轮询会自动启用 Slack。`)
    return
  }
  if (sub === 'status') {
    const token = await readSlackToken()
    if (!token) return console.log('未配置 Slack token')
    const who = await new SlackClient(token).authTest()
    return console.log(`已配置：${who.team} / ${who.userId}`)
  }
  if (sub === 'logout') {
    await deleteSlackToken()
    return console.log('已从钥匙串删除 Slack token')
  }
  throw new Error('用法：agentd slack login | status | logout')
}

async function approvalCommand(sub: string | undefined): Promise<void> {
  configureApproval((await loadConfig(resolvePaths(homedir()))).approval)
  if (sub === 'login') {
    await approvalLogin()
    const r = (await approvalRpc('tools/list')) as { tools?: unknown[] }
    console.log(`已登录审批系统，凭据存进钥匙串；MCP 提供 ${r.tools?.length ?? 0} 个工具（agentd approval tools 查看）`)
    return
  }
  if (sub === 'status') {
    const c = await readApprovalCreds()
    if (!c) return console.log('未登录审批系统')
    const r = (await approvalRpc('tools/list')) as { tools?: unknown[] }
    const exp = c.expiresAt ? new Date(c.expiresAt).toLocaleString() : '未知'
    return console.log(`已登录（access token 到期：${exp}，${c.refreshToken ? '可自动续期' : '不能自动续期'}），MCP 可用，${r.tools?.length ?? 0} 个工具`)
  }
  if (sub === 'tools') {
    const r = (await approvalRpc('tools/list')) as { tools?: unknown[] }
    return console.log(JSON.stringify(r.tools ?? [], null, 2))
  }
  if (sub === 'logout') {
    await deleteApprovalCreds()
    return console.log('已从钥匙串删除审批系统凭据')
  }
  throw new Error('用法：agentd approval login | status | tools | logout')
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'run'
  if (cmd === 'run') return runDaemon()
  if (cmd === 'install') {
    await ensureDataDir(resolvePaths(homedir()))
    const file = await installLaunchd({
      nodePath: process.execPath,
      mainPath: fileURLToPath(import.meta.url),
      home: homedir(),
      path: process.env.PATH ?? '/usr/bin:/bin',
    })
    console.log(`已安装并启动：${file}`)
    return
  }
  if (cmd === 'slack') return slackCommand(process.argv[3])
  if (cmd === 'approval') return approvalCommand(process.argv[3])
  if (cmd === 'uninstall') {
    await uninstallLaunchd(homedir())
    console.log('已停止并移除 launchd 托管')
    return
  }
  console.error('用法：agentd run | install | uninstall | slack login | slack status | slack logout | approval login | approval status | approval tools | approval logout')
  process.exit(2)
}

main().catch((e: unknown) => {
  console.error(`[agentd] ${e instanceof Error ? e.message : String(e)}`)
  process.exit(1)
})
