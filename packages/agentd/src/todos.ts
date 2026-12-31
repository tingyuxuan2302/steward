// 勾掉待办；可以顺手在原会话回对方一句。
import type {
  Task,
  Todo,
  Workspace,
  WorkspaceRequest,
} from "@personal-agent/protocol";
import type { DecisionDeps } from "./decisions.js";
import type { Ledger } from "./ledger/ledger.js";
import { claimWorkspace } from "./worktrees.js";

/** 正在发回复的待办：经插件发要好几秒，期间再点不能重复发 */
const completing = new WeakMap<Ledger, Set<string>>();

export async function completeTodo(
  ...args: Parameters<typeof processComplete>
): Promise<Todo> {
  const [id, , { ledger }] = args;
  const ids = completing.get(ledger) ?? new Set<string>();
  completing.set(ledger, ids);
  if (ids.has(id)) throw new Error("这条正在处理，等它完成");
  ids.add(id);
  try {
    return await processComplete(...args);
  } finally {
    ids.delete(id);
  }
}

async function processComplete(
  id: string,
  reply: string | null,
  deps: Pick<DecisionDeps, "ledger" | "slack">,
): Promise<Todo> {
  const { ledger } = deps;
  const todo = ledger.getTodo(id);
  if (!todo || todo.status !== "open") throw new Error("这条待办已经勾掉了");
  const text = reply?.trim();
  if (text) {
    if (!todo.replyTarget) throw new Error("这条待办没有可回复的会话");
    if (!deps.slack) throw new Error("Slack 未配置");
    const r = await deps.slack.postMessage({
      channel: todo.replyTarget.channel,
      text,
      threadTs: todo.replyTarget.threadTs,
    });
    ledger.markOwnPost(r.channel, r.ts);
    if (todo.taskId)
      ledger.recordAction({
        taskId: todo.taskId,
        kind: "mcp",
        tool: "slack.reply（完成待办）",
        inputSummary: text.replace(/\s+/g, " ").slice(0, 120),
        input: JSON.stringify({ ...todo.replyTarget, text }),
        output: JSON.stringify(r),
        blocked: false,
        blockReason: null,
      });
  }
  const done = ledger.completeTodo(id);
  if (!done) throw new Error("这条待办已经勾掉了");
  return done;
}

/**
 * 把待办交给 agent 去做，做完后结果挂回待办上，由用户确认后再勾掉。
 * 同一件事只在一个会话里做：做过的接着上次干活的会话；没做过的接着留下这条待办的那个对话（它看过来龙去脉）；
 * 都没有 claude 会话才新建任务。选了别的 worktree 就把会话搬过去接着做（relocate），不另起。
 * workspace 是你在待办旁边选的 worktree：选了就在那里改代码，不选就在原来的目录（新建时是家目录）里跑。
 */
