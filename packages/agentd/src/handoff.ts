// 任务换个 worktree 接着干：同一件事留在同一个会话里，把会话搬到你选的 worktree 接着做（relocate）；
// 原任务没开过 claude 会话、或没接终端模式时，才在那里另起一个任务，带上原任务的来龙去脉，原任务收尾。
import type {
  Task,
  Workspace,
  WorkspaceRequest,
} from "@personal-agent/protocol";
import type { Ledger } from "./ledger/ledger.js";
import { claimWorkspace } from "./worktrees.js";
import { handOverTask, takeOver } from "./handover.js";

export interface HandoffDeps {
  ledger: Ledger;
  queue: { enqueue(t: Task): void };
  resolveWorkspace?: (req: WorkspaceRequest) => Promise<Workspace>;
  /** 让任务换目录接着它的会话做（TerminalRunner.relocate）；不给就另起任务 */
  relocate?: (
    taskId: string,
    o: { workspace?: Workspace; devModel?: boolean },
  ) => Promise<Task>;
}

const now = () => new Date().toISOString();
/** 原任务的说明可能很长（带着 Slack 原文、上一轮结果），带过去时截一下 */
const clip = (s: string, n: number) =>
  s.length > n ? `${s.slice(0, n)}…（后面省略，需要可在原任务里看）` : s;

export async function handoffTask(
  id: string,
  req: WorkspaceRequest,
  note: string | null,
  deps: HandoffDeps,
): Promise<Task> {
  const { ledger } = deps;
  const origin = ledger.getTask(id);
  if (!origin) throw new Error("任务不存在");
  if (origin.status === "running" || origin.status === "queued")
    throw new Error("它还在跑：等这一轮停下或先取消，再换地方");
  if (!deps.resolveWorkspace) throw new Error("没有接入 worktree");
  if ("path" in req && req.path === origin.workspace?.path)
    throw new Error("已经在这个 worktree 里了");
  const workspace = await claimWorkspace(req, {
    resolve: deps.resolveWorkspace,
  });
  // 建 worktree 要时间：这期间原任务可能又跑起来了
  const again = ledger.getTask(id)!;
  if (again.status === "running" || again.status === "queued")
    throw new Error("它又跑起来了：等这一轮停下或先取消，再换地方");

  const pending = ledger
    .listDecisions({ status: "pending" })
    .filter((d) => d.taskId === id);
  const link =
    origin.trigger?.permalink ?? origin.replyTarget?.permalink ?? null;
  const fresh = !("path" in req);
  if (deps.relocate && again.sessionId)
    return moveInPlace(again, workspace, fresh, pending, note, deps);
  const lines = [
    `你在 ${workspace.path} 接着做一件事（${fresh ? "刚为你新开的 worktree" : "已有 worktree"}，${workspace.repo} · 分支 ${workspace.branch ?? "detached"}）。`,
    `这件事之前在 ${origin.cwd} 做过一轮（任务 ${origin.id}），我把它换到这里继续。`,
    "",
    `原来交代的事：\n${clip(origin.prompt, 3000)}`,
  ];
  if (link) lines.push("", `来源消息：${link}`);
  const done = origin.result ?? origin.summary;
  if (done) lines.push("", `上一轮做到这里：\n${clip(done, 3000)}`);
  for (const d of pending) {
    lines.push("", `上一轮留给我决定的：${d.question}`);
    if (d.context.trim()) lines.push(clip(d.context, 1500));
    if (d.suggestion?.trim())
      lines.push(`它的建议：${clip(d.suggestion, 1500)}`);
  }
  if (note?.trim())
    lines.push("", `我的决定 / 补充（以此为准）：\n${note.trim()}`);
  lines.push(
    "",
    "规则：",
    `- 只在 ${workspace.path} 里改文件；不要切换分支、不要新开 worktree、不要动别的 worktree 和主仓。`,
    "- 这个目录可能有我没提交的改动：开工前先 git status 看一眼，不要覆盖、不要 stash、不要 reset 它们。",
    "- 改完跑这个仓库的类型检查 / 相关测试，能跑就跑。",
    "- 不要 commit、不要 push、不要发 canary；改动留在工作区给我看。",
    origin.trigger || origin.replyTarget
      ? "- 不要主动在 Slack 等地方对外发消息，要回对方的话写在总结里；我明确让你回复时，用 reply_slack 回到来源消息。"
      : "- 不要主动在 Slack 等地方对外发消息，要发给别人的东西写在总结里。",
    "- 遇到要我本人判断的，用 request_decision 问我。",
    "- 最终回复：第一行一句话概括结果；然后「改了什么」逐个文件列出；「怎么验证的」；「还需要你做」（review、提交、回复对方等）。",
  );

  // Slack 触发的任务：回复目标跟着带过去，新任务也能 reply_slack 回原消息
  const replyTarget =
    origin.replyTarget ??
    (origin.trigger
      ? {
          channel: origin.trigger.channel,
          threadTs: origin.trigger.replyThreadTs,
          permalink: origin.trigger.permalink,
        }
      : null);
  const task = ledger.createTask({
    source: "adhoc",
    prompt: lines.join("\n"),
    cwd: workspace.path,
    workspace,
    replyTarget,
    // 来源也带过去：待办 / 历史里照样显示是谁找的你，不会落成「手动派活」
    ...(origin.trigger ? { trigger: origin.trigger } : {}),
    ...(origin.objectKey ? { objectKey: origin.objectKey } : {}),
  });
  if (origin.objectKey) ledger.bindWorktree(origin.objectKey, workspace.path);
  const text = note?.trim() || `换到 ${workspace.path} 接着做`;
  for (const d of pending)
    ledger.answerDecision(d.id, { action: "instruct", text });
  if (again.status === "waiting_decision" || again.status === "waiting_reply") {
    ledger.updateTask(id, {
      status: "done",
      waitingFor: null,
      summary: `已换到 ${workspace.path} 接着做，任务 ${task.id}`,
      finishedAt: now(),
      // 是你亲手换的地方：原任务算你看过，不再进「待你处理」
      reviewedAt: now(),
    });
  }
  // 原任务留给你的待办转给新任务做、做完没过目的算看过；同一件事上别的旧任务也一起交接
  const moved = `已换到 ${workspace.path} 接着做，任务 ${task.id}`;
  handOverTask(ledger, ledger.getTask(id)!, task.id, moved);
  if (origin.objectKey) takeOver(ledger, origin.objectKey, task.id, moved);
  deps.queue.enqueue(task);
  return task;
}

