// 一件事只留一条待办：同一条派活链（原对话 → 让它去做的执行任务 → 再派出去的…）、同一会话（objectKey）、
// 同一个 Meegle 需求、同一个功能 worktree 下的未完成待办算同一件事。agent 再记待办、兜底补「跟进」时都先找这里，有就改写，不新增。
import type { ReplyTarget, Task, Todo } from "@personal-agent/protocol";
import { replyTargetOf } from "./slack/reply-target.js";
import type { Ledger } from "./ledger/ledger.js";

/** 文字里提到的 Meegle 工作项号：链接里的 detail/<id>、分支风格的 m-<id> */
export function meegleIdsInText(text: string): string[] {
  const ids = new Set<string>();
  for (const m of text.matchAll(/(?:\/detail\/|(?:^|[^A-Za-z0-9])m-)(\d{6,})/g))
    ids.add(m[1]);
  return [...ids];
}

/** 任务挂在哪个 Meegle 需求上：会话键 meegle:<id>，或 worktree 分支 / 路径里的 m-<id> */
export function taskMeegleIds(
  t: Pick<Task, "objectKey" | "cwd" | "workspace">,
): string[] {
  const ids = new Set<string>();
  const key = t.objectKey?.match(/^meegle:(\d+)$/)?.[1];
  if (key) ids.add(key);
  for (const s of [t.workspace?.branch, t.workspace?.path, t.cwd])
    for (const id of meegleIdsInText(s ?? "")) ids.add(id);
  return [...ids];
}

/**
 * 任务属于哪个需求（一个）：先看 worktree 分支 / 目录里的 m-<id>，再看会话键 meegle:<id>。
 * 在需求 worktree 里修缺陷的任务键是缺陷号，但它是这个需求的事，所以分支优先。
 */
export function storyIdOf(
  t: Pick<Task, "objectKey" | "workspace">,
): string | null {
  return (
    meegleIdsInText(t.workspace?.branch ?? "")[0] ??
    meegleIdsInText(t.workspace?.path ?? "")[0] ??
    t.objectKey?.match(/^meegle:(\d+)$/)?.[1] ??
    null
  );
}

/**
 * 任务所在的功能 worktree（主仓之外另开的那个目录）；在主仓里干活的不算——主仓里什么事都可能做，不能凭目录归成一件事。
 * 没挂 Meegle 需求的手动派活，你在同一个 worktree 里另开对话接着做，靠它认出是同一件事。
 */
export function taskFeatureWorktree(
  t: Pick<Task, "workspace">,
): string | null {
  const w = t.workspace;
  return w && w.path !== w.repoPath ? w.path : null;
}

type ThreadTask = Pick<
  Task,
  "id" | "objectKey" | "cwd" | "workspace" | "trigger" | "replyTarget"
>;

const isWeeklyReport = (t: Pick<Task, "objectKey"> | null | undefined) =>
  !!t?.objectKey?.startsWith("weekly-report:");

/** 文字只点名了一个需求时它的 ID；没点名、点了好几个都算不准 */
const soleStoryIn = (text: string): string | null => {
  const ids = meegleIdsInText(text);
  return ids.length === 1 ? ids[0] : null;
};

/**
 * 文字明确点名的那一个需求：需求链接、分支 m-<id>、「需求 <id>」。缺陷链接不算——
 * 「这次不含缺陷 X 的修复」说的不是 X 的事。没点名、点了好几个都是 null
 */
