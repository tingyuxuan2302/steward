// 客户端与 agentd 之间共享的类型。只放类型和常量，不引入任何运行时依赖（NSH 客户端按相对路径引用）。

/**
 * waiting_reply：这一轮停下来等别人（Slack 上问了对方、要东西）回话，没做完
 * waiting_you：它这边做完了，但留了要你本人跟进的事（待办）；你勾掉待办或手动标记完成才算「已完成」
 */
export type TaskStatus =
  | "queued"
  | "running"
  | "waiting_decision"
  | "waiting_reply"
  | "waiting_you"
  | "done"
  | "failed"
  | "cancelled";
/** meegle：Meegle 工作项下有人评论找你 */
export type TaskSource = "adhoc" | "slack" | "meegle";

/** 回复发到哪个 Meegle 工作项的评论区、@ 谁 */
export interface MeegleCommentTarget {
  workItemId: string;
  /** 工作项链接 */
  url: string;
  /** 这批评论里最后一条的时间（毫秒）：之后我回过就不再自动回 */
  at: number;
  /** 要回的人，发送时逐个真 @ */
  to: { userKey: string; name: string; email: string }[];
}

/** 任务由什么触发；Slack 任务带着回复目标 */
export interface SlackTrigger {
  kind: "slack";
  channel: string;
  channelName: string;
  isDm: boolean;
  ts: string;
  /** 回复发到哪个线程；私信里的顶层消息为 null（直接回在私信里） */
  replyThreadTs: string | null;
  permalink: string;
  userId: string;
  userName: string;
  playbookId: string;
  model: string | null;
}

/**
 * 任务为什么还在排队：paused 你暂停了；asleep 电脑没真醒着；same_object 同一件事（objectKey）的上一个任务还在跑；
 * limit 同时执行的任务到 maxConcurrency 了；compacting 已经轮到它，上下文快满了、正在先压缩
 */
export type QueuedFor = "paused" | "asleep" | "same_object" | "limit" | "compacting";

