// 用户回答「待你决定」：发送 / 让它继续 / 忽略。
import { existsSync } from "node:fs";
import {
  IGNORED_MARK,
  type Decision,
  type MeegleCommentTarget,
  type Task,
  type Workspace,
  type WorkspaceRequest,
} from "@personal-agent/protocol";
import type { Ledger } from "./ledger/ledger.js";
import { ownOpenTodos, repliedSummary } from "./runner/turn-end.js";
import { addressed, addresseeOf, unsigned } from "./agent/tools.js";
import { watchReplies } from "./slack/dm-wait.js";
import { postComment } from "./meegle/reply.js";
import { kickstartDevLines, meegleIdOfKey } from "./meegle/develop.js";
import {
  claimWorkspace,
  createWorktree,
  toWorkspace,
  type GitExec,
} from "./worktrees.js";

/** 草稿回到的是触发任务的会话：群里要 @ 发消息的人 */
function addresseeOfTask(ledger: Ledger, taskId: string) {
  const task = ledger.getTask(taskId);
  return task ? addresseeOf(task) : null;
}

export interface DecisionDeps {
  ledger: Ledger;
  queue: { enqueue(t: Task): void };
  slack: {
    postMessage(o: {
      channel: string;
      text: string;
      threadTs?: string | null;
    }): Promise<{ channel: string; ts: string }>;
  } | null;
  /** 发到 Meegle 工作项的评论区；没接 Meegle 为 null */
  meegle?: {
    addComment(target: MeegleCommentTarget, text: string): Promise<unknown>;
  } | null;
  /** config.yaml 的 repos：确认「新开 worktree」时由 agentd 在这里建 */
  repos?: string[];
  git?: GitExec;
  /** 你在卡片上换了 worktree 时，由它落成确定的 workspace（新开的由 agentd 建） */
  resolveWorkspace?: (req: WorkspaceRequest) => Promise<Workspace>;
  /** 让原任务换到 worktree 接着它的会话开发（TerminalRunner.relocate）；不给就另起开发任务 */
  relocate?: (
    taskId: string,
    o: { workspace?: Workspace; devModel?: boolean },
  ) => Promise<Task>;
  /** 点确认时它这一轮还没收尾：最多等这么久（默认 15 秒） */
  settleMs?: number;
}

/** 等任务这一轮停下；到点还没停返回 false */
async function settled(
  ledger: Ledger,
  taskId: string,
  ms: number,
): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    const s = ledger.getTask(taskId)?.status;
    if (s !== "running" && s !== "queued") return true;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 200));
  }
}

const now = () => new Date().toISOString();

/** 正在处理的待决定：新开 worktree 要 fetch、检出，期间卡片还是 pending，不能让同一张卡再被处理一次 */
const answering = new WeakMap<Ledger, Set<string>>();

/** 这张卡正在处理（你刚点了发送、还没登记完） */
export const isAnswering = (ledger: Ledger, id: string): boolean =>
  answering.get(ledger)?.has(id) ?? false;

/** 同一张卡一次只处理一个回答；失败了放开，可以再点 */
export async function answerDecision(
  ...args: Parameters<typeof processAnswer>
): Promise<Decision> {
  const [id, , { ledger }] = args;
  const ids = answering.get(ledger) ?? new Set<string>();
  answering.set(ledger, ids);
  if (ids.has(id)) throw new Error("这条正在处理，等它完成");
  ids.add(id);
  try {
    return await processAnswer(...args);
  } finally {
    ids.delete(id);
  }
}

