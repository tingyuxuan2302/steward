// 一个需求一个入口、一个出口：
//   - 入口：同一需求只有一条主对话（见 ledger.mainTaskFor），再派活、点「继续」都送进它，不另起会话；
//   - 出口：对话跑完就是跑完，不用你点；这件事做没做完由你点「确认完成」，相关的卡片、待办、在等的一起收掉，可以撤回。
import type { Task, TaskStatus, WorkspaceRequest } from "@personal-agent/protocol";
import type { ApprovalWait, Ledger } from "./ledger/ledger.js";
import { supersedeForNewTurn } from "./decisions.js";
import { meegleIdsInText, storyIdOf } from "./todo-thread.js";

export interface ContinueDeps {
  ledger: Ledger;
  queue: { enqueue(t: Task): void };
  /** 主对话正在跑：把话打进它的终端，它做完手上这一步就看到；不给（SDK 模式）就得等它停下 */
  say?: (taskId: string, text: string) => Promise<unknown>;
  /** 换到你选的 worktree 接着做（handoffTask） */
  handoff?: (
    taskId: string,
    req: WorkspaceRequest,
    note: string,
  ) => Promise<Task>;
}

/** 把一段话送进主对话接着做；wreq 是你指定的 worktree，和它现在的不同就搬过去 */
export async function continueMain(
  main: Task,
  text: string,
  deps: ContinueDeps,
  wreq: WorkspaceRequest | null = null,
): Promise<Task> {
  const { ledger } = deps;
  if (main.status === "queued")
    throw new Error("这个需求的对话正在排队，等它开跑再说");
  if (main.status === "running") {
    if (!deps.say) throw new Error("这个需求的对话还在跑，等这一轮停下再说");
    await deps.say(main.id, text);
    return ledger.getTask(main.id)!;
  }
  if (wreq && deps.handoff && !("path" in wreq && wreq.path === main.workspace?.path))
    return deps.handoff(main.id, wreq, text);
  supersedeForNewTurn(ledger, main.id);
  const task = ledger.requeueWithPrompt(main.id, text);
  deps.queue.enqueue(task);
  return task;
}

/** 完成之前的样子，撤回时照着恢复（作废的卡片恢复不了，那条任务回到「待你处理」） */
interface StoryUndo {
  tasks: {
    id: string;
    status: TaskStatus;
    waitingFor: string | null;
    finishedAt: string | null;
    reviewedAt: string | null;
  }[];
  todoIds: string[];
  approvalWaits: ApprovalWait[];
}

const now = () => new Date().toISOString();

export const storyTasks = (ledger: Ledger, id: string): Task[] =>
  ledger.listTasks().filter((t) => storyIdOf(t) === id);

/**
 * 需求完成：卡片作废、待办勾掉、在等的不等了、没过目的算看过。
 * 还有对话在跑就拒绝；设了提醒还没到点的待办留着（多半是到点才做的事，比如发布）。
 */
export function finishStory(
  ledger: Ledger,
  id: string,
  /** 今日页里和这个需求归成一行、但自己不带需求号的（同一 Slack 线程之类），一起收 */
  extra: { taskIds: string[]; todoIds: string[] } = { taskIds: [], todoIds: [] },
): { kept: number } {
  const tasks = storyTasks(ledger, id);
  const own = new Set(tasks.map((t) => t.id));
  for (const x of new Set(extra.taskIds)) {
    const t = own.has(x) ? null : ledger.getTask(x);
    if (t) tasks.push(t);
  }
  if (!tasks.length && !extra.todoIds.length)
    throw new Error("这个需求还没有对话");
  if (tasks.some((t) => t.status === "queued" || t.status === "running"))
    throw new Error("这个需求还有对话在跑，等它停下再完成");
  const ids = new Set(tasks.map((t) => t.id));
  const undo: StoryUndo = { tasks: [], todoIds: [], approvalWaits: [] };
  for (const t of tasks)
    if (
      t.status.startsWith("waiting_") ||
      (t.status === "done" && !t.reviewedAt)
    )
      undo.tasks.push({
        id: t.id,
        status: t.status,
        waitingFor: t.waitingFor ?? null,
        finishedAt: t.finishedAt,
        reviewedAt: t.reviewedAt ?? null,
      });
  undo.approvalWaits = ledger
    .listApprovalWaits()
    .filter((w) => ids.has(w.taskId));

  for (const d of ledger.listDecisions({ status: "pending" }))
    if (ids.has(d.taskId))
      ledger.answerDecision(d.id, { action: "dismiss", text: null });
  let kept = 0;
  for (const x of ledger.listTodos({ status: "open" })) {
    const mentioned = meegleIdsInText(
      `${x.title}\n${x.detail ?? ""}\n${x.link ?? ""}`,
    );
    const mine =
      extra.todoIds.includes(x.id) ||
      (x.taskId && ids.has(x.taskId)) ||
      (x.work && ids.has(x.work.taskId)) ||
      // 只提到这一个需求的才算；同时提到别的需求的留给你自己勾
      (x.storyId
        ? x.storyId === id
        : mentioned.length === 1 && mentioned[0] === id);
    if (!mine) continue;
    if (x.remindAt && !x.remindedAt) {
      kept++;
      continue;
    }
    ledger.completeTodo(x.id);
    undo.todoIds.push(x.id);
  }
  for (const w of undo.approvalWaits) ledger.clearApprovalWaits(w.taskId);
  for (const t of undo.tasks)
    ledger.updateTask(t.id, {
      status: "done",
      waitingFor: null,
      finishedAt: t.finishedAt ?? now(),
      reviewedAt: now(),
    });
  ledger.setStoryDone(id, now(), undo);
  return { kept };
}