export interface Task {
  id: string;
  source: TaskSource;
  objectKey: string | null;
  prompt: string;
  status: TaskStatus;
  summary: string | null;
  /** agent 最终回复全文（做了什么、剩下什么） */
  result: string | null;
  error: string | null;
  sessionId: string | null;
  /** 用户回答决定后，续跑时发给 agent 的话 */
  resumePrompt: string | null;
  trigger: SlackTrigger | null;
  /** 不是 Slack 触发的任务（手动派活、确认开发后另起的任务）绑定的 Slack 会话：reply_slack 回到这里 */
  replyTarget: ReplyTarget | null;
  /** Meegle 评论触发的任务：回复发到哪、@ 谁；其余任务为 null，老版本 agentd 没有 */
  commentTarget?: MeegleCommentTarget | null;
  cwd: string;
  /** 派活时定下的 worktree；有值时 cwd 就是它的 path，agent 不准另开 worktree、不准切分支 */
  workspace: Workspace | null;
  /**
   * 这个任务用的 Claude 模型：开跑时定下（剧本指定的或 config.yaml 的默认），你切换后是新选的，
   * 跑起来后以会话日志里实际回复的模型为准；还没跑过的为 null、老版本 agentd 没有（都按 AgentState.defaultModel 显示）
   */
  model?: string | null;
  /** 在等谁回什么（agent 用 wait_for_reply 声明，例如「小林：给一个有画像的客户编号」）；新一轮开跑时清空。老版本 agentd 没有 */
  waitingFor?: string | null;
  /** 这一轮说完了、在等后台活（后台命令、Monitor 监听、后台子 agent）回来再接着做：值是在等什么；它重新动起来或不再运行时清空。老版本 agentd 没有 */
  waitingBackground?: string | null;
  /** 排队中（queued）时在等什么；不再排队时清空，刚入队还没判定时为 null。老版本 agentd 没有 */
  queuedFor?: QueuedFor | null;
  /** 从侧边栏移除的时间（只是不在侧边栏显示，任务和历史都还在）；再次开跑时清空。老版本 agentd 没有 */
  dismissedAt?: string | null;
  /** claude 在终端里弹了确认框等你点头（护栏要求你确认的操作，例如用你的身份发 Slack）；点了、这一轮结束或任务不再运行时清空。老版本 agentd 没有 */
  pendingConfirm?: PendingConfirm | null;
  /**
   * claude 的终端此刻停在一个框上等你（MCP 要你填的表单、工具权限确认、启动时的确认）：这些不进会话日志，
   * 只画在终端里；agentd 看终端画面认出来。框关掉、终端退出时清空。老版本 agentd 没有
   */
  terminalDialog?: TerminalDialog | null;
  /** 当前上下文占用的 token 数：会话日志里最近一条主线 assistant 回复的输入（含缓存读写）+ 输出；没跑过为 null、老版本 agentd 没有 */
  contextTokens?: number | null;
  /**
   * 做完（done）后你看过、确认没问题的时间：为 null 时任务在「待你处理」，确认了才进「已完成」；
   * 再跑一轮时清空。老版本 agentd 没有（undefined，按已确认算）
   */
  reviewedAt?: string | null;
  /**
   * 你手动记为「已完成」之前它在什么状态（等待回复 / 待你跟进 / 待你处理的 done）：撤回完成时回到这里；
   * 不是你手动了结的、或又跑过一轮的为 null。老版本 agentd 没有
   */
  undoStatus?: TaskStatus | null;
  /**
   * 最近一次是被谁的哪条消息叫醒的（等回复时对方在 Slack 回了、同一会话又来了消息）：
   * 每次重新排队时改写，不是被消息叫醒的（你回答决定、审批结果等）记 null。老版本 agentd 没有
   */
  wokenBy?: WokenBy | null;
  /** Slack 任务放开了精简环境（待办交给它在原对话里接着做）：按完整环境起 claude。老版本 agentd 没有 */
  fullEnv?: boolean;
  /** 在需求页里「＋ 新对话」开的附属对话：不占今日 TODO，也不影响需求的状态。老版本 agentd 没有 */
  side?: boolean;
  costUsd: number | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/** 叫醒任务的那条消息 */
export interface WokenBy {
  from: string;
  /** 正文，截断过；几条一起到的按时间拼起来 */
  text: string;
  /** 消息发出的时间（ISO） */
  at: string;
  permalink: string;
}

/** 终端画面上等你回答的框 */
export interface TerminalDialog {
  /** 弹框的 MCP 服务名（「MCP server “ops-console” requests your input」里的 ops-console）；claude 自己的框为 null */
  from: string | null;
  /** 框里的文字（去掉了标题行和底栏按键说明），截断过 */
  text: string;
  at: string;
}

/** MCP 表单里的一项 */
export interface FormField {
  name: string;
  label: string;
  description: string | null;
  required: boolean;
  type: "boolean" | "string" | "number" | "integer" | "select" | "multi";
  /** select / multi 的候选项 */
  options?: { value: string; label: string }[];
  default: boolean | string | number | string[] | null;
}

/** MCP 服务要你填的表单（elicitation），例如 ops-console 写线上环境前的确认 */
export interface ConfirmForm {
  /** 弹表单的 MCP 服务名 */
  from: string;
  fields: FormField[];
}

/** 终端里等你确认的一次工具调用，或 MCP 要你填的表单（form 有值） */
export interface PendingConfirm {
  tool: string;
  toolUseId: string | null;
  /** 为什么要你确认 */
  reason: string;
  /** 要做的事（例如发给谁、发什么），截断过 */
  detail: string;
  /** 可以改了再发的正文（Slack 消息的 message）：value 是完整原文，rest 是其余参数（发给谁），给人看。老版本 agentd 没有 */
  edit?: { field: string; value: string; rest: string } | null;
  /** MCP 要你填的表单：tool 是服务名，detail 是它的说明，toolUseId 是表单自己的 id。老版本 agentd 没有 */
  form?: ConfirmForm | null;
  at: string;
}

export type ActionKind = "bash" | "mcp" | "browser";

/** pending：已发起未回填；unknown：agentd 中断，不知道是否生效 */
export type ActionStatus = "pending" | "ok" | "error" | "unknown" | "blocked";

export interface Action {
  id: number;
  taskId: string;
  kind: ActionKind;
  tool: string;
  toolUseId: string | null;
  status: ActionStatus;
  inputSummary: string;
  input: string;
  output: string | null;
  outputTruncated: boolean;
  link: string | null;
  blocked: boolean;
  blockReason: string | null;
  at: string;
}

export type ActivityKind =
  | "task_created"
  | "task_done"
  | "task_waiting"
  | "task_waiting_you"
  | "task_failed"
  | "task_cancelled"
  | "action"
  | "action_failed"
  | "blocked"
  | "paused"
  | "resumed"
  | "decision_requested"
  | "decision_answered"
  | "todo_added"
  | "todo_done"
  | "todo_reopened"
  | "todo_reminded";

export interface ActivityItem {
  id: number;
  at: string;
  kind: ActivityKind;
  taskId: string | null;
  /** 所属任务的来源；与任务无关的流水（总开关等）为 null */
  source: TaskSource | null;
  text: string;
  link: string | null;
  /** 你在「待你处理」里删掉了：不再提醒，流水里还留着；老版本 agentd 没有 */
  dismissed?: boolean;
}

/** 外部服务（Slack / 日历 / Meegle）的接入状态 */
export interface ServiceStatus {
  status: "off" | "ok" | "error";
  detail: string | null;
  /** 登录失效（没登录、令牌过期或被吊销）时要你在终端跑的登录命令；其余情况没有。老版本 agentd 没有这个字段 */
  login?: string | null;
}

export interface AgentState {
  paused: boolean;
  running: number;
  queued: number;
  /** 待你决定的条数 */
  decisions: number;
  /** Slack 连接状态：未配置 token / 正常 / 出错（附原因） */
  slack: ServiceStatus;
  /** Google 日历（经本机 gws）：未安装或未登录 / 正常 / 出错（附原因） */
  calendar: ServiceStatus;
  /** Meegle（经本机 meegle CLI）：未配置或未登录 / 正常 / 出错（附原因）；老版本 agentd 没有这个字段 */
  meegle?: ServiceStatus;
  /** Meegle 工作项链接前缀 https://<host>/<projectKey>，后接 /story/detail/<id>；没配 projectKey 为 null，老版本 agentd 没有 */
  meegleBase?: string | null;
  /** config.yaml 里的默认模型；老版本 agentd 没有这个字段 */
  defaultModel?: string;
  /** Claude 订阅用量（本机 Claude Code 登录凭据去拉）；还没拉到为 null，老版本 agentd 没有这个字段 */
  usage?: ClaudeUsage | null;
  /** 收到了、还没生成任务的 Slack 消息（在攒对方后面几条，或同一会话上一条还没处理完）；老版本 agentd 没有这个字段 */
  slackInbox?: SlackInboxItem[];
  /** 本周周报：什么时候自动写、这周写了没；老版本 agentd 没有这个字段 */
  weeklyReport?: WeeklyReportState;
  /** 见过的 Meegle 需求（键是需求号）；老版本 agentd 没有 */
  stories?: Record<string, StoryInfo>;
  version: string;
}

/** 一个 Meegle 需求在这里的名字和了结情况：需求提测后会从 Meegle 列表里消失，名字得自己记着 */
export interface StoryInfo {
  /** 还没查到为 null */
  title: string | null;
  /** 你点「需求完成」的时间；没完成、或完成后主对话又跑起来了为 null */
  doneAt: string | null;
}

/** 本周周报的状态 */
export interface WeeklyReportState {
  /** config.yaml 里关掉自动写时为 false（手动仍然可以写） */
  enabled: boolean;
  /** 本周周一 YYYY-MM-DD */
  week: string;
  /** 本周自动写的时间（ISO） */
  autoAt: string;
  /** 本周最近一次周报任务；还没写为 null */
  task: { id: string; status: TaskStatus } | null;
}

/** 收到了、还在攒着没开始处理的一个 Slack 会话 */
export interface SlackInboxItem {
  /** 会话键（同 Task.objectKey） */
  key: string;
  /** 谁发的（最后一条的发送人） */
  from: string;
  /** 会话名：私信为对方名字，频道为频道名 */
  channelName: string;
  isDm: boolean;
  /** 攒下的几条拼起来，截断过 */
  text: string;
  count: number;
  permalink: string;
  /** 第一条收到的时间（ISO） */
  receivedAt: string;
  /** 预计什么时候开始处理（ISO）；同一会话还有任务在排队或在跑、要等它结束时为 null */
  startsAt: string | null;
  /** 在等哪个任务结束（同一会话上一条还没处理完） */
  blockedBy: string | null;
  /** 剧本读不到、先留着没处理；老版本 agentd 没有这个字段 */
  held?: boolean;
}

/** Claude 订阅的一个用量窗口 */
export interface UsageWindow {
  /** 已用百分比 0-100 */
  percent: number;
  /** 重置时间（ISO）；接口没给为 null */
  resetsAt: string | null;
}

/** Claude 订阅用量：5 小时窗口、7 天窗口，以及按模型单独计的周额度（如 Fable） */
export interface ClaudeUsage {
  fiveHour: UsageWindow | null;
  sevenDay: UsageWindow | null;
  models: (UsageWindow & { name: string })[];
  /** 最近一次拉成功的时间（ISO） */
  fetchedAt: string;
  /** 最近一次拉取失败的原因；成功时为 null（失败时其余字段沿用上一次的） */
  error: string | null;
}

/** 今天的一条日程（来自 Google Calendar） */
export interface CalendarEvent {
  id: string;
  calendarId: string;
  title: string;
  /** 全天日程为 YYYY-MM-DD，其余为 ISO 时间 */
  start: string;
  end: string;
  allDay: boolean;
  location: string | null;
  /** 视频会议入口（Meet 等） */
  meetUrl: string | null;
  /** 日历网页里的这条日程 */
  htmlLink: string | null;
  /** 我的回复：accepted / tentative / needsAction；我是组织者或没有参会人时为 null */
  response: "accepted" | "tentative" | "needsAction" | null;
}

/** 回复目标：决定可以直接以「发送」结案时，发到这里 */
export interface ReplyTarget {
  channel: string;
  threadTs: string | null;
  permalink: string | null;
}

export type DecisionStatus = "pending" | "answered" | "dismissed";

export type DecisionAction =
  "send" | "instruct" | "dismiss" | "replied" | "superseded" | "develop";

/** 开发要落在哪个 worktree；exists 为 false 时表示确认后由 agent 新开 */
export interface Workspace {
  path: string;
  /** 主仓目录名，例如 shop-admin */
  repo: string;
  repoPath: string;
  branch: string | null;
  exists: boolean;
}

/** 某个仓库的一个 worktree（GET /api/worktrees） */
export interface Worktree {
  /** 主仓目录名，例如 shop-admin */
  repo: string;
  repoPath: string;
  path: string;
  /** 分支名；detached HEAD 为 null */
  branch: string | null;
  /** 是不是主仓本身（主分支所在的工作区） */
  main: boolean;
  /** 分支名里的 Meegle 需求号（m-24100015 → 24100015） */
  meegleId: string | null;
  /** 分支自己的提交（主分支上没有的）说明里写到的其他需求号：需求做在别的分支上时靠这个认（老版本 agentd 没有） */
  relatedMeegleIds?: string[];
  lastCommitAt: string | null;
  lastSubject: string | null;
  /** 未提交改动的文件数 */
  dirty: number;
  /** 正在里面跑的任务之一（排队或在跑）；同一个 worktree 可以同时跑多个任务 */
  busyTaskId?: string | null;
}

/** 侧边栏里一个 worktree 的 git 状态（GET /api/branches，变了推 branches）；领先落后按上次 fetch 的远端算，agentd 不主动 fetch */
export interface BranchStatus {
  path: string;
  /** 所属仓库的目录名（各仓库现存的 worktree 都会带；只因任务在里面才看的目录可能没有）。老版本 agentd 没有 */
  repo?: string;
  /** 目录还在不在（worktree 被删了就是 false，其余字段为空） */
  exists: boolean;
  /** 当前分支；detached HEAD 为 null */
  branch: string | null;
  /** 上游分支（origin/xxx）；没推过为 null */
  upstream: string | null;
  /** 比上游多几个提交（没推的）、少几个（没拉的）；没有上游为 null */
  ahead: number | null;
  behind: number | null;
  /** 未提交改动的文件数 */
  dirty: number;
  lastCommitAt: string | null;
  lastSubject: string | null;
  /** 这个分支的 MR（GitLab，glab 查）；没推过、主分支、没有 MR、查不了都是 null。比 git 状态查得慢，可能晚一拍 */
  mr?: MergeRequestInfo | null;
}

/** 分支对应的 MR；同一分支有多个时取开着的，没有开着的取最近一个 */
export interface MergeRequestInfo {
  iid: number;
  state: "opened" | "merged" | "closed" | "locked";
  draft: boolean;
  title: string;
  url: string;
  targetBranch: string;
  hasConflicts: boolean;
}

/**
 * worktree 里一个未提交改动的文件（GET /api/changes?path=）。
 * status：M 修改 / A 新增（已暂存）/ D 删除 / R 重命名 / U 未跟踪 / C 冲突
 */
export interface ChangedFile {
  /** 相对 worktree 根目录的路径 */
  file: string;
  /** 重命名前的路径 */
  oldFile: string | null;
  status: "M" | "A" | "D" | "R" | "U" | "C";
  /** 改动是不是全都已暂存 */
  staged: boolean;
  /** 相对 HEAD 增删的行数；二进制文件为 null */
  additions: number | null;
  deletions: number | null;
}

/**
 * 本分支已提交、还没进基准分支的改动（GET /api/changes/committed?path=&base=），和 MR 页面看到的一致：
 * merge-base(基准, HEAD) 到 HEAD。文件的 status 只有 M / A / D / R。
 */
export interface CommittedChanges {
  /** 对比的基准分支（origin/master 这样）；一个都找不到为 null */
  base: string | null;
  /** 基准和 HEAD 的分叉点；取单个文件 diff 时原样带回 */
  mergeBase: string | null;
  /** 本分支比基准多几个提交 */
  commits: number;
  files: ChangedFile[];
}

/** 一个文件的 diff（GET /api/changes/diff?path=&file=，已提交的再带 since=mergeBase&old=旧路径）；太大时截断 */
export interface FileDiff {
  file: string;
  diff: string;
  binary: boolean;
  truncated: boolean;
}

/** 派活时指定在哪干：已有 worktree 给 path；要新开给 repo（目录名或主仓路径）和 branch，由 agentd 自己建 */
export type WorkspaceRequest =
  { path: string } | { repo: string; branch: string };

/** 开发确认附带的一个问题：像 AskUserQuestion 那样给几个候选答案，用户也可以自己写 */
export interface OpenQuestion {
  question: string;
  /** 这个问题自己的候选答案（2~4 个），没有就只能自己写 */
  options: string[];
  /**
   * 卡住开发的阻塞项（没有接口文档、文档打不开、缺模板 ID 等）：问的是「怎么拿到」。
   * 有阻塞项时不能确认开发，先按你的回答去解决，拿到接口后它再重新提案、再列要你拍板的问题。
   */
  blocking?: boolean;
}

/** 阻塞项固定带的一个选项：现在什么都不做，由你指示它先做什么 */
export const HOLD_OPTION = "先什么都不做，我来指示你先做什么";

/** 开发卡片上每个问题都可以选：这条先去问来源会话里的人（卡片上显示成「先问 XX」），等对方回了再定 */
export const ASK_OPTION = "先去问对方，等回复再定";

/** 学到的一条：rule 是你纠正过它的做法；answer 是同事问过、你答过的问题 */
export type LearnedKind = "rule" | "answer";

export interface LearnedOrigin {
  taskId: string | null;
  /** 来源 Slack 消息 */
  link: string | null;
  /** 谁问的 / 哪个会话 */
  from: string | null;
}

export interface Learned {
  id: string;
  kind: LearnedKind;
  /** rule：什么情况下；answer：问题 */
  title: string;
  /** rule：该怎么做；answer：你的答案 */
  body: string;
  /** off：停用，不再给 agent 看，也不会被它改 */
  status: "active" | "off";
  origin: LearnedOrigin;
  /** answer 被取用过几次 */
  uses: number;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Decision {
  id: string;
  taskId: string;
  /** 所属任务的来源 */
  source: TaskSource | null;
  question: string;
  /** 背景：原消息、它查到了什么 */
  context: string;
  /** 它建议的回复或做法，可为空 */
  suggestion: string | null;
  replyTarget: ReplyTarget | null;
  /** Meegle 评论来的：「发送」把 text 发到这个工作项的评论区；老版本 agentd 没有 */
  commentTarget?: MeegleCommentTarget | null;
  /** 有值表示这是「确认在哪开发」：用户确认（develop）后在这个 worktree 里开工 */
  workspace: Workspace | null;
  /** 开发确认附带的、要你一并拍板的问题（例如「另一处要不要一起改」）；确认开发前必须逐条回答 */
  openQuestions: OpenQuestion[];
  status: DecisionStatus;
  /** 谁找你：私信对方的名字或 #频道，Meegle 评论为评论的人；其余来源为 null */
  from: string | null;
  /**
   * send：把 text 直接发到 replyTarget（或 commentTarget）；instruct：把 text 作为指示让任务继续；dismiss：忽略；
   * replied：你已在 Slack（或 Meegle 评论区）亲自回复（text 是你发的话）；superseded：同一会话里有了更新的待决定，这条作废；
   * develop：确认在 workspace 里开发，text 是开发说明（可改过 agent 的计划）；openAnswers 按顺序回答 openQuestions；
   * devTaskId 是另起的开发任务，没另起（原任务接着做）就没有
   */
  answer: {
    action: DecisionAction;
    text: string | null;
    openAnswers?: string[];
    devTaskId?: string;
  } | null;
  createdAt: string;
  answeredAt: string | null;
}

export interface TranscriptEntry {
  seq: number;
  at: string;
  message: unknown;
}

export interface TaskDetail {
  task: Task;
  actions: Action[];
  transcriptTotal: number;
  /** 在终端里跑过才有；老任务（SDK 跑的）为 null */
  terminal?: TerminalInfo | null;
}

export interface TranscriptPage {
  entries: TranscriptEntry[];
  total: number;
}

export type TodoStatus = "open" | "done";

/** 待你去做：要你本人动手的事，勾掉才算完 */
export interface Todo {
  id: string;
  /** 由哪个任务记下；手动添加的为 null */
  taskId: string | null;
  source: TaskSource | null;
  /** 谁交代的：私信对方的名字或 #频道；手动添加的为 null */
  from: string | null;
  title: string;
  detail: string | null;
  /** 来源消息等 */
  link: string | null;
  /** 截止日期 YYYY-MM-DD */
  due: string | null;
  /** 定时提醒（ISO 时间）：到点 agentd 记下 remindedAt 并推送，App 弹系统通知；老版本 agentd 没有 */
  remindAt?: string | null;
  /** 已经提醒过的时间；改了提醒时间会清空，到点再提醒一次 */
  remindedAt?: string | null;
  /** 属于哪个 Meegle 需求：记下时就定，之后说明怎么改写都不丢；认不出来为 null，老版本 agentd 没有 */
  storyId?: string | null;
  /** 做完后可以回对方一句的会话 */
  replyTarget: ReplyTarget | null;
  /** 最近一次「让它去做」的执行任务 */
  work: TodoWork | null;
  /** 待办里提到的 release MR 的上线进度：agentd 在后台盯，全部上线后自动勾掉待办 */
  release?: ReleaseWatch | null;
  status: TodoStatus;
  createdAt: string;
  doneAt: string | null;
}

export interface TodoWork {
  taskId: string;
  status: TaskStatus;
  summary: string | null;
  result: string | null;
  error: string | null;
  finishedAt: string | null;
  /** 上一次在哪个 worktree 做的；接着做时默认还在那里 */
  workspacePath?: string | null;
}

/**
 * release MR 的上线进度：
 * - waiting_merge：MR 还没合入
 * - waiting_deploy：合了，生产产物还没包含它（apps 里逐个看）
 * - deployed：所有涉及应用的生产产物都包含了这次合入
 * - closed：MR 被关闭
 * - unknown：改动不在具体应用目录下（只动了共享包），没法自动判断
 */
export type ReleaseState =
  "waiting_merge" | "waiting_deploy" | "deployed" | "closed" | "unknown";

export interface ReleaseMr {
  iid: number;
  url: string;
  state: ReleaseState;
  /**
   * 生产产物目录名（console/<app>）及是否已包含本次合入：deployed 是香港，
   * us 是美国（null 表示美国没有这个产物）
   */
  apps: { app: string; deployed: boolean; us?: boolean | null }[];
}

export interface ReleaseWatch {
  /** 各 MR 里最靠前的那一段 */
  state: ReleaseState;
  /** 待办里提到了美国（config.yaml 的 release.usPattern）：美国也上线才算完成 */
  needUs?: boolean;
  mrs: ReleaseMr[];
  checkedAt: string;
}

/**
 * Meegle 上要你跟进的一条：
 * - bug：当前处理人是你、状态 Open 或 Reopened（测试打回）的缺陷
 * - unscheduled：漏排期，服务端开发已排期、后台前端开发没排
 * - untested：已排期未提测，后台前端开发排了期、节点还没完成
 * - submitted：已提测，后台前端开发节点已完成、但排期覆盖今天；只在「Meegle 需求」页列，今日页不列
 */
export type MeegleKind = "bug" | "unscheduled" | "untested" | "submitted";
/** 新系统 / 老系统 */
export type MeegleSystem = "new" | "old";

export interface MeegleItem {
  /** 工作项 ID */
  id: string;
  kind: MeegleKind;
  title: string;
  url: string;
  /** 缺陷是优先级（P1），需求是需求状态 */
  tag: string | null;
  /** 未提测、已提测：前端排期结束日 YYYY-MM-DD；其余为 null */
  due: string | null;
  /** 未提测、已提测：前端排期开始日 YYYY-MM-DD；其余为 null 或缺省（老版本 agentd 没有） */
  start?: string | null;
  /** 补充：缺陷的关联需求；漏排期的服务端排期；未提测的前端排期与节点状态 */
  detail: string | null;
  /**
   * 前端还没开始（漏排期，或排期开始日在今天之后）的需求，服务端已经贴在 Meegle 上的技术文档；
   * 没贴、没配 meegle.techDocField、已经开始的都没有这个字段
   */
  techDocs?: MeegleDoc[];
  /** 缺陷的关联需求（只有缺陷有，可能没填）；老版本 agentd 没有 */
  story?: { id: string; name: string } | null;
  /**
   * 缺陷属于新系统还是老系统：Meegle 上没有这个字段，
   * 按标题 / 关联需求的关键词猜，你在 App 里改过的以你改的为准；猜不出为 null。只有缺陷有，老版本 agentd 没有
   */
  system?: MeegleSystem | null;
  /** system 是你手动标的（不是猜的） */
  systemPinned?: boolean;
  /** 缺陷所属系统对应的主仓目录名（config.yaml 的 meegle.systemRepos）；没配或认不出系统为 null，老版本 agentd 没有 */
  repo?: string | null;
  /** 「开始开发」派出的最近一个任务（出计划的或确认后开发的）；没派过为 null，老版本 agentd 没有 */
  work?: MeegleWork | null;
}

/** label 是链接前面写的说明（「服务端技术方案」），没写为 null */
export interface MeegleDoc {
  label: string | null;
  url: string;
}

/** shelved：计划被你忽略了、没有开工；任务本身记为 done，但不能当成需求做完了 */
export interface MeegleWork {
  taskId: string;
  status: TaskStatus;
  shelved?: boolean;
}

export type StreamMessage =
  | { type: "activity"; item: ActivityItem }
  | { type: "task"; task: Task }
  | { type: "state"; state: AgentState }
  /** 需求的名字或了结情况变了：整份 */
  | { type: "stories"; stories: Record<string, StoryInfo> }
  | { type: "decision"; decision: Decision }
  | { type: "todo"; todo: Todo }
  /** 学到的条目有增删改：整份 */
  | { type: "calendar"; events: CalendarEvent[] }
  | { type: "meegle"; items: MeegleItem[] }
  | { type: "branches"; items: BranchStatus[] }
  /** 任务执行日志新增一条（和 transcript 接口分页读到的是同一条，seq 一致） */
  | { type: "transcript"; taskId: string; entry: TranscriptEntry }
  /** Claude 正在输出的文本增量：只推送不落盘，等完整的 assistant 消息进日志后客户端丢弃 */
  | { type: "delta"; taskId: string; text: string }
  /** 终端的输出（只发给订阅了这个终端的连接）；reset 为 true 时是订阅时的整段重放，客户端先清屏。id 是终端会话 id */
  | { type: "pty"; id: string; data: string; reset?: boolean }
  /** 终端起来了 / 退出了 */
  | { type: "pty-state"; id: string; terminal: TerminalInfo }
  /** 终端会话新开了或状态变了（所有连接都收到，用来刷新页签） */
  | { type: "terminal-session"; session: TerminalSession }
  /** 终端会话被关掉并移除了 */
  | { type: "terminal-removed"; id: string };

/** 客户端经推送连接发给 agentd 的：订阅某个终端、往里打字、告诉它窗口多大 */
export type ClientMessage =
  | { type: "pty-subscribe"; id: string }
  | { type: "pty-unsubscribe"; id: string }
  | { type: "pty-input"; id: string; data: string }
  | { type: "pty-resize"; id: string; cols: number; rows: number };

/** 终端：alive 为 true 时进程还在里面，可以接着打字；为 false 时只能看它留下的输出 */
export interface TerminalInfo {
  alive: boolean;
}

/**
 * 一个终端会话：
 * - claude：任务的 claude 在里面跑，id 就是任务 id，跟任务同生共死，不能移除
 * - shell：你自己开的 shell，挂在某个任务下（在它的目录里开）或不挂任务（全局）
 */
export interface TerminalSession {
  id: string;
  kind: "claude" | "shell";
  /** 挂在哪个任务下；全局 shell 为 null */
  taskId: string | null;
  cwd: string;
  /** 页签名：shell 为目录名，claude 为 claude */
  title: string;
  alive: boolean;
  createdAt: string;
}

export const DEFAULT_PORT = 47615;

/** 任务里可切换的模型（下拉的选项）；任务正在用的不在其中时，下拉里照样显示它的 id */
export const MODEL_OPTIONS: { id: string; label: string }[] = [
  { id: "claude-opus-5-6", label: "Opus 5.6" },
  { id: "claude-sonnet-5-6", label: "Sonnet 5.6" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
  { id: "claude-fable-5-2", label: "Fable 5.2" },
];

/** agentd 重启时还没回填的对外动作，流水文案里带这个标记（客户端据此把它和普通失败区分开）；须与 ledger.recoverInterrupted 的文案一致 */
export const IGNORED_MARK = "已忽略：";

/** 任务是因为你忽略了它的卡片而收尾的，不是做完的（再跑一轮后摘要会改写，就不算了） */
export const isShelved = (t: Pick<Task, "status" | "summary">): boolean =>
  t.status === "done" && !!t.summary?.startsWith(IGNORED_MARK);

export const UNKNOWN_RESULT_MARK = "结果未知：agentd 中断";

/** 聊天框上传到 agentd 的附件：存在本机 ~/.personal-agent/attachments 下，path 是绝对路径 */
export interface Attachment {
  path: string;
  name: string;
  size: number;
}

/** 本机 claude 存过、还没挂在任务上的会话（GET /api/claude-sessions），可以导入成任务接着聊 */
export interface ClaudeSession {
  id: string;
  /** 起会话的目录 */
  cwd: string;
  /** 你起的名字或 claude 起的标题；都没有时是第一句话 */
  title: string;
  firstPrompt: string;
  /** 会话文件最后改动时间 */
  updatedAt: string;
}

/** 对话输入框里能用 `/名字` 调起的 skill 或命令（GET /api/skills?task=） */
export interface SkillEntry {
  /** 调起时打的名字（不带斜杠）；插件里的带「插件名:」前缀 */
  name: string;
  description: string;
  /**
   * claude：claude 自带的命令和 skill（/goal、/compact 等），以及账号同步下来的；
   * builtin：输入框自己处理的命令（如 /resume），客户端自己加，agentd 不返回
   */
  source: "user" | "project" | "plugin" | "claude" | "builtin";
}