async function processAnswer(
  id: string,
  answer: NonNullable<Decision["answer"]>,
  deps: DecisionDeps,
  /** 确认开发时换的 worktree；不传就用提案里的 */
  override: WorkspaceRequest | null = null,
): Promise<Decision> {
  const { ledger } = deps;
  const d = ledger.getDecision(id);
  if (!d || d.status !== "pending") throw new Error("这条已经处理过了");
  if (answer.action !== "dismiss" && !answer.text?.trim())
    throw new Error("内容不能为空");
  if (answer.action === "develop")
    return await startDev(
      d,
      answer.text!,
      answer.openAnswers ?? [],
      deps,
      override,
    );

  if (answer.action === "send" && d.commentTarget) {
    if (!deps.meegle) throw new Error("没有接入 Meegle");
    const r = await postComment(ledger, deps.meegle, d.commentTarget, answer.text!);
    ledger.recordAction({
      taskId: d.taskId,
      kind: "mcp",
      tool: "meegle.comment（你确认）",
      inputSummary: answer.text!.replace(/\s+/g, " ").slice(0, 120),
      input: JSON.stringify({ ...d.commentTarget, text: answer.text }),
      output: JSON.stringify(r),
      blocked: false,
      blockReason: null,
    });
  } else if (answer.action === "send") {
    if (!d.replyTarget) throw new Error("没有可回复的会话");
    if (!deps.slack) throw new Error("Slack 未配置");
    const r = await deps.slack.postMessage({
      channel: d.replyTarget.channel,
      text: unsigned(addressed(answer.text!, addresseeOfTask(ledger, d.taskId))),
      threadTs: d.replyTarget.threadTs,
    });
    ledger.markOwnPost(r.channel, r.ts);
    const sender = ledger.getTask(d.taskId);
    if (sender)
      watchReplies(ledger, sender, {
        channel: r.channel,
        ts: r.ts,
        threadTs: d.replyTarget.threadTs,
      });
    ledger.recordAction({
      taskId: d.taskId,
      kind: "mcp",
      tool: "slack.reply（你确认）",
      inputSummary: answer.text!.replace(/\s+/g, " ").slice(0, 120),
      input: JSON.stringify({ ...d.replyTarget, text: answer.text }),
      output: JSON.stringify(r),
      blocked: false,
      blockReason: null,
    });
  }
  const answered = ledger.answerDecision(id, answer);
  if (!answered) throw new Error("这条已经处理过了");

  const task = ledger.getTask(d.taskId);
  if (!task || task.status !== "waiting_decision") return answered;
  if (answer.action === "instruct") {
    supersedeForNewTurn(
      ledger,
      task.id,
      `你已在「${d.question.slice(0, 40)}」上让它按指示继续，这条作废`,
    );
    deps.queue.enqueue(
      ledger.requeueWithPrompt(task.id, instructPrompt(d, answer.text!)),
    );
  } else if (answer.action === "send") {
    settleTask(ledger, task.id, `已按你确认的内容回复：${d.question}`);
  } else {
    // 忽略只关这张卡，它留给你的待办不跟着消失
    settleTask(ledger, task.id, `${IGNORED_MARK}${d.question}`, true);
  }
  return answered;
}

/**
 * 「作为指示让它继续」的续跑提示。
 * 开发卡片上点的是指示而不是确认开发：没有开发任务被创建，得说死，
 * 否则它会照提案时那句「用户确认后另起任务」以为已经开工，总结里谎报
 */
export function instructPrompt(d: Decision, text: string): string {
  const base = `用户对「${d.question}」的决定：${text}`;
  if (!d.workspace) return base;
  return [
    base,
    "",
    "注意：用户点的是「作为指示让它继续」，不是「确认在这里开发」。没有开发任务被创建，也没有人在改代码；不要说「开发会另起任务」「已确认开发」。",
    "- 指示是在调整或认可方案（包括把卡片上的问题答在正文里）：把答案并进方案，重新调用 propose_dev 提一张开发卡片，附带的问题已经答了就不要再列，等用户点确认。",
    "- 指示是不做 / 换别的做法：照指示办，总结里如实说没有开发。",
    "- 卡片上的问题我没回答的，不要替我按推荐项定，重新提案时原样留在 openQuestions。",
    askPersonRule(Boolean(d.replyTarget)),
  ].join("\n");
}

