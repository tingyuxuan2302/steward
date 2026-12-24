import { computed, signal } from "nsh";
import {
  UNKNOWN_RESULT_MARK,
  type ActivityItem,
  type AgentState,
  type BranchStatus,
  type CalendarEvent,
  type Decision,
  type StoryInfo,
  type StreamMessage,
  type Task,
  type TaskStatus,
  type Todo,
  type MeegleItem,
  type TerminalInfo,
  type TerminalSession,
  type TranscriptEntry,
} from "../../protocol/src/index";
import { unhideForNewTasks } from "./hiddenRepos";
import { ApiError, type Api } from "./net/api";
import { storyIdOf } from "./todoGroups";
import { workerOf } from "./things";
import { awaitingReview, eventPhase, isToday, promptTitle, todayKey } from "./format";
import { loginNotices, noticeFor, type Notice } from "./notify";

export type Connection =
  "no_token" | "connecting" | "open" | "offline" | "unauthorized";

const MAX_ACTIVITY = 500;

export const state = signal<AgentState | null>(null);
export const connection = signal<Connection>("connecting");
export const activity = signal<ActivityItem[]>([]);
export const tasks = signal<Map<string, Task>>(new Map());
/** 侧边栏常驻的任务 id：快照里拉的 + 推送流里出现过的，移除（dismissedAt）后拿掉 */
export const sidebarIds = signal<Set<string>>(new Set());
/** 待你决定（只放 pending 的） */
export const decisions = signal<Decision[]>([]);
/** 待你去做（只放没勾掉的），按截止日期排 */
export const todos = signal<Todo[]>([]);
/** 今天的日程（agentd 从 Google 日历拉的，已按开始时间排好） */
export const calendarEvents = signal<CalendarEvent[]>([]);
/** Meegle 上要你跟进的：待修缺陷（Open / Reopened）、漏排期、已排期未提测（agentd 定时拉） */
export const meegleItems = signal<MeegleItem[]>([]);
/** 侧边栏里各 worktree 的 git 状态，按路径（agentd 定时看，变了推过来） */
export const branches = signal<Map<string, BranchStatus>>(new Map());
const setBranches = (list: BranchStatus[]) =>
  branches.set(new Map(list.map((b) => [b.path, b])));
/** 删掉 worktree 后先把它从 git 状态里拿掉，侧边栏那一行立刻消失，不等 agentd 下一轮推送 */
export function forgetBranch(path: string): void {
  if (!branches().has(path)) return;
  const next = new Map(branches());
  next.delete(path);
  branches.set(next);
}

/** agentd 记着的需求：名字、你有没有点过「需求完成」 */
export const setStories = (stories: Record<string, StoryInfo>) =>
  state.update((s) => (s ? { ...s, stories } : s));
/** 需求叫什么；不是需求（缺陷号、认不出的号）返回 null */
export const storyTitle = (id: string): string | null =>
  state()?.stories?.[id]?.title ??
  meegleItems().find((i) => i.id === id && i.kind !== "bug")?.title ??
  null;
export const storyDoneAt = (id: string): string | null =>
  state()?.stories?.[id]?.doneAt ?? null;
/** 任务属于哪个需求；认不出名字的不算 */
export const storyOf = (
  t: Pick<Task, "objectKey" | "workspace">,
): string | null => {
  const id = storyIdOf(t);
  return id && storyTitle(id) ? id : null;
};

const isBusy = (t: Task) => t.status === "queued" || t.status === "running";
const byNewest = (a: Task, b: Task) => b.createdAt.localeCompare(a.createdAt);