export const namedStoryIn = (text: string): string | null => {
  const ids = new Set(
    [
      ...text.matchAll(
        /(?:\/story\/detail\/|(?:^|[^A-Za-z0-9])m-|需求\s*[#:：]?\s*)(\d{6,})/g,
      ),
    ].map((m) => m[1]),
  );
  return ids.size === 1 ? [...ids][0] : null;
};

/** 待办属于哪个需求：记下它的任务有需求就是那个，否则看文字点名的 */
export const storyOfNewTodo = (
  own: Pick<Task, "objectKey" | "workspace"> | null | undefined,
  text: string,
): string | null => (own ? storyIdOf(own) : null) ?? namedStoryIn(text);

/** 待办说的是哪一个需求：存下来的为准，没存的老数据才看文字 */
const soleStoryOf = (x: Todo): string | null =>
  x.storyId ?? soleStoryIn(todoText(x));

/** Slack 线程：同一个线程里说的是一件事。整段私信的会话键认不出线程，要看回复目标 */
const threadOf = (r: ReplyTarget | null): string | null =>
  r?.threadTs ? `${r.channel}:${r.threadTs}` : null;

export const todoText = (x: Pick<Todo, "title" | "detail" | "link">) =>
  `${x.title}\n${x.detail ?? ""}\n${x.link ?? ""}`;

/**
 * relatedOpenTodos 里和 text 说的是同一件事的。周报会把好几个需求都过一遍，它记的待办按点名的需求分开算
 * （客户端 originOfTodo 同一口径），不然给第二个需求记待办时会被要求改写第一个需求的那条；别的任务原样返回。
 */
export function openTodosAbout(
  ledger: Pick<Ledger, "listTodos" | "getTask">,
  task: ThreadTask,
  text: string,
): Todo[] {
  const open = relatedOpenTodos(ledger, task, text);
  if (!isWeeklyReport(task)) return open;
  const story = soleStoryIn(text);
  return open.filter((x) => soleStoryOf(x) === story);
}

/**
 * 这个任务所属那件事的全部未完成待办，按记下的先后排。
 * text 是正要记的内容：Slack 会话自己不带需求号，只有内容里点了名，也得拿来找。
 */
export function relatedOpenTodos(
  ledger: Pick<Ledger, "listTodos" | "getTask">,
  task: ThreadTask,
  text = "",
): Todo[] {
  const open = ledger.listTodos({ status: "open" });
  const taskOf = new Map<string, Task | undefined>();
  const getTask = (id: string) => {
    if (!taskOf.has(id)) taskOf.set(id, ledger.getTask(id) ?? undefined);
    return taskOf.get(id);
  };
  const ids = new Set(taskMeegleIds(task));
  const named = ids.size ? null : namedStoryIn(text);
  if (named) ids.add(named);
  const thread = threadOf(replyTargetOf(task));
  const worktree = taskFeatureWorktree(task);
  const todoIds = (x: Todo) => {
    const own = x.taskId ? getTask(x.taskId) : undefined;
    return [
      ...(x.storyId ? [x.storyId] : []),
      ...meegleIdsInText(todoText(x)),
      ...(own ? taskMeegleIds(own) : []),
    ];
  };
  /** 周报替某个需求记的：是那个需求的事，不顺着它连到周报、再连到周报记的别的需求 */
  const forStory = (x: Todo) =>
    !!x.taskId &&
    isWeeklyReport(getTask(x.taskId)) &&
    soleStoryOf(x) !== null;
  const chain = new Set([task.id]);
  const hit = new Set<string>();
  // 派活链会一层层往外连：A 记的待办交给 B 做，B 又记了一条交给 C…，连到不再变为止
  for (let grew = true; grew;) {
    grew = false;
    for (const x of open) {
      if (hit.has(x.id)) continue;
      const linked =
        (x.taskId &&
          (forStory(x) ? x.taskId === task.id : chain.has(x.taskId))) ||
        (x.work && chain.has(x.work.taskId)) ||
        (task.objectKey &&
          x.taskId &&
          getTask(x.taskId)?.objectKey === task.objectKey) ||
        todoIds(x).some((id) => ids.has(id)) ||
        (thread !== null && threadOf(x.replyTarget) === thread) ||
        (worktree !== null &&
          x.taskId !== null &&
          taskFeatureWorktree(getTask(x.taskId) ?? { workspace: null }) ===
            worktree);
      if (!linked) continue;
      hit.add(x.id);
      grew = true;
      if (forStory(x)) {
        // 从周报这头看，到这条为止；从需求那头看，照常连到在做它的任务
        if (x.work && !isWeeklyReport(task)) chain.add(x.work.taskId);
        continue;
      }
      if (x.taskId) chain.add(x.taskId);
      if (x.work) chain.add(x.work.taskId);
    }
  }
  return open
    .filter((x) => hit.has(x.id))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/**
 * 同一件事上又一个任务开始等人：更早那些只是「在等」标记的任务收掉，免得「在等别人回复」里一件事挂好几行。
 * 挂着 Slack 回复等待或审批等待的不动——对方回了 / 审批有结果要靠它们续上。返回收掉的任务 id。
 */
export function supersedeOlderWaits(
  ledger: Pick<
    Ledger,
    "listTasks" | "hasReplyWait" | "listApprovalWaits" | "finishWaiting" | "updateTask"
  >,
  task: Pick<Task, "id" | "objectKey" | "cwd" | "workspace">,
): string[] {
  const ids = new Set(taskMeegleIds(task));
  const approving = new Set(ledger.listApprovalWaits().map((w) => w.taskId));
  const older = ledger
    .listTasks({ status: ["waiting_reply"] })
    .filter(
      (t) =>
        t.id !== task.id &&
        !t.dismissedAt &&
        ((task.objectKey && t.objectKey === task.objectKey) ||
          taskMeegleIds(t).some((id) => ids.has(id))) &&
        !approving.has(t.id) &&
        !ledger.hasReplyWait(t.id),
    );
  for (const t of older) {
    ledger.finishWaiting(t.id);
    ledger.updateTask(t.id, { summary: `同一件事已由后来的任务接着等：${t.waitingFor ?? ""}` });
  }
  return older.map((t) => t.id);
}