/**
 * 「去问人」默认由它代发，不是让我自己去问：来源会话里的人走 reply_slack，
 * 其余的人私信（slack_send_message 发私信 agentd 会自动登记等回复，对方回了接着这个会话）。
 */
function askPersonRule(hasSource: boolean): string {
  const where = hasSource
    ? "要问的人就在来源会话里，用 reply_slack 在来源会话里问；不在来源会话里，先用 slack_search_users 查到对方，再用 Slack 插件的 slack_send_message 私信问。"
    : "用 slack_search_users 查到对方，再用 Slack 插件的 slack_send_message 私信问。";
  return [
    "- 某个问题我的回答是去问人（「我去问 XX」「问下 XX」「先问对方」这类）：由你替我去问，不要把问题留给我。先别重新提案。",
    `  ${where}同一个人的几个问题合成一条消息问清楚（带上背景和候选项），然后调用 wait_for_reply 结束本轮；对方回了会接着这个会话叫你继续，再把答复并进方案重新 propose_dev。`,
    "  只有查不到这个人、或者发送被拒时，才用 add_todo 记下要我去问谁、问什么。",
  ].join("\n");
}

/** 确认开发位置：在那个 worktree 另起一个任务去改；原任务收尾 */
async function startDev(
  d: Decision,
  plan: string,
  openAnswers: string[],
  deps: DecisionDeps,
  override: WorkspaceRequest | null,
): Promise<Decision> {
  const { ledger } = deps;
  const ws = d.workspace;
  if (!ws) throw new Error("这条不是开发确认");
  // 还卡着就不开工：先按你的回答去解决阻塞，拿到接口后它会重新提案
  const blocker = d.openQuestions.find((q) => q.blocking);
  if (blocker)
    throw new Error(`还卡在「${blocker.question}」，先解决阻塞再确认开发`);
  // 附带的问题没答完就不开工：否则原任务收尾成「已完成」，这些问题就没人追了
  const answers = openAnswers.map((a) => a.trim());
  const missing = d.openQuestions.filter((_, i) => !answers[i]);
  if (missing.length)
    throw new Error(
      `还有 ${missing.length} 个问题没回答：${missing[0].question}`,
    );
  // 卡片是这一轮中途发出来的，点得快时它还没收尾：等它停下再搬过去，不能因为它还在跑就另起一个会话。
  // 放在建 worktree 之前：等不到就什么都没动，再点一次就行
  if (
    deps.relocate &&
    !(await settled(ledger, d.taskId, deps.settleMs ?? 15_000))
  )
    throw new Error("它这一轮还没收尾，停下后再点一次确认");
  let workspace: Workspace;
  let fresh: boolean;
  if (override) {
    // 你换了位置：和顶部派活一样校验（只认 config.yaml 仓库的 worktree）
    if (!deps.resolveWorkspace) throw new Error("没有接入 worktree");
    workspace = await claimWorkspace(override, {
      resolve: deps.resolveWorkspace,
    });
    fresh = !("path" in override);
  } else {
    if (ws.exists && !existsSync(ws.path))
      throw new Error(`${ws.path} 已经不存在了`);
    if (!ws.exists && existsSync(ws.path))
      throw new Error(`${ws.path} 已经存在，不能再新开`);
    // 新开的 worktree 由 agentd 自己建，agent 只在建好的目录里干活
    workspace = ws.exists
      ? ws
      : toWorkspace(
          await createWorktree(
            deps.repos ?? [],
            ws.repoPath,
            ws.branch ?? "",
            deps.git,
          ),
        );
    fresh = !ws.exists;
  }
  if (ledger.getDecision(d.id)?.status !== "pending")
    throw new Error("这条已经处理过了");
  const origin = ledger.getTask(d.taskId);
  const lines = [
    `你在 ${workspace.path} 开发一件事（${fresh ? "刚为你新开的 worktree" : "已有 worktree"}，分支 ${workspace.branch ?? "detached"}）。`,
    "",
    `要做的事：${d.question}`,
  ];
  if (d.context.trim()) lines.push("", `背景：\n${d.context}`);
  if (d.replyTarget?.permalink)
    lines.push("", `来源消息：${d.replyTarget.permalink}`);
  lines.push("", `确认过的方案（以此为准）：\n${plan}`);
  if (d.openQuestions.length) {
    lines.push(
      "",
      "方案里留给我的问题，我已经定了（和上面的方案冲突时以这里为准，照做，不要再留给我决定）：",
    );
    d.openQuestions.forEach((q, i) =>
      lines.push(`- ${q.question}\n  我的决定：${answers[i]}`),
    );
  }
  lines.push("", "规则：");
  lines.push(
    `- 只在 ${workspace.path} 里改文件；不要切换分支、不要新开 worktree、不要动别的 worktree 和主仓。`,
    "- 这个目录可能有我没提交的改动：开工前先 git status 看一眼，不要覆盖、不要 stash、不要 reset 它们。",
    "- 改完跑这个仓库的类型检查 / 相关测试，能跑就跑。",
    "- 不要 commit、不要 push、不要发 canary；改动留在工作区给我看。",
    d.replyTarget
      ? "- 不要主动在 Slack 等地方对外发消息，要回对方的话写在总结里；我明确让你回复时，用 reply_slack 回到来源消息。我明确让你发给别人（私信、别的频道）时，用 Slack 插件的 slack_send_message 发，终端会弹确认框等我点头。"
      : "- 不要主动在 Slack 等地方对外发消息，要回对方的话写在总结里；我明确让你发时，用 Slack 插件的 slack_send_message 发，终端会弹确认框等我点头。",
    "- 最终回复：第一行一句话概括结果；然后「改了什么」逐个文件列出；「怎么验证的」；「还需要你做」（review、提交、回复对方等）。",
  );
  const meegleId = meegleIdOfKey(origin?.objectKey);
  if (meegleId) lines.push(...kickstartDevLines(meegleId));
  // 同一件事留在同一个会话里：原任务开过 claude 会话、这一轮停下了，就把它搬到 worktree 接着开发，不另起
  const inPlace =
    !!deps.relocate &&
    !!origin?.sessionId &&
    origin.status !== "running" &&
    origin.status !== "queued";
  if (inPlace) {
    await deps.relocate!(origin!.id, { workspace, devModel: true });
    if (origin!.objectKey)
      ledger.bindWorktree(origin!.objectKey, workspace.path);
    const answered = closeForDev(d, plan, answers, workspace, origin!.id, deps);
    deps.queue.enqueue(
      ledger.requeueWithPrompt(
        origin!.id,
        lines.join("\n"),
        `确认在 ${workspace.path} 开发`,
      ),
    );
    return answered;
  }
  // 来源会话跟着带过去：开发任务做完可以用 reply_slack 回原消息
  // Meegle 需求的开发任务也挂在这条需求上，需求那一行跟着显示进度
  const task = ledger.createTask({
    source: "adhoc",
    prompt: lines.join("\n"),
    cwd: workspace.path,
    workspace,
    replyTarget: d.replyTarget,
    // 来源也带过去：待办 / 历史里照样显示是谁找的你，不会落成「手动派活」
    // 模型不跟：剧本给分诊指定的模型（例如 sonnet）不用来写代码，开发任务用 config.model
    ...(origin?.trigger ? { trigger: { ...origin.trigger, model: null } } : {}),
    ...(meegleId ? { objectKey: origin!.objectKey! } : {}),
  });
  if (origin?.objectKey) ledger.bindWorktree(origin.objectKey, workspace.path);
  // 提案的任务在 Slack 上等的回复转给开发任务：对方回了要叫醒正在开发的那个
  ledger.moveReplyWaits(d.taskId, task.id);
  const answered = closeForDev(d, plan, answers, workspace, task.id, deps);
  settleTask(ledger, d.taskId, `已确认在 ${workspace.path} 开发，开工任务 ${task.id}`);
  deps.queue.enqueue(task);
  return answered;
}