/** 一个需求的对话：主对话（出计划、开发、提测都在这条里）、还没了结的附属对话、收进历史的 */
export interface StoryTasks {
  main: Task | null;
  /** 主对话在最前 */
  open: Task[];
  history: Task[];
}
export function storyTasks(id: string): StoryTasks {
  const all = [...tasks().values()]
    .filter((t) => storyIdOf(t) === id)
    .sort(byNewest);
  // 和 agentd 的 mainTaskFor 一致：挂在这个需求上最新的、有会话（或正要开跑）的那条
  const main =
    all.find(
      (t) =>
        t.objectKey === `meegle:${id}` && !t.side && (t.sessionId || isBusy(t)),
    ) ?? null;
  // 没有主对话的（都是 Slack 里派生的）照旧全列出来
  const isOpen = (t: Task) =>
    !t.dismissedAt &&
    (!main ||
      t.side ||
      isBusy(t) ||
      t.status.startsWith("waiting_") ||
      // 被接手的旧主对话做完了就进历史，不等你过目
      (awaitingReview(t) && t.objectKey !== main.objectKey));
  const rest = all.filter((t) => t !== main);
  return {
    main,
    open: [...(main ? [main] : []), ...rest.filter(isOpen)],
    history: rest.filter((t) => !isOpen(t)),
  };
}
/** 需求的主对话：点进这个需求就看它 */
export const mainTaskOf = (id: string) => storyTasks(id).main;
/** 同一个需求后来有了新的主对话，这条是被接手的旧会话 */
const superseded = (t: Task): boolean => {
  const id = t.objectKey?.match(/^meegle:(\d+)$/)?.[1];
  const main = id && !t.side ? mainTaskOf(id) : null;
  return !!main && main.id !== t.id && main.createdAt > t.createdAt;
};

/** 推送流里收到过的终端状态（起了、关了）；没收到过的以任务详情里的为准 */
export const terminals = signal<Map<string, TerminalInfo>>(new Map());
/** 终端会话（页签）：打开详情时拉一次，之后跟着推送更新 */
export const terminalSessions = signal<Map<string, TerminalSession>>(new Map());

export function upsertTerminalSessions(list: TerminalSession[]): void {
  terminalSessions.update((m) => {
    const next = new Map(m);
    for (const s of list) next.set(s.id, s);
    return next;
  });
}

export function dropTerminalSession(id: string): void {
  terminalSessions.update((m) => {
    const next = new Map(m);
    next.delete(id);
    return next;
  });
}

/** 截止日期，没有就看提醒时间（ISO 前 10 位也是日期，能直接比） */
const dueKey = (t: Todo) => t.due ?? t.remindAt ?? "9999";
const byDue = (a: Todo, b: Todo) =>
  dueKey(a).localeCompare(dueKey(b)) ||
  a.createdAt.localeCompare(b.createdAt);

export function upsertTodo(t: Todo): void {
  todos.update((list) => {
    const rest = list.filter((x) => x.id !== t.id);
    return t.status === "open" ? [...rest, t].sort(byDue) : rest;
  });
}

/** 勾掉后从列表移除（服务端也会推送 todo 消息） */
export function dropTodo(id: string): void {
  todos.update((list) => list.filter((t) => t.id !== id));
}

/** 你答完后它会接着干活的：作为指示让它继续，或确认开发（原任务接着做，或另起一个开发任务） */
const keepsWorking = (d: Decision) =>
  d.answer?.action === "instruct" || d.answer?.action === "develop";

function upsertDecision(d: Decision): void {
  decisions.update((list) => {
    const rest = list.filter((x) => x.id !== d.id);
    return d.status === "pending"
      ? [d, ...rest].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      : rest;
  });
  instructed.update((list) => {
    const rest = list.filter((x) => x.id !== d.id);
    return keepsWorking(d) ? [d, ...rest] : rest;
  });
  closedDecisions.update((list) => {
    const rest = list.filter((x) => x.id !== d.id);
    return d.status === "pending" ? rest : [d, ...rest].slice(0, 100);
  });
}

/** 这次连上之后收掉的卡片（你答了、你在 Slack 亲自回了、被取代）：任务对话里留个记录，不然它说「卡片里…」却找不到卡 */
export const closedDecisions = signal<Decision[]>([]);

/**
 * 你点了「作为指示让它继续」或「确认开发」的决定：任务还在按你的指示做，就一直留在今日页（不然要等它做完冒出下一条才看得到）。
 * 任务做完、或停下来又要你决定（会有新的一条），它就不再显示。
 */