export async function runTodo(
  id: string,
  instruction: string | null,
  deps: {
    ledger: DecisionDeps["ledger"];
    queue: { enqueue(t: Task): void };
    cwd: string;
    resolveWorkspace?: (req: WorkspaceRequest) => Promise<Workspace>;
    /** 让已有任务换目录 / 放开精简环境接着它的会话做；不给（SDK 模式）就新建任务 */
    relocate?: (
      taskId: string,
      o: { workspace?: Workspace; fullEnv?: boolean; devModel?: boolean },
    ) => Promise<Task>;
  },
  wreq: WorkspaceRequest | null = null,
): Promise<Todo> {
  const { ledger } = deps;
  const busy = (t: Task | null | undefined) =>
    !!t && (t.status === "queued" || t.status === "running");
  const check = (): Task | null => {
    const todo = ledger.getTodo(id);
    if (!todo || todo.status !== "open") throw new Error("这条待办已经勾掉了");
    const prev = todo.work ? ledger.getTask(todo.work.taskId) : null;
    if (busy(prev)) throw new Error("它已经在做这件事了");
    const origin = todo.taskId ? ledger.getTask(todo.taskId) : null;
    const base = prev?.sessionId ? prev : origin?.sessionId ? origin : null;
    if (base && busy(base))
      throw new Error("原对话这一轮还没停下：等它停下再让它接着做");
    return deps.relocate ? base : null;
  };
  let base = check();
  let workspace: Workspace | null = null;
  // 选的就是它现在所在的 worktree：不用再认领
  const same = !!wreq && "path" in wreq && !!base && wreq.path === base.cwd;
  if (wreq && !same) {
    if (!deps.resolveWorkspace) throw new Error("没有接入 worktree");
    workspace = await claimWorkspace(wreq, { resolve: deps.resolveWorkspace });
    // 建 worktree 要时间：这期间待办可能被勾掉或被另一次点击派出去了
    base = check();
  }
  const todo = ledger.getTodo(id)!;
  const continuing = !!base && base.id === todo.work?.taskId;
  const where = workspace ?? base?.workspace ?? null;

  const lines: string[] = [];
  if (continuing) {
    // 接着上次干活的会话：它记得这件事和规则，只给补充
    lines.push(
      instruction?.trim()
        ? `接着做待办「${todo.title}」，我的补充：${instruction.trim()}`
        : `接着把待办「${todo.title}」做完。`,
    );
    if (workspace)
      lines.push(
        "",
        `换到 ${workspace.path}（${workspace.repo} · ${workspace.branch ?? "detached"}）接着做：只在这里改代码；不要切换分支、不要新开 worktree、不要动别的 worktree 和主仓。`,
      );
    lines.push("", "做完照上次的格式给最终回复。");
  } else {
    lines.push(
      base
        ? `接着这个对话，把你刚才留给我的待办做了：${todo.title}`
        : `我的待办：${todo.title}`,
    );
    if (todo.detail) lines.push("", `说明：\n${todo.detail}`);
    if (todo.link) lines.push("", `来源消息：${todo.link}`);
    if (todo.work?.result)
      lines.push("", `上一次你做到这里：\n${todo.work.result}`);
    if (instruction?.trim()) lines.push("", `我的补充：${instruction.trim()}`);
    lines.push(
      "",
      "请直接去做这件事里能在本机完成的部分（拉代码、跑命令、写脚本、录屏、生成文件等）。规则：",
      where
        ? `- 只在 ${where.path}（${where.repo} · ${where.branch ?? "detached"}）里改代码；不要切换分支、不要新开 worktree、不要动别的 worktree 和主仓。`
        : "- 这次没有指定 worktree：不要改任何代码仓库（不新开 worktree、不切分支、不在主仓里改）；需要改代码就在总结里说明，我会指定 worktree 再派给你。",
      "- 不要推送受保护分支，不要合并 MR。",
      todo.replyTarget || base?.trigger || base?.replyTarget
        ? "- 不要主动替我在 Slack 等地方对外发消息，要发给别人的东西写在总结里；我明确让你回复时，用 reply_slack 回到来源消息（只能回那里）。"
        : "- 不要替我在 Slack 等地方对外发消息；要发给别人的东西写在总结里，我确认后自己发。",
      "- 遇到要我本人判断的，用 request_decision 问我。",
      "- 最终回复：第一行一句话概括结果；然后「做了什么」逐条列出（关键命令、改动的文件、产物的绝对路径、分支/MR 链接）；",
      "  最后「还需要你做」列出剩下要我本人完成或确认的事，没有就写「无」。",
    );
  }

  if (base && deps.relocate) {
    // 原对话是 Slack 分诊的精简环境：要真动手干活，放开完整工具
    const fullEnv = base.source === "slack" && !where && !base.fullEnv;
    if (workspace || fullEnv || base.trigger?.model)
      await deps.relocate(base.id, {
        ...(workspace ? { workspace } : {}),
        ...(fullEnv ? { fullEnv } : {}),
        devModel: true,
      });
    if (workspace && base.objectKey)
      ledger.bindWorktree(base.objectKey, workspace.path);
    const task = ledger.requeueWithPrompt(
      base.id,
      lines.join("\n"),
      `做待办：${todo.title}`,
    );
    const updated = ledger.setTodoWork(id, task.id)!;
    deps.queue.enqueue(task);
    return updated;
  }

  // 挂在留下这条待办的那件事上（Slack 会话 / Meegle 需求）：同一件事不并发跑，那边再来消息也认得出它
  const objectKey =
    (todo.taskId && ledger.getTask(todo.taskId)?.objectKey) || undefined;
  const task = ledger.createTask({
    source: "adhoc",
    prompt: lines.join("\n"),
    cwd: workspace?.path ?? deps.cwd,
    workspace,
    replyTarget: todo.replyTarget,
    objectKey,
  });
  const updated = ledger.setTodoWork(id, task.id)!;
  deps.queue.enqueue(task);
  return updated;
}
