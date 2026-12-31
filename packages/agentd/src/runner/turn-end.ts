// 一轮跑完时任务记成什么：有待你决定的 → 待你决定；还有后台活没回来 → 仍在执行中；agent 声明了在等别人回话 → 等待回复；
// 留了要你本人跟进的事（待办）→ 待你跟进，你勾掉或手动标记才算完；否则做完了（后台活挂太久、说不准完没完的，一律进「待你处理」由你确认）。SDK runner 与终端 runner 共用。
import type { Decision, Task } from "@personal-agent/protocol";
import type { Ledger } from "../ledger/ledger.js";
import type { PendingBackground } from "./background.js";
import { isMeegleScheduleKey } from "../meegle/schedule.js";
import { openTodosAbout } from "../todo-thread.js";

const now = () => new Date().toISOString();

export function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.trim().slice(0, 120);
}

/** 你在 Slack / Meegle 亲自回了、卡片随之收掉时，任务的总结 */
export function repliedSummary(
  d: Pick<Decision, "question" | "answer" | "commentTarget">,
): string {
  const said = d.answer?.text?.trim().replace(/\s+/g, " ").slice(0, 60);
  return `你已在 ${d.commentTarget ? "Meegle" : "Slack"} 亲自回复${said ? `「${said}」` : ""}，它准备的回复没发：${d.question}`;
}

/** 这一轮里因为你亲自回复而收掉的卡片，最近一条；没有返回 null */
function repliedThisTurn(ledger: Ledger, taskId: string): Decision | null {
  const since = ledger.getTask(taskId)?.startedAt ?? "";
  return (
    ledger
      .listDecisions({ taskId, status: "answered" })
      .filter(
        (d) => d.answer?.action === "replied" && (d.answeredAt ?? "") >= since,
      )
      .sort((a, b) => (b.answeredAt ?? "").localeCompare(a.answeredAt ?? ""))[0] ??
    null
  );
}

/** 做完不用你过目的任务：Slack 消息、Meegle 评论（要你管的都发了卡片或待办）、「AI 排期」（结果已写进 Meegle，没排上的仍留在漏排期列表里） */
function skipsReview(t: Task | null | undefined): boolean {
  return t?.source === "slack" || t?.source === "meegle" || isMeegleScheduleKey(t?.objectKey);
}

export function endTurn(
  ledger: Ledger,
  taskId: string,
  result: string,
  extra: { costUsd?: number | null } = {},
  /** 这一轮发起、还没回来的后台活（终端 runner 从会话日志里算）：有就还在做，等它们回来 claude 会自己接着跑 */
  background: PendingBackground[] = [],
  /** 这一轮是你在终端里按 Esc 打断的（claude 不会触发 Stop 钩子，从会话日志里认出来） */
  interrupted = false,
): Task {
  const pending = ledger
    .listDecisions({ status: "pending" })
    .filter((d) => d.taskId === taskId);
  if (pending.length)
    return ledger.updateTask(taskId, {
      status: "waiting_decision",
      summary: `待你决定：${pending[0].question}`,
      ...extra,
    });
  const out = background.filter((b) => !b.stale);
  if (out.length) {
    const what = out.map((b) => b.label).find(Boolean);
    const label = `${what ?? "后台活"}${out.length > 1 ? ` 等 ${out.length} 项` : ""}`;
    return ledger.updateTask(taskId, {
      status: "running",
      waitingBackground: label,
      summary: `后台在跑${what ? `：${what}` : ""}${out.length > 1 ? ` 等 ${out.length} 项` : ""}，跑完会接着做`,
      result: result || null,
      finishedAt: null,
      ...extra,
    });
  }
  const waitingFor = ledger.getTask(taskId)?.waitingFor ?? null;
  if (waitingFor)
    return ledger.updateTask(taskId, {
      status: "waiting_reply",
      summary: `等 ${waitingFor}`,
      result: result || null,
      finishedAt: now(),
      ...extra,
    });
  addFollowUpTodo(ledger, taskId, result);
  const followUps = ownOpenTodos(ledger, taskId);
  if (followUps.length)
    return ledger.updateTask(taskId, {
      status: "waiting_you",
      summary: `待你跟进：${followUps[0].title.replace(/^跟进：/, "")}`,
      result: result || null,
      finishedAt: now(),
      ...extra,
    });
  // 它还在查的时候你已经在 Slack 亲自回了、卡片被收掉：它的最终回复还在说「卡片里…」，总结按实际情况写
  const replied = repliedThisTurn(ledger, taskId);
  // 走到这里还有后台活，都是挂了太久的
  const stale = background.length > 0;
  const staleWhat = background.map((b) => b.label).find(Boolean);
  return ledger.updateTask(taskId, {
    status: "done",
    summary: stale
      ? `后台活已跑 2 小时以上，可能还没完${staleWhat ? `：${staleWhat}` : ""}`
      : replied
      ? repliedSummary(replied)
      : interrupted
        ? "你打断了这一轮"
        : firstLine(result) || "已完成",
    result: result || null,
    finishedAt: now(),
    // 做完先进「待你处理」，你看过点确认才算「已完成」；Slack 消息、「AI 排期」处理完不用你过目，直接算看过；
    // 后台活说不准完没完的例外，来源是什么都要你确认
    reviewedAt: !stale && skipsReview(ledger.getTask(taskId)) ? now() : null,
    ...extra,
  });
}