export const instructed = signal<Decision[]>([]);
export const followingDecisions = computed(() => {
  const waiting = new Set(decisions().map((d) => d.taskId));
  // 同一任务先后回答过几次，它只在按最近那次指示做：每个任务只留最近一条
  const latest = new Map<string, Decision>();
  for (const d of instructed()) {
    const prev = latest.get(workerOf(d));
    if (
      !prev ||
      (d.answeredAt ?? d.createdAt) > (prev.answeredAt ?? prev.createdAt)
    )
      latest.set(workerOf(d), d);
  }
  return [...latest.values()].filter((d) => {
    const st = tasks().get(workerOf(d))?.status;
    // 刚点完、任务的推送还没到：本地还是 waiting_decision 或压根没这个任务，也算在继续
    return (
      st === undefined ||
      st === "queued" ||
      st === "running" ||
      (st === "waiting_decision" && !waiting.has(workerOf(d)))
    );
  });
});

export function resetStore(): void {
  state.set(null);
  connection.set("connecting");
  activity.set([]);
  tasks.set(new Map());
  sidebarIds.set(new Set());
  branches.set(new Map());
  decisions.set([]);
  instructed.set([]);
  closedDecisions.set([]);
  todos.set([]);
  calendarEvents.set([]);
  meegleItems.set([]);
}

/** 合进流水：新的插入，已有的（比如被删掉打了标记）就地换成新值 */
export function mergeActivity(items: ActivityItem[]): void {
  activity.update((list) => {
    const byId = new Map(items.map((a) => [a.id, a]));
    let changed = false;
    const next = list.map((a) => {
      const u = byId.get(a.id);
      if (!u) return a;
      byId.delete(a.id);
      changed = true;
      return u;
    });
    if (byId.size === 0 && !changed) return list;
    return [...byId.values(), ...next]
      .sort((a, b) => b.id - a.id)
      .slice(0, MAX_ACTIVITY);
  });
}

export function upsertTasks(list: Task[]): void {
  tasks.update((m) => {
    const next = new Map(m);
    for (const t of list) next.set(t.id, t);
    return next;
  });
}

/** 推送流 / 接口返回的任务：没移除的进侧边栏，移除了的拿掉 */
export function trackSidebar(list: Task[]): void {
  unhideForNewTasks(list);
  sidebarIds.update((set) => {
    let next: Set<string> | null = null;
    for (const t of list) {
      const want = !t.dismissedAt;
      if (set.has(t.id) === want) continue;
      next ??= new Set(set);
      if (want) next.add(t.id);
      else next.delete(t.id);
    }
    return next ?? set;
  });
}

/** 单个任务的执行日志推送：新日志条目，或 Claude 正在输出的文本增量 */
export type TaskFeedEvent =
  | { type: "transcript"; entry: TranscriptEntry }
  | { type: "delta"; text: string };

const taskFeeds = new Map<string, Set<(e: TaskFeedEvent) => void>>();

/** 订阅某个任务的执行日志推送（只有打开着的详情页订阅，不进全局 store）；返回退订函数 */
export function subscribeTaskFeed(
  taskId: string,
  sink: (e: TaskFeedEvent) => void,
): () => void {
  let set = taskFeeds.get(taskId);
  if (!set) taskFeeds.set(taskId, (set = new Set()));
  set.add(sink);
  return () => {
    set.delete(sink);
    if (set.size === 0) taskFeeds.delete(taskId);
  };
}

function feedTask(taskId: string, e: TaskFeedEvent): void {
  for (const sink of taskFeeds.get(taskId) ?? []) sink(e);
}

/** 推送帧引起的系统通知交给谁；boot 接上真通知，测试里不接 */
let noticeSink: ((n: Notice) => void) | null = null;
export function setNoticeSink(sink: ((n: Notice) => void) | null): void {
  noticeSink = sink;
}