/** 开发确认收掉：这张卡记为确认开发，同一任务别的待决定作废，和提议一起记下的待办勾掉 */
function closeForDev(
  d: Decision,
  plan: string,
  answers: string[],
  workspace: Workspace,
  devTaskId: string,
  deps: DecisionDeps,
): Decision {
  const { ledger } = deps;
  const answered = ledger.answerDecision(d.id, {
    action: "develop",
    text: plan,
    ...(d.openQuestions.length
      ? { openAnswers: answers.slice(0, d.openQuestions.length) }
      : {}),
    ...(devTaskId !== d.taskId ? { devTaskId } : {}),
  });
  if (!answered) throw new Error("这条已经处理过了");
  const note = `已确认在 ${workspace.path} 开发，开工任务 ${devTaskId}`;
  // 同一任务里别的待决定（多半是同一件事又提了一遍）一并作废：开工了，它们就没人该再点
  const siblings = ledger
    .listDecisions({ status: "pending" })
    .filter((x) => x.taskId === d.taskId);
  for (const x of siblings)
    ledger.answerDecision(x.id, { action: "superseded", text: note });
  // 和开发提议一起记下的待办（「去卡片上点确认」这类）随之勾掉；提议之前就有的待办不动
  const since = [d, ...siblings]
    .map((x) => x.createdAt)
    .reduce((a, b) => (a < b ? a : b));
  for (const t of ledger.listTodos({ status: "open" }))
    if (t.taskId === d.taskId && !t.work && t.createdAt >= since)
      ledger.completeTodo(t.id);
  return answered;
}

