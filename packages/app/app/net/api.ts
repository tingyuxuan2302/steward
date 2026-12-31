import type { ActivityItem, AgentState, BranchStatus, Attachment, ChangedFile, CommittedChanges, FileDiff, CalendarEvent, Decision, StoryInfo, Task, TaskDetail, TaskStatus, TerminalSession, Todo, TranscriptPage, MeegleItem, WorkspaceRequest, Worktree, MeegleSystem, SkillEntry, ClaudeSession } from '../../../protocol/src/index'

/** 回溯每页条数 */
export const HISTORY_PAGE = 50

export type ApiErrorKind = 'offline' | 'unauthorized' | 'bad_request' | 'server'

export class ApiError extends Error {
  constructor(
    public kind: ApiErrorKind,
    message: string,
  ) {
    super(message)
  }
}

/** 列哪儿的 skill：已有的任务，或还没有任务的 worktree */
export type SkillsAt = { task: string } | { path: string }

export interface Api {
  state(): Promise<AgentState>
  activity(before?: number): Promise<ActivityItem[]>
  /** 流水页要的：最近的任务进展，不混待办、决定、拦截；老版本 agentd 不认这个参数，返回的是混着的最近流水 */
  taskActivity(): Promise<ActivityItem[]>
  /** 还没处理的失败任务，每个任务最近一条失败流水，不限今天；老版本 agentd 不认这个参数，返回的是最近的流水 */
  openFailures(): Promise<ActivityItem[]>
  /** 从「待你处理」删掉这几条（挂任务的连同该任务更早的一起），返回被标记的流水；老版本 agentd 没有 */
  dismissActivity(ids: number[]): Promise<ActivityItem[]>
  tasks(status?: TaskStatus[]): Promise<Task[]>
  /** 侧边栏常驻的任务（没被移除的），新的在前；老版本 agentd 没有 */
  sidebarTasks(): Promise<Task[]>
  /** 侧边栏里各 worktree 的 git 状态；老版本 agentd 没有 */
  branches(): Promise<BranchStatus[]>
  /** worktree 里未提交的改动（只认侧边栏和 config.yaml 里的 worktree）；老版本 agentd 没有 */
  changes(path: string): Promise<ChangedFile[]>
  /** 本分支已提交、还没进基准分支的改动（MR 对比）；base 为 MR 目标分支，不给由 agentd 自己找；老版本 agentd 没有 */
  committedChanges(path: string, base?: string | null): Promise<CommittedChanges>
  /** 一个改动文件的 diff：不给 since 是未提交的（相对 HEAD），给了是 since 到 HEAD 的已提交改动 */
  changeDiff(path: string, file: string, committed?: { since: string; oldFile: string | null }): Promise<FileDiff>
  /** 从侧边栏移除（任务和历史都留着）；还在跑的会被拒 */
  dismissTask(id: string): Promise<Task>
  /** 做完了等你过目的任务；老版本 agentd 没有 */
  unreviewedTasks(): Promise<Task[]>
  /** 在等别人回话的任务不用再等了：记为做完 */
  finishWaiting(id: string): Promise<Task>
  /** 撤回完成：「已完成」的任务回到你记为完成之前的状态 */
  reopenTask(id: string): Promise<Task>
  /** 回溯：按关键词搜任务，新的在前；before 为上一页最后一条的 createdAt */
  searchTasks(q: string, before?: string): Promise<Task[]>
  task(id: string): Promise<TaskDetail>
  transcript(id: string, offset: number, limit?: number): Promise<TranscriptPage>
  /** workspace 不给就在 agentd 的默认目录（家目录）里跑；slack 是绑定的 Slack 消息链接，agent 用 reply_slack 回到那里；model 不给就用默认模型 */
  createTask(prompt: string, workspace?: WorkspaceRequest | null, slack?: string | null, clientId?: string | null, side?: boolean, model?: string | null): Promise<Task>
  /** config.yaml 里仓库的全部 worktree；老版本 agentd 没有这个接口 */
  worktrees(): Promise<Worktree[]>
  /** Slack 需求群绑定的 Meegle 需求号；老版本 agentd 没有这个接口 */
  channelMeegleIds(channel: string): Promise<{ meegleIds: string[] }>
  /** 在 Finder 里打开一个 worktree */
  openWorktree(path: string, app: 'finder'): Promise<{ ok: boolean }>
  /** 删掉 worktree（分支保留）；返回从侧边栏移除的那些任务。有未提交改动时要 force */
  removeWorktree(path: string, force: boolean): Promise<Task[]>
  cancel(id: string): Promise<{ ok: boolean }>
  /** 出错、中断或取消的任务重新跑：会话开起来过就接着跑，没开起来就从头跑原来的话 */
  retryTask(id: string): Promise<Task>
  /** 一件事「确认完成」：名下的对话、待办、在等的一起收掉；kept 是还没到点、留着的提醒 */
  finishThing(thing: { storyId: string | null; taskIds: string[]; todoIds: string[] }): Promise<{ kept: number; stories: Record<string, StoryInfo> }>
  /** 撤回需求的「确认完成」 */
  reopenStory(id: string): Promise<{ kept: number; stories: Record<string, StoryInfo> }>
  /** 换任务的模型；applied 说明何时生效（终端开着且空闲时立即重起 claude） */
  setTaskModel(id: string, model: string): Promise<{ task: Task; applied: 'next-run' | 'after-turn' | 'restarted' }>
  /** 关掉任务的终端（结束 claude 进程，输出留着可回看） */
  closeTerminal(id: string): Promise<{ ok: boolean }>
  /** claude 的终端关了：agentd 带钩子接着这个会话重起（别在 shell 里自己 claude --resume，agentd 看不到） */
  reopenTerminal(id: string): Promise<{ ok: boolean; result: 'already' | 'reopened' }>
  /** 对话模式发一句话：终端开着就打进去回车，关了就带着它接着会话重起 */
  sendMessage(id: string, text: string): Promise<{ ok: boolean; result: 'sent' | 'resumed' }>
  /** 原样按键发给开着的 claude 终端（数字选选项、Esc 关框） */
  /** dialog：答的是哪个框（terminalDialog.at），框已经换了 agentd 会拒绝，免得按到别的上面 */
  sendKeys(id: string, keys: string, dialog?: string): Promise<{ ok: boolean }>
  /** 停下它：在跑就打断这一轮，在排队、压缩、启动就取消；由 agentd 按当时的状态决定。老版本 agentd 没有这个接口 */
  interrupt(id: string): Promise<{ ok: boolean; result: 'interrupted' | 'cancelled' }>
  /** 停止等后台：关掉 claude 和它起的后台命令，对话留着；老版本 agentd 没有这个接口 */
  stopBackground(id: string): Promise<{ ok: boolean }>
  /** 输入框打「/」时可调起的 skill 和命令（含所在目录的项目级）；还没有任务的新对话给 worktree 路径。老版本 agentd 没有这个接口 */
  skills(at: SkillsAt): Promise<SkillEntry[]>
  /** 本机 claude 存过、还没挂在任务上的会话，新的在前（输入框 /resume 挑一个接着聊）；老版本 agentd 没有这个接口 */
  claudeSessions(): Promise<ClaudeSession[]>
  /** 把一个已有的 claude 会话导入成任务：agentd 带钩子 --resume 重起它，返回这个任务（已经导过的直接还那条） */
  importClaudeSession(sessionId: string): Promise<Task>
  /** 回答 claude 在终端里弹的确认框（task.pendingConfirm）：允许或拒绝；edited 是确认卡上改过的正文（Slack 消息），和原文不同就按改后的发 */
  /** form：答的是 MCP 表单（pendingConfirm.form）：id 是 toolUseId，values 是填的值 */
  confirmTool(id: string, allow: boolean, edited?: string, form?: { id: string; values: Record<string, unknown> }): Promise<{ ok: boolean; task: Task }>
  /** 某个任务的终端会话（claude 在前）；不给 taskId 是不挂任务的 shell */
  terminals(taskId?: string | null): Promise<TerminalSession[]>
  /** 某个 worktree 里开着的 shell，不管从哪条对话开的（对话移除了也在）；老版本 agentd 不认 cwd，返回的是全局 shell */
  terminalsIn(cwd: string): Promise<TerminalSession[]>
  /** 开一个 shell：挂任务时在任务目录里，否则在 cwd（默认家目录） */
  /** command：开好后自动执行的一条命令 */
  openTerminal(o: { taskId?: string | null; cwd?: string | null; command?: string }): Promise<TerminalSession>
  /** 结束 shell 并移除它的页签 */
  removeTerminal(id: string): Promise<{ ok: boolean }>
  decisions(status?: 'pending' | 'answered'): Promise<Decision[]>
  /** 某个任务的全部卡片（含已收掉的）；老版本 agentd 不认 task 参数，会返回所有任务的，调用方要再按 taskId 过滤 */
  taskDecisions(taskId: string): Promise<Decision[]>
  /** workspace：确认开发时换了 worktree（不换不传） */
  answerDecision(
    id: string,
    action: 'send' | 'instruct' | 'dismiss' | 'develop',
    text: string | null,
    workspace?: WorkspaceRequest | null,
    /** 开发确认附带问题的回答，和 decision.openQuestions 一一对应 */
    openAnswers?: string[],
  ): Promise<Decision>
  todos(status?: 'open' | 'done'): Promise<Todo[]>
  /** 手动加一条待办；decisionId：从待你决定加的，任务/回复会话/原消息跟着它；taskId：在这条对话里标记的；remindAt：ISO 时间，到点提醒 */
  createTodo(t: { title: string; detail?: string | null; decisionId?: string | null; taskId?: string | null; remindAt?: string | null }): Promise<Todo>
  /** 改提醒时间，null 取消提醒 */
  remindTodo(id: string, remindAt: string | null): Promise<Todo>
  completeTodo(id: string, reply: string | null): Promise<Todo>
  runTodo(id: string, instruction: string | null, workspace?: WorkspaceRequest | null): Promise<Todo>
  /** 任务换个 worktree 接着干：在那里另起一个任务（返回它），原任务收尾；老版本 agentd 没有这个接口 */
  handoffTask(id: string, workspace: WorkspaceRequest, note: string | null): Promise<Task>
  reopenTodo(id: string): Promise<Todo>
  calendar(): Promise<CalendarEvent[]>
  /** 老版本 agentd 没有这个接口 */
  meegle(): Promise<MeegleItem[]>
  /** 让 agentd 立即完整拉一轮，拉完返回最新列表（十几秒） */
  refreshMeegle(): Promise<MeegleItem[]>
  /** Meegle 需求「开始开发」：它按 kickstart 出计划、起分支名，交你在「待你处理」里确认后建 worktree 开发 */
  developMeegle(id: string, instruction: string | null): Promise<Task>
  /** 手动写本周周报（节假日提前写 / 重写）；正在写时 409 */
  writeWeeklyReport(instruction: string | null): Promise<Task>
  /** 漏排期需求「AI 排期」：派一个任务估好前端排期写进 Meegle */
  scheduleMeegle(id: string): Promise<Task>
  /** 把缺陷手动标成新 / 老系统（null 恢复成猜的）；返回标完的整份列表 */
  setMeegleSystem(ids: string[], system: MeegleSystem | null): Promise<MeegleItem[]>
  /** 把一个文件传给 agentd 落盘，拿回本机路径 */
  uploadAttachment(file: Blob, name: string): Promise<Attachment>
}