export function applyStream(m: StreamMessage): void {
  if (noticeSink) {
    const prev =
      m.type === "task"
        ? { task: tasks().get(m.task.id) }
        : m.type === "decision"
          ? { decision: decisions().find((d) => d.id === m.decision.id) }
          : m.type === "todo"
            ? { todo: todos().find((t) => t.id === m.todo.id) }
            : {};
    const n = noticeFor(m, prev);
    if (n) noticeSink(n);
    if (m.type === "state")
      for (const l of loginNotices(state(), m.state)) noticeSink(l);
  }
  if (m.type === "transcript")
    feedTask(m.taskId, { type: "transcript", entry: m.entry });
  else if (m.type === "delta")
    feedTask(m.taskId, { type: "delta", text: m.text });
  else if (m.type === "activity") mergeActivity([m.item]);
  else if (m.type === "task") {
    upsertTasks([m.task]);
    trackSidebar([m.task]);
  } else if (m.type === "decision") upsertDecision(m.decision);
  else if (m.type === "todo") upsertTodo(m.todo);
  else if (m.type === "calendar") calendarEvents.set(m.events);
  else if (m.type === "meegle") meegleItems.set(m.items);
  else if (m.type === "branches") setBranches(m.items);
  else if (m.type === "pty-state")
    terminals.update((t) => new Map(t).set(m.id, m.terminal));
  else if (m.type === "terminal-session") upsertTerminalSessions([m.session]);
  else if (m.type === "terminal-removed") dropTerminalSession(m.id);
  else if (m.type === "state") state.set(m.state);
  else if (m.type === "stories") setStories(m.stories);
  // 终端输出（pty）只发给订阅了的终端连接，这里不处理
}

export function failureToConnection(e: unknown): Connection {
  return e instanceof ApiError && e.kind === "unauthorized"
    ? "unauthorized"
    : "offline";
}

function removeTask(id: string): void {
  tasks.update((m) => {
    const next = new Map(m);
    next.delete(id);
    return next;
  });
}

/** 拉一次全量快照：状态、最近流水、进行中的任务；本地以为还在跑、服务端已不在跑的任务逐个对齐。 */
export async function loadSnapshot(api: Api): Promise<void> {
  const [
    s,
    acts,
    running,
    pending,
    answered,
    open,
    events,
    meegle,
    side,
    branchList,
  ] = await Promise.all([
    api.state(),
    api.activity(),
    api.tasks(["queued", "running", "waiting_reply", "waiting_you"]),
    api.decisions(),
    // 重启后找回「它在按你的指示继续」的那几条
    api.decisions("answered").catch(() => null),
    api.todos(),
    // 日程拉不到不影响其它数据（老版本 agentd 没有这个接口）
    api.calendar().catch(() => null),
    api.meegle().catch(() => null),
    // 老版本 agentd 没有侧边栏接口：只放进行中的
    api.sidebarTasks().catch(() => null),
    api.branches().catch(() => null),
  ]);
  const failures = await api.openFailures().catch(() => [] as ActivityItem[]);
  // 做完了等你过目的（可能已不在侧边栏）；老版本 agentd 没有
  const unreviewed = await api.unreviewedTasks().catch(() => [] as Task[]);
  state.set(s);
  if (events) calendarEvents.set(events);
  if (meegle) meegleItems.set(meegle);
  if (branchList) setBranches(branchList);
  decisions.set(pending);
  const runningIds = new Set(running.map((t) => t.id));
  instructed.set(
    (answered ?? []).filter(
      (d) => keepsWorking(d) && runningIds.has(workerOf(d)),
    ),
  );
  todos.set([...open].sort(byDue));
  // 出错或中断那一栏要知道任务现在的状态（后来做完了就不再显示）和名字：先补拉本地还没有的，再放流水，免得列表先多后少
  const known = new Set([...tasks().keys(), ...running.map((t) => t.id)]);
  const missing = [
    ...new Set(
      [...acts, ...failures]
        .filter((a) => needsLook(a) && a.taskId && !known.has(a.taskId))
        .map((a) => a.taskId!),
    ),
  ];
  const fetched = await Promise.all(
    missing.map((id) =>
      api.task(id).then(
        (d) => d.task,
        () => null,
      ),
    ),
  );
  upsertTasks([
    ...unreviewed,
    ...(side ?? []),
    ...running,
    ...fetched.filter((t): t is Task => t !== null),
  ]);
  sidebarIds.set(
    new Set(
      [...(side ?? []), ...running]
        .filter((t) => !t.dismissedAt)
        .map((t) => t.id),
    ),
  );
  mergeActivity([...acts, ...failures]);
  const live = new Set(running.map((t) => t.id));
  const stale = [...tasks().values()].filter(
    (t) =>
      (t.status === "queued" ||
        t.status === "running" ||
        t.status === "waiting_reply") &&
      !live.has(t.id),
  );
  await Promise.all(
    stale.map((t) =>
      api
        .task(t.id)
        .then((d) => upsertTasks([d.task]))
        .catch((e: unknown) => {
          if (e instanceof ApiError && e.kind === "bad_request")
            removeTask(t.id);
        }),
    ),
  );
}