/** 同一个任务、同一个会话搬到 worktree 接着做：它记得来龙去脉，只告诉它换了地方和你的决定 */
async function moveInPlace(
  origin: Task,
  workspace: Workspace,
  fresh: boolean,
  pending: { id: string; question: string }[],
  note: string | null,
  deps: HandoffDeps,
): Promise<Task> {
  const { ledger } = deps;
  await deps.relocate!(origin.id, { workspace, devModel: true });
  const lines = [
    `换到 ${workspace.path} 接着做这件事（${fresh ? "刚为你新开的 worktree" : "已有 worktree"}，${workspace.repo} · 分支 ${workspace.branch ?? "detached"}），之前的对话照旧算数。`,
  ];
  if (pending.length)
    lines.push(
      "",
      `你上一轮留给我决定的（${pending.map((d) => d.question).join("；")}）不用再等，按下面的来。`,
    );
  if (note?.trim())
    lines.push("", `我的决定 / 补充（以此为准）：\n${note.trim()}`);
  lines.push(
    "",
    "规则：",
    `- 只在 ${workspace.path} 里改文件；不要切换分支、不要新开 worktree、不要动别的 worktree 和主仓。`,
    "- 这个目录可能有我没提交的改动：开工前先 git status 看一眼，不要覆盖、不要 stash、不要 reset 它们。",
    "- 改完跑这个仓库的类型检查 / 相关测试，能跑就跑。",
    "- 不要 commit、不要 push、不要发 canary；改动留在工作区给我看。",
    "- 遇到要我本人判断的，用 request_decision 问我。",
    "- 最终回复：第一行一句话概括结果；然后「改了什么」逐个文件列出；「怎么验证的」；「还需要你做」（review、提交、回复对方等）。",
  );
  if (origin.objectKey) ledger.bindWorktree(origin.objectKey, workspace.path);
  const text = note?.trim() || `换到 ${workspace.path} 接着做`;
  for (const d of pending)
    ledger.answerDecision(d.id, { action: "instruct", text });
  // 同一件事上别的旧任务交给它（它自己不动）
  if (origin.objectKey)
    takeOver(
      ledger,
      origin.objectKey,
      origin.id,
      `已换到 ${workspace.path} 接着做，任务 ${origin.id}`,
    );
  const task = ledger.requeueWithPrompt(
    origin.id,
    lines.join("\n"),
    `换到 ${workspace.path} 接着做`,
  );
  deps.queue.enqueue(task);
  return task;
}