export function createApi(o: { baseUrl: string; token: string }): Api {
  async function call<T>(method: string, path: string, body?: unknown, raw?: { body: Blob; headers: Record<string, string> }): Promise<T> {
    let res: Response
    try {
      res = await fetch(`${o.baseUrl}${path}`, {
        method,
        headers: { authorization: `Bearer ${o.token}`, ...(raw ? raw.headers : { 'content-type': 'application/json' }) },
        body: raw ? raw.body : body === undefined ? undefined : JSON.stringify(body),
      })
    } catch (e) {
      throw new ApiError('offline', e instanceof Error ? e.message : String(e))
    }
    const data = (await res.json().catch(() => null)) as { error?: string } | null
    if (res.status === 401) throw new ApiError('unauthorized', 'token 无效')
    if (res.status >= 400 && res.status < 500) throw new ApiError('bad_request', data?.error ?? `HTTP ${res.status}`)
    if (!res.ok) throw new ApiError('server', data?.error ?? `HTTP ${res.status}`)
    return data as T
  }
  return {
    state: () => call('GET', '/api/state'),
    activity: (before) => call('GET', `/api/activity?limit=100&skip=action${before === undefined ? '' : `&before=${before}`}`),
    taskActivity: () => call('GET', '/api/activity?limit=200&only=task'),
    openFailures: () => call('GET', '/api/activity?failed=1'),
    dismissActivity: (ids) => call('POST', '/api/activity/dismiss', { ids }),
    tasks: (status) => call('GET', `/api/tasks${status?.length ? `?status=${status.join(',')}` : ''}`),
    sidebarTasks: () => call('GET', '/api/tasks?sidebar=1'),
    branches: () => call('GET', '/api/branches'),
    changes: (path) => call('GET', `/api/changes?path=${encodeURIComponent(path)}`),
    committedChanges: (path, base) => call('GET', `/api/changes/committed?path=${encodeURIComponent(path)}${base ? `&base=${encodeURIComponent(base)}` : ''}`),
    changeDiff: (path, file, committed) =>
      call(
        'GET',
        `/api/changes/diff?path=${encodeURIComponent(path)}&file=${encodeURIComponent(file)}${
          committed ? `&since=${committed.since}${committed.oldFile ? `&old=${encodeURIComponent(committed.oldFile)}` : ''}` : ''
        }`,
      ),
    dismissTask: (id) => call('POST', `/api/tasks/${encodeURIComponent(id)}/dismiss`),
    finishWaiting: (id) => call('POST', `/api/tasks/${encodeURIComponent(id)}/finish`),
    reopenTask: (id) => call('POST', `/api/tasks/${encodeURIComponent(id)}/reopen`),
    unreviewedTasks: () => call('GET', '/api/tasks?unreviewed=1'),
    searchTasks: (q, before) =>
      call('GET', `/api/tasks?limit=${HISTORY_PAGE}${q ? `&q=${encodeURIComponent(q)}` : ''}${before ? `&before=${encodeURIComponent(before)}` : ''}`),
    task: (id) => call('GET', `/api/tasks/${encodeURIComponent(id)}`),
    transcript: (id, offset, limit = 100) => call('GET', `/api/tasks/${encodeURIComponent(id)}/transcript?offset=${offset}&limit=${limit}`),
    createTask: (prompt, workspace, slack, clientId, side, model) =>
      call('POST', '/api/tasks', { prompt, ...(workspace ? { workspace } : {}), ...(slack ? { slack } : {}), ...(clientId ? { clientId } : {}), ...(side ? { side } : {}), ...(model ? { model } : {}) }),
    finishThing: (thing) => call('POST', '/api/things/finish', thing),
    reopenStory: (id) => call('POST', `/api/stories/${encodeURIComponent(id)}/reopen`),
    worktrees: () => call('GET', '/api/worktrees'),
    channelMeegleIds: (channel) => call('GET', `/api/slack/channel-meegle?channel=${encodeURIComponent(channel)}`),
    openWorktree: (path, app) => call('POST', '/api/open', { path, app }),
    removeWorktree: (path, force) => call('POST', '/api/worktrees/remove', { path, force }),
    cancel: (id) => call('POST', `/api/tasks/${encodeURIComponent(id)}/cancel`),
    retryTask: (id) => call('POST', `/api/tasks/${encodeURIComponent(id)}/retry`),
    setTaskModel: (id, model) => call('POST', `/api/tasks/${encodeURIComponent(id)}/model`, { model }),
    closeTerminal: (id) => call('POST', `/api/tasks/${encodeURIComponent(id)}/terminal/close`),
    reopenTerminal: (id) => call('POST', `/api/tasks/${encodeURIComponent(id)}/terminal/open`),
    sendMessage: (id, text) => call('POST', `/api/tasks/${encodeURIComponent(id)}/message`, { text }),
    sendKeys: (id, keys, dialog) => call('POST', `/api/tasks/${encodeURIComponent(id)}/message`, { keys, ...(dialog ? { dialog } : {}) }),
    interrupt: (id) => call('POST', `/api/tasks/${encodeURIComponent(id)}/interrupt`),
    stopBackground: (id) => call('POST', `/api/tasks/${encodeURIComponent(id)}/background/stop`),
    skills: (at) => call('GET', 'task' in at ? `/api/skills?task=${encodeURIComponent(at.task)}` : `/api/skills?path=${encodeURIComponent(at.path)}`),
    claudeSessions: () => call('GET', '/api/claude-sessions'),
    importClaudeSession: (sessionId) => call('POST', '/api/claude-sessions/import', { sessionId }),
    confirmTool: (id, allow, edited, form) =>
      call('POST', `/api/tasks/${encodeURIComponent(id)}/confirm`, { allow, ...(edited === undefined ? {} : { edited }), ...(form ? { form } : {}) }),
    terminals: (taskId) => call('GET', `/api/terminals${taskId ? `?task=${encodeURIComponent(taskId)}` : ''}`),
    terminalsIn: (cwd) => call('GET', `/api/terminals?cwd=${encodeURIComponent(cwd)}`),
    openTerminal: (o) =>
      call('POST', '/api/terminals', { ...(o.taskId ? { taskId: o.taskId } : {}), ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.command ? { command: o.command } : {}) }),
    removeTerminal: (id) => call('DELETE', `/api/terminals/${encodeURIComponent(id)}`),
    decisions: (status = 'pending') => call('GET', `/api/decisions?status=${status}`),
    taskDecisions: (taskId) => call('GET', `/api/decisions?task=${encodeURIComponent(taskId)}`),
    answerDecision: (id, action, text, workspace, openAnswers) =>
      call(
        'POST',
        `/api/decisions/${encodeURIComponent(id)}`,
        action === 'dismiss'
          ? { action }
          : action === 'develop'
            ? { action, text, ...(workspace ? { workspace } : {}), ...(openAnswers?.length ? { openAnswers } : {}) }
            : { action, text },
      ),
    todos: (status = 'open') => call('GET', `/api/todos?status=${status}`),
    handoffTask: (id, workspace, note) => call('POST', `/api/tasks/${encodeURIComponent(id)}/handoff`, { workspace, ...(note ? { note } : {}) }),
    runTodo: (id, instruction, workspace) =>
      call('POST', `/api/todos/${encodeURIComponent(id)}`, { action: 'run', ...(instruction ? { instruction } : {}), ...(workspace ? { workspace } : {}) }),
    reopenTodo: (id) => call('POST', `/api/todos/${encodeURIComponent(id)}`, { action: 'reopen' }),
    createTodo: (t) => call('POST', '/api/todos', t),
    remindTodo: (id, remindAt) => call('POST', `/api/todos/${encodeURIComponent(id)}`, { action: 'remind', remindAt }),
    calendar: () => call('GET', '/api/calendar'),
    meegle: () => call('GET', '/api/meegle'),
    refreshMeegle: () => call('POST', '/api/meegle/refresh'),
    developMeegle: (id, instruction) => call('POST', `/api/meegle/${encodeURIComponent(id)}/develop`, instruction ? { instruction } : {}),
    writeWeeklyReport: (instruction) => call('POST', '/api/weekly-report', instruction ? { instruction } : {}),
    scheduleMeegle: (id) => call('POST', `/api/meegle/${encodeURIComponent(id)}/schedule`, {}),
    setMeegleSystem: (ids, system) => call('POST', '/api/meegle/system', { ids, system }),
    uploadAttachment: (file, name) =>
      call('POST', '/api/attachments', undefined, {
        body: file,
        headers: { 'content-type': file.type || 'application/octet-stream', 'x-filename': encodeURIComponent(name) },
      }),
    completeTodo: (id, reply) => call('POST', `/api/todos/${encodeURIComponent(id)}`, reply ? { action: 'done', reply } : { action: 'done' }),
  }
}
