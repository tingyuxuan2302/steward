// 同一件事从不同地方派出新任务时，旧的那条跟着收尾：不然「待你处理」里会挂着好几份同一件事。
//   - 认出新任务挂在哪件事上（Slack 会话 / Meegle 工作项），给它 objectKey；
//   - 那件事上旧任务留下的待决定作废、待办交给新任务做、在等回话的和做完没过目的都算你处理过了。
import type { ReplyTarget, Task } from "@personal-agent/protocol";
import type { Ledger } from "./ledger/ledger.js";
import { closeDecision } from "./decisions.js";
import { meegleKey } from "./meegle/develop.js";

const now = () => new Date().toISOString();

/** Slack 链接对应的会话：和 router 的 slackObjectKey 同一套规则（私信顶层算整个私信，线程按线程，频道单条各算各的） */
export function slackKeyOf(t: ReplyTarget): string | null {
  if (!t.permalink)
    return t.threadTs ? `slack:${t.channel}:${t.threadTs}` : null;
  let thread: string | null = null;
  try {
    thread = new URL(t.permalink).searchParams.get("thread_ts");
  } catch {
    return null;
  }
  if (thread) return `slack:${t.channel}:${thread}`;
  return t.channel.startsWith("D")
    ? `slack:${t.channel}`
    : t.threadTs
      ? `slack:${t.channel}:${t.threadTs}`
      : null;
}

/** 原话里只提到一条 Meegle 工作项（需求或缺陷）时，它的 ID；提到多条就认不准，不挂 */
export function meegleIdIn(text: string): string | null {
  const ids = new Set(
    [...text.matchAll(/\/(?:story|issue)\/detail\/(\d+)(?!\d)/g)].map(
      (m) => m[1]!,
    ),
  );
  return ids.size === 1 ? [...ids][0]! : null;
}

/**
 * 新派的任务挂在哪件事上：带的 Slack 链接 > 原话里的 Meegle 链接。
 * 不按所选 worktree 的需求分支推断：同一个 worktree 里另开的任务常常是别的事，要能并发跑，也不能替你把那边的结果标成看过
 */
export function objectKeyFor(input: { prompt: string; replyTarget: ReplyTarget | null }): string | null {
  if (input.replyTarget) {
    const k = slackKeyOf(input.replyTarget)
    if (k) return k
  }
  const id = meegleIdIn(input.prompt)
  return id ? meegleKey(id) : null
}

/** 旧任务 from 的这件事交给新任务 toId 接着做：待决定作废、待办和在等的 Slack 回复转过去、等回话的收尾、做完的算看过 */
export function handOverTask(
  ledger: Ledger,
  from: Task,
  toId: string,
  note: string,
): void {
  if (from.id === toId || from.status === "queued" || from.status === "running")
    return;
  // 待决定作废：等决定的任务没有别的待决定时随之收尾（算你看过）
  for (const d of ledger
    .listDecisions({ status: "pending" })
    .filter((x) => x.taskId === from.id))
    closeDecision(ledger, d, { action: "superseded", text: note });
  // 它留给你的待办交给新任务做，新任务做完结果挂回待办，你在待办上确认
  for (const t of ledger
    .listTodos({ status: "open" })
    .filter((x) => x.taskId === from.id)) {
    if (t.work && (t.work.status === "queued" || t.work.status === "running"))
      continue;
    ledger.setTodoWork(t.id, toId);
  }
  // 它在 Slack 上等的回复也转过去，不然对方回了叫醒的是旧任务，新任务不知道
  ledger.moveReplyWaits(from.id, toId);
  const cur = ledger.getTask(from.id)!;
  if (cur.status === "waiting_reply")
    ledger.updateTask(cur.id, {
      status: "done",
      waitingFor: null,
      summary: note,
      finishedAt: now(),
      reviewedAt: now(),
    });
  else if (cur.status === "done" && !cur.reviewedAt)
    ledger.updateTask(cur.id, { reviewedAt: now() });
}

/** 这件事（objectKey）上的旧任务都交给新任务 */
export function takeOver(
  ledger: Ledger,
  objectKey: string,
  toId: string,
  note: string,
): void {
  for (const t of ledger.tasksFor(objectKey))
    handOverTask(ledger, t, toId, note);
}