/** 回答后从列表移除（服务端也会推送 decision 消息）；作为指示让它继续、确认开发的，挪进「它在做」 */
export function dropDecision(
  id: string,
  followUp?: { action: "instruct" | "develop"; text: string },
): void {
  const d = decisions().find((x) => x.id === id);
  decisions.update((list) => list.filter((x) => x.id !== id));
  if (d && followUp)
    upsertDecision({
      ...d,
      status: "answered",
      answer: followUp,
      answeredAt: new Date().toISOString(),
    });
}

/** 每分钟走一格的钟，跟时间有关的分类（等太久要催）靠它重算；由 startApp 拨动 */
export const clock = signal(new Date());
/** 今天还没结束的会议（进行中、未开始、全天）；已结束的不再展示，随 clock 每分钟重算 */
export const activeEvents = computed(() =>
  calendarEvents().filter((e) => eventPhase(e, clock()) !== "ended"),
);
/** 等别人回话超过这么久，就标出来提醒你去催 */
export const WAIT_NUDGE_MS = 12 * 60 * 60_000;
/** 从什么时候开始等的：停下来的那一刻（老数据没有就用创建时间） */
export const waitingSince = (t: Task) => t.finishedAt ?? t.createdAt;
/** 停下来等别人回话的任务（不算做完）：等得最久的在前，都放进「待你处理」 */
export const waitingTasks = () =>
  [...tasks().values()]
    .filter((t) => t.status === "waiting_reply")
    .sort((a, b) => waitingSince(a).localeCompare(waitingSince(b)));
/** claude 在终端里弹了确认框、等你点头的任务（先弹的在前） */
export const confirmTasks = () =>
  [...tasks().values()]
    .filter((t) => t.pendingConfirm)
    .sort((a, b) => a.pendingConfirm!.at.localeCompare(b.pendingConfirm!.at));
/** 收到了、还在攒着没开始处理的 Slack 消息（老版本 agentd 没有） */
export const slackInbox = () => state()?.slackInbox ?? [];
/**
 * 正在处理的 Slack 消息：任务在排队或在跑就放进「待你处理」，不等跑完出了结果才出现。
 * 弹了确认框的、你交代过指示正在继续的，已在各自分组里，不重复。
 */