/** 不挂需求的一件事：对话算看过、不再等，待办勾掉。每个对话记下自己的快照，撤回时连它的待办一起放回来 */
function finishLoose(
  ledger: Ledger,
  taskIds: string[],
  todoIds: string[],
): { kept: number } {
  const tasks = [...new Set(taskIds)].flatMap((id) => ledger.getTask(id) ?? []);
  if (tasks.some((t) => t.status === "queued" || t.status === "running"))
    throw new Error("这件事还有对话在跑，等它停下再完成");
  const open = ledger
    .listTodos({ status: "open" })
    .filter((x) => todoIds.includes(x.id));
  const todos = open.filter((x) => !x.remindAt || x.remindedAt);
  // 留了事给你的对话：它的待办这次全收了，就一起记完成，撤回时也一起回来
  const closed = new Set(todos.map((x) => x.id));
  const all = ledger.listTodos({ status: "open" });
  for (const id of new Set(todos.map((x) => x.taskId))) {
    const t = id && !tasks.some((k) => k.id === id) ? ledger.getTask(id) : null;
    if (
      t?.status === "waiting_you" &&
      all.every((x) => x.taskId !== id || closed.has(x.id))
    )
      tasks.push(t);
  }
  const waits = ledger.listApprovalWaits();
  for (const x of todos) ledger.completeTodo(x.id);
  const closing = tasks.filter(
    (t) => t.status.startsWith("waiting_") || (t.status === "done" && !t.reviewedAt),
  );
  // 待办跟着留下它、做它的对话撤回；都不沾的挂在第一个上
  const holderOf = (x: (typeof todos)[number]) =>
    closing.find((t) => t.id === x.taskId) ??
    closing.find((t) => t.id === x.work?.taskId) ??
    closing[0];
  for (const t of closing) {
    ledger.clearApprovalWaits(t.id);
    ledger.updateTask(
      t.id,
      {
        status: "done",
        waitingFor: null,
        finishedAt: t.finishedAt ?? now(),
        reviewedAt: now(),
      },
      {
        undo: {
          status: t.status,
          waitingFor: t.waitingFor ?? null,
          finishedAt: t.finishedAt,
          todoIds: todos.filter((x) => holderOf(x) === t).map((x) => x.id),
          approvalWaits: waits.filter((w) => w.taskId === t.id),
        },
      },
    );
  }
  return { kept: open.length - todos.length };
}

/** 今日页一行就是一件事：你点「确认完成」，它名下的对话、待办、在等的一起收掉 */
export function finishThing(
  ledger: Ledger,
  thing: { storyId: string | null; taskIds: string[]; todoIds: string[] },
): { kept: number } {
  const ids = new Set(thing.taskIds);
  if (thing.storyId)
    for (const t of storyTasks(ledger, thing.storyId)) ids.add(t.id);
  // 点下去的同时它又发了卡片：别把没看过的问题一起作废
  if (ledger.listDecisions({ status: "pending" }).some((d) => ids.has(d.taskId)))
    throw new Error("这件事还有要你回话的卡片，先答完再完成");
  return thing.storyId
    ? finishStory(ledger, thing.storyId, thing)
    : finishLoose(ledger, thing.taskIds, thing.todoIds);
}

/** 撤回需求的「确认完成」 */
export function reopenStory(ledger: Ledger, id: string): void {
  if (!ledger.stories()[id]?.doneAt) throw new Error("这个需求没有标记完成");
  const undo = ledger.storyUndo<StoryUndo>(id);
  for (const todoId of undo?.todoIds ?? []) ledger.reopenTodo(todoId);
  for (const w of undo?.approvalWaits ?? [])
    ledger.addApprovalWaits(w.taskId, [w]);
  for (const t of undo?.tasks ?? []) {
    const lost = t.status === "waiting_decision";
    ledger.updateTask(t.id, {
      status: lost ? "done" : t.status,
      waitingFor: t.waitingFor,
      finishedAt: t.finishedAt,
      reviewedAt: lost ? null : t.reviewedAt,
    });
  }
  ledger.setStoryDone(id, null);
}