/**
 * 等决定的任务没有别的待决定了，就收尾成 done。
 * 走到这里都是你已经处理过它（确认、发送、忽略、亲自回了、另派了任务），算你看过，不再进「待你处理」
 */
function settleTask(
  ledger: Ledger,
  taskId: string,
  summary: string,
  /** 还有没勾的待办就记成「待你跟进」，勾完才算完成 */
  keepTodos = false,
): void {
  const task = ledger.getTask(taskId);
  if (!task || task.status !== "waiting_decision") return;
  if (
    ledger.listDecisions({ status: "pending" }).some((x) => x.taskId === taskId)
  )
    return;
  const todo = keepTodos ? ownOpenTodos(ledger, taskId)[0] : undefined;
  if (todo) {
    ledger.updateTask(taskId, {
      status: "waiting_you",
      summary: `待你跟进：${todo.title.replace(/^跟进：/, "")}`,
      finishedAt: now(),
    });
    return;
  }
  ledger.updateTask(taskId, {
    status: "done",
    summary,
    finishedAt: now(),
    reviewedAt: now(),
  });
}

/** 不经过 agentd 的收尾：你在 Slack 亲自回了，或同一会话来了更新的问题 */
export function closeDecision(
  ledger: Ledger,
  d: Decision,
  answer: { action: "replied" | "superseded"; text: string | null },
): Decision | null {
  const closed = ledger.answerDecision(d.id, answer);
  if (!closed) return null;
  const replied = answer.action === "replied";
  settleTask(
    ledger,
    d.taskId,
    replied
      ? repliedSummary(closed)
      : `被同一会话里更新的问题取代：${d.question}`,
  );
  // 任务已经做完（不在等这张卡）时 settleTask 不动它：总结还停在「卡片里附了建议回复」，改成你已亲自回复
  // 还在跑的不改：这一轮跑完由 endTurn 按收掉的卡写总结
  if (replied && ledger.getTask(d.taskId)?.status === "done")
    ledger.updateTask(d.taskId, { summary: repliedSummary(closed) });
  return closed;
}

