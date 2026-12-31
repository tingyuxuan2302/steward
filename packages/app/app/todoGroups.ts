import type { ReplyTarget, Task, Todo } from "../../protocol/src/index";

/**
 * 同一件事的待办折成一组：派活链（A 记的待办交给 B 做、B 又记了一条…）连在一起的、
 * 提到同一个 Meegle 工作项（链接 detail/<id>、分支或 worktree 里的 m-<id>）的，算同一件事。
 * 老数据里一件事常堆着好几条「下一步」，列表里只给一行，展开才看历史。
 */
export interface TodoGroup {
  key: string;
  /** 按记下的先后，最后一条是最新的下一步 */
  todos: Todo[];
  latest: Todo;
  /** 这件事叫什么：Meegle 需求标题，其次最早那条待办的标题 */
  title: string;
}

export const idsInText = (text: string) =>
  [...text.matchAll(/(?:\/detail\/|(?:^|[^A-Za-z0-9])m-)(\d{6,})/g)].map(
    (m) => m[1],
  );

export const idsOfTask = (t: Task | undefined) =>
  t
    ? [
        ...(t.objectKey?.match(/^meegle(?:-comment)?:(\d+)$/)?.slice(1) ?? []),
        ...idsInText(
          [t.workspace?.branch, t.workspace?.path, t.cwd]
            .filter(Boolean)
            .join("\n"),
        ),
      ]
    : [];

/**
 * 任务属于哪个需求（一个）：先看 worktree 分支 / 目录里的 m-<id>，再看会话键 meegle:<id>。
 * 和 agentd 的 storyIdOf 一致：在需求 worktree 里修缺陷，算这个需求的事。
 */
export const storyIdOf = (t: Pick<Task, "objectKey" | "workspace">) =>
  idsInText(t.workspace?.branch ?? "")[0] ??
  idsInText(t.workspace?.path ?? "")[0] ??
  t.objectKey?.match(/^meegle:(\d+)$/)?.[1] ??
  null;

/**
 * 待办说的是哪件 Meegle 事：agentd 存下的 storyId 为准（说明会被改写，链接可能早没了）；没存的看它的任务；任务看不出来才看字面，
 * 字面上同时提到好几个的不算（不然两个需求会被它串成一件）。
 */
export const idsOfTodo = (
  t: Todo,
  taskOf: (id: string) => Task | undefined,
): string[] => {
  const own = t.taskId ? idsOfTask(taskOf(t.taskId)) : [];
  if (t.storyId || own.length)
    return [...new Set([...(t.storyId ? [t.storyId] : []), ...own])];
  const said = [
    ...new Set(idsInText(`${t.title}\n${t.detail ?? ""}\n${t.link ?? ""}`)),
  ];
  return said.length === 1 ? said : [];
};

/**
 * 待办跟着哪个对话算一件事。周报会把好几个需求都过一遍，顺手给某个需求记的待办是那个需求的事，
 * 不跟着周报走——不然周报要你回话的卡片会被这条待办带进那个需求里。没点名需求的仍算周报自己的。
 */
export const originOfTodo = (
  t: Todo,
  taskOf: (id: string) => Task | undefined,
): string | null =>
  t.taskId &&
  taskOf(t.taskId)?.objectKey?.startsWith("weekly-report:") &&
  idsOfTodo(t, taskOf).length
    ? null
    : t.taskId;

/**
 * 任务所在的功能 worktree（主仓之外另开的那个目录），和 agentd 的 taskFeatureWorktree 一致：
 * 同一个 worktree 里先后开的对话共用一个分支、一份没提交的改动，算同一件事（侧边栏也是按它归成一行）。
 * 主仓里什么事都可能做，不能凭目录归。
 */
export const featureWorktreeOf = (
  t: Pick<Task, "workspace"> | undefined,
): string | null => {
  const w = t?.workspace;
  return w?.path && w.repoPath && w.path !== w.repoPath ? w.path : null;
};