/**
 * 这个任务留给你、还没勾掉的待办。你回原对话让它接着干的那些（执行任务就是它自己）不算：
 * 这一轮做完它们进「待你处理」，由你确认后勾掉；这一轮里又被它改写的重新算回你的。
 */
export function ownOpenTodos(ledger: Ledger, taskId: string) {
  return ledger
    .listTodos({ status: "open" })
    .filter((t) => t.taskId === taskId && t.work?.taskId !== taskId);
}

/** 标题像「还需要你做」「需要你确认」「待你处理」这类：后面列的是要用户本人跟进的事 */
const FOLLOW_UP_HEADING =
  /^(?:#{1,6}\s*|\*\*)?\s*(?:还需要你|需要你|待你|留给你|交给你|请你|你还需要|你需要|你来)[^\n]{0,16}?(?:\*\*)?\s*[:：]?\s*$/;
/** 下一节的标题：markdown 标题，或整行加粗 */
const HEADING = /^(?:#{1,6}\s+\S|\*\*[^*]+\*\*\s*[:：]?\s*$)/;

/** 从最终回复里抠出「还需要你做」那一节的正文；没有返回 null */
export function followUpSection(result: string): string | null {
  const lines = result.split("\n");
  const start = lines.findIndex((l) => FOLLOW_UP_HEADING.test(l.trim()));
  if (start < 0) return null;
  const body: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (HEADING.test(l.trim())) break;
    body.push(l);
  }
  const text = body.join("\n").trim();
  return text || null;
}

/**
 * 兜底：agent 在最终回复里列了「还需要你做」却没调 add_todo / request_decision，
 * 任务会落进「已完成」，你得到处翻才找得到。这里自动记一条待办，任务随之记为「待你跟进」。
 * 这个任务已有没勾掉的待办（agent 自己记过）、或这一轮改写过待办，就不重复记；
 * 同一件事（派活链 / 会话 / 同一个 Meegle 需求）已有未完成待办，就把最新那条的说明改写成这次的后续，不另起一条。
 */
function addFollowUpTodo(ledger: Ledger, taskId: string, result: string): void {
  const section = followUpSection(result);
  if (!section) return;
  if (ownOpenTodos(ledger, taskId).length) return;
  const task = ledger.getTask(taskId);
  // 这一轮它已经把后续写进别的对话留下的那条了：再兜底会拿整节回复盖掉另一条待办
  if (task?.startedAt && ledger.rewroteTodoSince(taskId, task.startedAt)) return;
  const about = task ? openTodosAbout(ledger, task, section) : [];
  // 先认自己记的那条（正交给这一轮在做，所以上面没算进来）；别的任务记的可能是另一件要做的事，不拿来覆盖
  const latest = about.filter((x) => x.taskId === taskId).at(-1) ?? about.at(-1);
  if (latest) {
    ledger.rewriteTodo(latest.id, { title: latest.title, detail: section }, taskId);
    return;
  }
  const what = firstLine(result).replace(/^[#*\s]+|\*+$/g, "").slice(0, 30);
  ledger.createTodo({
    taskId,
    title: `跟进：${what || "任务留给你的后续"}`,
    detail: section,
    link: null,
    due: null,
    replyTarget: null,
  });
}