export const slackWorking = () => {
  const following = new Set(followingDecisions().map(workerOf));
  return [...tasks().values()]
    .filter(
      (t) =>
        t.source === "slack" &&
        (t.status === "queued" || t.status === "running") &&
        !t.pendingConfirm &&
        !following.has(t.id),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
};
/** 等太久、该你去催一下的 */
export const waitedTooLong = (t: Task) =>
  clock().getTime() - new Date(waitingSince(t)).getTime() >= WAIT_NUDGE_MS;

/**
 * 侧边栏的一行：有需求号的是一个需求（title 是需求名），没有的是一个 worktree（title 是分支名）。
 * 没指定 worktree、也认不出需求的任务不进侧边栏；没有任务的 worktree 也有一行。
 */
export interface SidebarGroup {
  key: string;
  title: string;
  repo: string;
  /** 需求还在出计划、没建 worktree 时是 null */
  path: string | null;
  branch: string | null;
  storyId: string | null;
  /** 还开着的对话；需求的主对话在最前 */
  tasks: Task[];
  /** 需求里已了结的旧对话 */
  history: Task[];
  /** 组里最近一次动静（新建 / 开跑 / 结束），组按它排 */
  lastAt: string;
}

const lastTouched = (t: Task) =>
  [t.createdAt, t.startedAt, t.finishedAt].reduce<string>(
    (a, b) => (b && b > a ? b : a),
    "",
  );

/** 侧边栏的树：按最近动静排，组内新建的在前（需求的主对话总在最前） */
export function sidebarGroups(): SidebarGroup[] {
  const all = tasks();
  const groups = new Map<string, SidebarGroup>();
  const add = (o: {
    key: string;
    path: string | null;
    branch: string | null;
    repo: string;
    storyId: string | null;
  }) => {
    let g = groups.get(o.key);
    if (!g) {
      const title =
        (o.storyId && storyTitle(o.storyId)) ||
        o.branch ||
        o.path?.split("/").pop() ||
        o.key;
      groups.set(o.key, (g = { ...o, title, tasks: [], history: [], lastAt: "" }));
    }
    return g;
  };
  /** 还没建 worktree 的需求对话，等 worktree 那几行都有了再归 */
  const homeless: Task[] = [];
  for (const id of sidebarIds()) {
    const t = all.get(id);
    if (!t || t.dismissedAt) continue;
    const w = t.workspace;
    if (!w) {
      if (storyOf(t)) homeless.push(t);
      continue;
    }
    add({ key: w.path, path: w.path, branch: w.branch, repo: w.repo, storyId: storyOf(t) }).tasks.push(t);
  }
  // 现存的 worktree 没有任务也占一行：对话没了行还在，只有删掉 worktree 才消失（agentd 扫到的才带 repo）
  for (const b of branches().values()) {
    if (!b.exists || !b.repo || groups.has(b.path)) continue;
    const storyId = storyOf({
      objectKey: null,
      workspace: { path: b.path, branch: b.branch } as Task["workspace"],
    });
    add({ key: b.path, path: b.path, branch: b.branch, repo: b.repo, storyId }).lastAt = b.lastCommitAt ?? "";
  }
  const homes = [...groups.values()];
  for (const t of homeless) {
    const id = storyOf(t)!;
    const home = homes.find((g) => g.storyId === id);
    if (home) home.tasks.push(t);
    // 计划阶段：事情了结了（看过了、取消了）就不占行
    else if (!storyDoneAt(id) && !superseded(t) && (isBusy(t) || t.status.startsWith("waiting_") || awaitingReview(t)))
      add({ key: `story:${id}`, path: null, branch: null, repo: t.cwd.split("/").pop() ?? "", storyId: id }).tasks.push(t);
  }
  for (const g of groups.values()) {
    for (const t of g.tasks) {
      const at = lastTouched(t);
      if (at > g.lastAt) g.lastAt = at;
    }
    const st = g.storyId ? storyTasks(g.storyId) : null;
    if (st?.main) {
      const mine = new Set(g.tasks);
      g.tasks = st.open.filter((t) => mine.has(t));
      g.history = st.history.filter((t) => mine.has(t));
    } else g.tasks.sort(byNewest);
  }
  return [...groups.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}

export const busyTasks = () =>
  [...tasks().values()]
    .filter((t) => t.status === "queued" || t.status === "running")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

/** 网络 / 连通性失败（被网关拦、代理、超时等）：不是要你处理的事，只留在对应任务和会话的流水里 */
const NETWORK_ERROR =
  /Request blocked before it reached|network this request came from|reply came from a network proxy|couldn't load your organization's settings|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|fetch failed|socket hang up|Connection error/i;
export const isNetworkError = (text: string) => NETWORK_ERROR.test(text);

/**
 * 这条流水要不要你看：任务失败（网络错误除外）、被护栏拦截、agentd 中断时对外动作结果未知。
 * 单次工具调用失败（参数不对、超时）agent 会自己换法重试，只留在任务流水里。
 */
const needsLook = (a: ActivityItem) =>
  !a.dismissed &&
  ((a.kind === "task_failed" && !isNetworkError(a.text)) ||
    a.kind === "blocked" ||
    (a.kind === "action_failed" && a.text.includes(UNKNOWN_RESULT_MARK)));

/** 任务后来做完、取消了，或者又重新跑起来了：之前的失败不用你再管 */
const resolved = (taskId: string | null) => {
  const t = taskId ? tasks().get(taskId) : undefined;
  const s = t?.status;
  const story = t && storyOf(t);
  return (
    // 需求已完成、或被后来的主对话接手了
    (!!story && !!storyDoneAt(story)) ||
    (!!t && superseded(t)) ||
    s === "done" ||
    s === "waiting_you" ||
    s === "cancelled" ||
    s === "queued" ||
    s === "running"
  );
};

/** 任务失败了还没处理：一直留着，隔天也不消失；从侧边栏移除了的算你不要了 */
const stillFailed = (a: ActivityItem) => {
  const t = a.taskId ? tasks().get(a.taskId) : undefined;
  return a.kind === "task_failed" && t?.status === "failed" && !t.dismissedAt;
};

/** 出错或中断、要你处理的：今天的，加上以前失败了还没处理的；每个任务只留最新一条，已经了结的任务不算 */
export const todayAttention = () => {
  const seen = new Set<string>();
  return activity().filter((a) => {
    if (!needsLook(a) || (!isToday(a.at) && !stillFailed(a)) || resolved(a.taskId)) return false;
    if (!a.taskId) return true;
    if (seen.has(a.taskId)) return false;
    seen.add(a.taskId);
    return true;
  });
};

/** 任务的一句话名字：有总结用总结，没有就取派活内容第一行（去掉末尾的消息链接） */
export const taskName = (t: Task) =>
  (t.summary ?? promptTitle(t.prompt))
    .replace(/[（(]https?:\/\/[^）)]*[）)]/g, "")
    .replace(/[：:，,。\s]+$/, "")
    .trim();

/** 出错的原因，说人话：不带工具名和参数 JSON */
export function attentionReason(a: ActivityItem): string {
  if (a.kind === "blocked")
    return `被拦截：${a.text.match(/（已拦截：(.*)）$/s)?.[1] ?? a.text}`;
  if (a.kind === "action_failed")
    return "agentd 重启时有个对外操作还没返回，不确定生效没有";
  return a.text;
}

/** 出错或中断那一栏的一行：任务名 + 原因 */
export function attentionText(a: ActivityItem): string {
  const t = a.taskId ? tasks().get(a.taskId) : undefined;
  const reason = attentionReason(a);
  return t ? `${taskName(t)}：${reason}` : reason;
}
/**
 * 做完了等你过目的任务（新的在前）：你看过点确认才进「已完成」。
 * 待办交给它做的那次执行不算，那条待办本身已在「待你处理」里；
 * 需求的附属对话、被接手的旧会话、主对话又在跑的，也不用你看。
 */
export const reviewTasks = () => {
  const work = new Set(
    todos()
      .map((t) => t.work?.taskId)
      .filter(Boolean),
  );
  return [...tasks().values()]
    .filter((t) => {
      if (!awaitingReview(t) || work.has(t.id) || t.side || superseded(t))
        return false;
      const story = storyOf(t);
      const main = story ? mainTaskOf(story) : null;
      return !main || !isBusy(main);
    })
    .sort((a, b) =>
      (b.finishedAt ?? b.createdAt).localeCompare(a.finishedAt ?? a.createdAt),
    );
};
/** 今天完成的事：做完且你看过的任务 + 勾掉的待办（按流水计；还在等你过目的不算） */
export const todayDoneCount = () => {
  const seen = new Set<string>();
  return activity().filter((a) => {
    if (!isToday(a.at)) return false;
    if (a.kind === "todo_done") return true;
    if (a.kind !== "task_done" || !a.taskId) return a.kind === "task_done";
    const t = tasks().get(a.taskId);
    if ((t && awaitingReview(t)) || seen.has(a.taskId)) return false;
    seen.add(a.taskId);
    return true;
  }).length;
};

/** 今天该做的待办：没定截止日、今天截止、已逾期；以后才截止的先收起来 */
export const todayTodos = () =>
  todos().filter((t) => !t.due || t.due <= todayKey());
/** 以后才截止的待办 */
export const laterTodos = () =>
  todos().filter((t) => !!t.due && t.due > todayKey());

/** Meegle 里今天就该处理的：缺陷、漏排期全算；未提测算前端排期覆盖今天的（开始日 ≤ 今天）和已逾期的；已提测的不用你再动手，不算 */
export const todayMeegle = () =>
  meegleItems().filter((i) => {
    if (i.kind === "submitted") return false;
    return (
      i.kind !== "untested" ||
      !i.due ||
      i.due <= todayKey() ||
      (!!i.start && i.start <= todayKey())
    );
  });
/** 前端排期覆盖今天（首尾两天都算）；老版本 agentd 没有开始日，只认截止日就是今天的 */
export const coversToday = (i: MeegleItem): boolean =>
  !!i.due && i.due >= todayKey() && (i.start ?? i.due) <= todayKey();
/** 需求「开始开发」派出的最近一个任务：推送来的任务优先（状态最新），没见过就用列表里带的 */
/** 提示词里带着这条链接，且后面不紧跟数字（免得 …/123 认成 …/1234） */
function mentionsUrl(prompt: string, url: string): boolean {
  for (let at = prompt.indexOf(url); at >= 0; at = prompt.indexOf(url, at + 1))
    if (!/\d/.test(prompt[at + url.length] ?? "")) return true;
  return false;
}
export const meegleWork = (
  i: MeegleItem,
): { taskId: string; status: TaskStatus } | null => {
  const key = `meegle:${i.id}`;
  // 都看挂在 meegle:<id> 上的任务；缺陷再看「让它修」的提示词里有没有它的链接（一次派多条时没有 objectKey）
  const mine = (t: Task) =>
    t.objectKey === key || (i.kind === "bug" && mentionsUrl(t.prompt, i.url));
  const seen = [...tasks().values()]
    .filter(mine)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
  return seen ? { taskId: seen.id, status: seen.status } : (i.work ?? null);
};
/** 这条缺陷已经派给它修、还没了结（排队、在跑、等你决定或等人回复）：不能再派一次 */
export const bugFixActive = (i: MeegleItem): boolean => {
  const s = meegleWork(i)?.status;
  return (
    s === "queued" ||
    s === "running" ||
    s === "waiting_decision" ||
    s === "waiting_reply"
  );
};
/** 以后才到期的未提测需求 */
export const laterMeegle = () =>
  meegleItems().filter(
    (i) => i.kind === "untested" && !!i.due && i.due > todayKey(),
  );

/** 登录失效、要你去终端重新登录的外部服务 */
export interface LoginNeeded {
  key: "slack" | "calendar" | "meegle";
  name: string;
  /** 要跑的登录命令 */
  cmd: string;
}

const SERVICE_NAMES: Record<LoginNeeded["key"], string> = {
  slack: "Slack",
  calendar: "Google 日历",
  meegle: "Meegle",
};

/** 从 agentd 状态里挑出登录失效的服务（老版本 agentd 没有 login 字段，就不提示） */
export function loginsNeeded(s: AgentState | null): LoginNeeded[] {
  if (!s) return [];
  const out: LoginNeeded[] = [];
  for (const key of ["slack", "calendar", "meegle"] as const) {
    const cmd = s[key]?.login;
    if (cmd && s[key]?.status !== "ok")
      out.push({ key, name: SERVICE_NAMES[key], cmd });
  }
  return out;
}

export const loginNeeded = computed(() => loginsNeeded(state()));