/**
 * 回复目标所在的 Slack 线程，和线程会话键同一写法。同一个线程先后可能由两个对话接手
 * （开头那条归整段私信的对话，后面的回复另起），任务的会话键对不上，靠它认出是一件事。
 */
export const threadKeyOf = (r: ReplyTarget | null | undefined): string | null =>
  r?.threadTs ? `slack:${r.channel}:${r.threadTs}` : null;

export const plainTodoTitle = (title: string) => title.replace(/^跟进：/, "");

/**
 * 只是「去开个会」的待办（参加 X 评审、进 X 的 Google Meet），归「今天的会议」，不算要你处理的事。
 * 每个分句都得是进会才算：「参加评审会，评估工时」还有别的活，「决定是否参加」要你拿主意，都不算。
 */
export const isMeetingTodo = (t: Pick<Todo, "title" | "work">) =>
  !t.work &&
  !/是否|要不要/.test(t.title) &&
  t.title
    .replace(/（[^）]*）|\([^)]*\)/g, "")
    .split(/[，,；;。]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .every((s) =>
      /(参加|加入|(?<![跟推改])进).*(会|会议|评审|Meet|Zoom)$/i.test(s),
    );

/** 待办说明里带的会议链接就是日历里这场：两边是同一个会 */
export const sameMeeting = (
  t: Pick<Todo, "title" | "detail" | "link">,
  meetUrl: string | null,
) =>
  !!meetUrl &&
  `${t.title}\n${t.detail ?? ""}\n${t.link ?? ""}`.includes(
    meetUrl.replace(/^https?:\/\//, "").replace(/[?#].*$/, ""),
  );

export function groupTodos(
  list: Todo[],
  taskOf: (id: string) => Task | undefined,
  storyTitle: (meegleId: string) => string | null = () => null,
): TodoGroup[] {
  const parent = list.map((_, i) => i);
  const find = (i: number): number =>
    parent[i] === i ? i : (parent[i] = find(parent[i]));
  const owner = new Map<string, number>();
  const link = (key: string, i: number) => {
    const j = owner.get(key);
    if (j === undefined) owner.set(key, i);
    else parent[find(i)] = find(j);
  };
  const meegle = list.map((t) => idsOfTodo(t, taskOf));
  list.forEach((t, i) => {
    const origin = originOfTodo(t, taskOf);
    if (origin) link(`task:${origin}`, i);
    if (t.work) link(`task:${t.work.taskId}`, i);
    for (const id of meegle[i]) link(`meegle:${id}`, i);
    const thread = threadKeyOf(t.replyTarget);
    if (thread) link(thread, i);
  });
  const groups = new Map<number, number[]>();
  list.forEach((_, i) => {
    const r = find(i);
    groups.set(r, [...(groups.get(r) ?? []), i]);
  });
  // 组的先后按组里第一条在原列表里的位置（原列表已经把在做的排在前面）
  return [...groups.values()].map((idx) => {
    const todos = idx
      .map((i) => list[i])
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const story = idx
      .flatMap((i) => meegle[i])
      .map(storyTitle)
      .find(Boolean);
    return {
      key: todos[0].id,
      todos,
      latest: todos[todos.length - 1],
      title: story ?? plainTodoTitle(todos[0].title),
    };
  });
}

/** 任务属于哪件事：Meegle 需求号，其次会话键，都没有就自己一件 */
export const taskThreadKey = (t: Task) =>
  idsOfTask(t)[0] ? `meegle:${idsOfTask(t)[0]}` : (t.objectKey ?? `task:${t.id}`);

/** 同一件事的任务折成一组（保持原顺序，组内最后一个是最新的） */
export function groupTasks(list: Task[]): Task[][] {
  const groups = new Map<string, Task[]>();
  for (const t of list) {
    const k = taskThreadKey(t);
    groups.set(k, [...(groups.get(k) ?? []), t]);
  }
  return [...groups.values()];
}
