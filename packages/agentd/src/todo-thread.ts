// 一件事只留一条待办：同一条派活链（原对话 → 让它去做的执行任务 → 再派出去的…）、同一会话（objectKey）、
// 同一个 Meegle 需求、同一个功能 worktree 下的未完成待办算同一件事。agent 再记待办、兜底补「跟进」时都先找这里，有就改写，不新增。
import type { Task, Todo } from "@personal-agent/protocol";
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

/** 这个任务所属那件事的全部未完成待办，按记下的先后排 */
export function relatedOpenTodos(
  ledger: Pick<Ledger, "listTodos" | "getTask">,
  task: Pick<Task, "id" | "objectKey" | "cwd" | "workspace">,
): Todo[] {
  const open = ledger.listTodos({ status: "open" });
  const taskOf = new Map<string, Task | undefined>();
  const getTask = (id: string) => {
    if (!taskOf.has(id)) taskOf.set(id, ledger.getTask(id) ?? undefined);
    return taskOf.get(id);
  };
  const ids = new Set(taskMeegleIds(task));
  const worktree = taskFeatureWorktree(task);
  const todoIds = (x: Todo) => {
    const own = x.taskId ? getTask(x.taskId) : undefined;
    return [
      ...meegleIdsInText(`${x.title}\n${x.detail ?? ""}\n${x.link ?? ""}`),
      ...(own ? taskMeegleIds(own) : []),
    ];
  };
  const chain = new Set([task.id]);
  const hit = new Set<string>();
  // 派活链会一层层往外连：A 记的待办交给 B 做，B 又记了一条交给 C…，连到不再变为止
  for (let grew = true; grew;) {
    grew = false;
    for (const x of open) {
      if (hit.has(x.id)) continue;
      const linked =
        (x.taskId && chain.has(x.taskId)) ||
        (x.work && chain.has(x.work.taskId)) ||
        (task.objectKey &&
          x.taskId &&
          getTask(x.taskId)?.objectKey === task.objectKey) ||
        todoIds(x).some((id) => ids.has(id)) ||
        (worktree !== null &&
          x.taskId !== null &&
          taskFeatureWorktree(getTask(x.taskId) ?? { workspace: null }) ===
            worktree);
      if (!linked) continue;
      hit.add(x.id);
      grew = true;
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