/**
 * 新的待决定来了，旧的作废：
 * - 同一会话一次只留一条（新任务读过会话历史，已经涵盖旧问题）；
 * - 同一任务只留一条开发提议（没有 Slack 会话的手动派活、终端任务也适用），
 *   普通提问同一轮里可以并存几条，上一轮留下的在新一轮开始时由 supersedeForNewTurn 收掉。
 */
export function supersedeOlder(ledger: Ledger, latest: Decision): Decision[] {
  const t = latest.replyTarget;
  const older = (d: Decision) =>
    d.id !== latest.id && d.createdAt <= latest.createdAt;
  const stale = new Map<string, Decision>();
  if (t)
    for (const d of ledger.pendingDecisionsIn(t.channel, t.threadTs ?? null))
      if (older(d)) stale.set(d.id, d);
  if (latest.workspace)
    for (const d of ledger.listDecisions({ status: "pending" }))
      if (d.taskId === latest.taskId && d.workspace && older(d))
        stale.set(d.id, d);
  return [...stale.values()]
    .map((d) => closeDecision(ledger, d, { action: "superseded", text: null }))
    .filter((d): d is Decision => d !== null);
}

/**
 * 你推进了这个任务的下一轮（在对话/终端里接着说了、在某张卡片上让它按指示继续）：它还挂着的待决定作废。
 * 你已经在对话里往下走了，旧卡片再点就是重复；它要是还需要你定，这一轮会重新问。
 * 只改卡片不收尾任务：任务马上要接着跑，由调用方定状态。恢复 / 重试不是你推进的，不走这里。
 */
export function supersedeForNewTurn(
  ledger: Ledger,
  taskId: string,
  note = "你在对话里接着推进了，这条作废",
): void {
  for (const d of ledger.listDecisions({ status: "pending" }))
    if (d.taskId === taskId)
      ledger.answerDecision(d.id, { action: "superseded", text: note });
}

/** 你在会话里发出的消息（不含 agentd 代发的） */
export interface OwnMessage {
  channel: string;
  ts: string;
  threadTs: string | null;
  text: string;
}

/** 对方那条消息之后你亲自回了这个会话，就把待决定收掉。返回收掉的条目 */
export function resolveByOwnReplies(
  ledger: Ledger,
  mine: OwnMessage[],
): Decision[] {
  const closed: Decision[] = [];
  for (const d of ledger.listDecisions({ status: "pending" })) {
    const t = d.replyTarget;
    // 开发确认不因为你在 Slack 回了一句就收掉（回对方「我看下」不等于定了在哪开发）
    if (!t || d.workspace) continue;
    // 你刚点了「发送」、还没拿到结果登记成代发：会话里那条就是它，不是你另外回的
    if (isAnswering(ledger, d.id)) continue;
    // 以触发它的那条消息为起点：agent 查资料期间你可能已经先回了
    // 派生任务（确认开发 / 换 worktree）也带着 trigger，但起点要从它自己提卡片时算，不然你早先回的「我看下」会把它收掉
    const task = ledger.getTask(d.taskId);
    const trigger = task?.source === "slack" ? task.trigger : null;
    const after = trigger?.ts
      ? Number(trigger.ts)
      : Date.parse(d.createdAt) / 1000;
    const hit = mine
      .filter(
        (m) =>
          m.channel === t.channel &&
          (!t.threadTs || m.threadTs === t.threadTs) &&
          Number(m.ts) > after &&
          !ledger.isOwnPost(m.channel, m.ts),
      )
      .sort((a, b) => Number(a.ts) - Number(b.ts))[0];
    if (!hit) continue;
    const c = closeDecision(ledger, d, {
      action: "replied",
      text: hit.text.slice(0, 200),
    });
    if (c) closed.push(c);
  }
  return closed;
}
