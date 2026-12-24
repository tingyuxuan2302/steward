import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import type {
  Task,
  Workspace,
  WorkspaceRequest,
} from "@personal-agent/protocol";
import { answerDecision, resolveByOwnReplies } from "../src/decisions.js";
import { handoffTask } from "../src/handoff.js";
import { Ledger } from "../src/ledger/ledger.js";
import { ensureDataDir, resolvePaths } from "../src/paths.js";

let ledger: Ledger;
let enqueued: Task[];
let resolved: WorkspaceRequest[];
const WT: Workspace = {
  path: "/code/wt/fix-chat",
  repo: "shop-admin",
  repoPath: "/code/shop-admin",
  branch: "fix/chat",
} as Workspace;
const resolveWorkspace = async (req: WorkspaceRequest): Promise<Workspace> => {
  resolved.push(req);
  return "path" in req
    ? { ...WT, path: req.path }
    : { ...WT, path: `/code/wt/${req.branch}`, branch: req.branch };
};
const deps = () => ({
  ledger,
  queue: { enqueue: (t: Task) => void enqueued.push(t) },
  resolveWorkspace,
});

beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), "pa-handoff-")));
  await ensureDataDir(p);
  ledger = Ledger.open(p);
  enqueued = [];
  resolved = [];
});

test("a task waiting on a decision moves to the chosen worktree with its context, and the origin settles", async () => {
  const origin = ledger.createTask({
    source: "adhoc",
    prompt: "小黄转来两条 客服台缺陷",
    cwd: "/code/shop-admin",
    replyTarget: {
      channel: "D1",
      threadTs: null,
      permalink: "https://x.slack.com/archives/D1/p1",
    },
  });
  ledger.updateTask(origin.id, {
    status: "waiting_decision",
    result: "两条都在 CSP 侧",
  });
  const d = ledger.createDecision({
    taskId: origin.id,
    question: "要不要接？",
    context: "注销用户没提示",
    suggestion: "回复小黄",
    replyTarget: null,
  });

  const task = await handoffTask(
    origin.id,
    { path: WT.path },
    "接手，两条都在这里修",
    deps(),
  );

  expect(task.cwd).toBe(WT.path);
  expect(task.workspace?.path).toBe(WT.path);
  expect(task.replyTarget?.channel).toBe("D1");
  expect(task.prompt).toContain("小黄转来两条 客服台缺陷");
  expect(task.prompt).toContain("两条都在 CSP 侧");
  expect(task.prompt).toContain("要不要接？");
  expect(task.prompt).toContain("接手，两条都在这里修");
  expect(enqueued.map((t) => t.id)).toEqual([task.id]);
  expect(ledger.getDecision(d.id)?.status).not.toBe("pending");
  const after = ledger.getTask(origin.id)!;
  expect(after.status).toBe("done");
  expect(after.summary).toContain(task.id);
});

test("a new branch is created through resolveWorkspace; a finished origin keeps its status", async () => {
  const origin = ledger.createTask({
    source: "adhoc",
    prompt: "查个问题",
    cwd: "/home",
  });
  ledger.updateTask(origin.id, { status: "failed" });
  const task = await handoffTask(
    origin.id,
    { repo: "/code/shop-admin", branch: "fix/new" },
    null,
    deps(),
  );
  expect(resolved).toEqual([
    { repo: "/code/shop-admin", branch: "fix/new" },
  ]);
  expect(task.cwd).toBe("/code/wt/fix/new");
  expect(ledger.getTask(origin.id)!.status).toBe("failed");
});

test("a running task, or moving to where it already is, is refused", async () => {
  const running = ledger.createTask({
    source: "adhoc",
    prompt: "x",
    cwd: WT.path,
    workspace: WT,
  });
  ledger.updateTask(running.id, { status: "running" });
  await expect(
    handoffTask(running.id, { path: "/elsewhere" }, null, deps()),
  ).rejects.toThrow("还在跑");
  ledger.updateTask(running.id, { status: "done" });
  await expect(
    handoffTask(running.id, { path: WT.path }, null, deps()),
  ).rejects.toThrow("已经在这个 worktree");
  expect(enqueued).toEqual([]);
});

const TRIGGER = {
  kind: "slack",
  channel: "D9",
  channelName: "Dana",
  isDm: true,
  ts: "1.000001",
  replyThreadTs: null,
  permalink: "https://x.slack.com/archives/D9/p1000000000000001",
  userId: "U9",
  userName: "Dana",
  playbookId: "slack-code-qa",
  model: null,
} as const;

test("tasks spun off a Slack task keep its trigger, so they still show who asked", async () => {
  const origin = ledger.createTask({
    source: "slack",
    prompt: "Dana 说按钮一直转圈",
    cwd: "/home",
    trigger: TRIGGER,
  });
  ledger.updateTask(origin.id, { status: "waiting_decision" });
  const d = ledger.createDecision({
    taskId: origin.id,
    question: "在 fix-chat 里修？",
    context: "",
    suggestion: null,
    replyTarget: { channel: "D9", threadTs: null, permalink: TRIGGER.permalink },
    workspace: { ...WT, exists: true },
  });
  await answerDecision(
    d.id,
    { action: "develop", text: "改 onClick" },
    { ...deps(), slack: null },
    { path: WT.path },
  );
  const dev = enqueued.at(-1)!;
  expect(dev.source).toBe("adhoc");
  expect(dev.trigger?.userName).toBe("Dana");

  const moved = await handoffTask(origin.id, { path: "/code/wt/other" }, null, deps());
  expect(moved.trigger?.userName).toBe("Dana");

  // 开发任务后来提的卡片，不会被你早先回对方的「我看下」收掉
  const later = ledger.createDecision({
    taskId: dev.id,
    question: "要不要顺手改共享 Button？",
    context: "",
    suggestion: null,
    replyTarget: { channel: "D9", threadTs: null, permalink: TRIGGER.permalink },
  });
  expect(
    resolveByOwnReplies(ledger, [
      { channel: "D9", ts: "2.000000", threadTs: null, text: "我看下" },
    ]),
  ).toEqual([]);
  expect(ledger.getDecision(later.id)?.status).toBe("pending");
});

const relocDeps = (moves: { id: string; o: unknown }[]) => ({
  ...deps(),
  relocate: async (id: string, o: { workspace?: Workspace; devModel?: boolean }) => (
    moves.push({ id, o }), ledger.moveTask(id, o)
  ),
});

test("开过会话的任务换 worktree：同一个任务、同一个会话搬过去接着做，不另起", async () => {
  const origin = ledger.createTask({
    source: "slack",
    prompt: "Dana 说按钮一直转圈",
    cwd: "/home",
    trigger: TRIGGER,
    objectKey: "slack:D9",
  });
  ledger.updateTask(origin.id, { status: "waiting_decision", sessionId: "s-1" });
  const d = ledger.createDecision({
    taskId: origin.id,
    question: "要不要接？",
    context: "",
    suggestion: null,
    replyTarget: null,
  });
  const moves: { id: string; o: unknown }[] = [];
  const task = await handoffTask(origin.id, { path: WT.path }, "接手", relocDeps(moves));
  expect(task.id).toBe(origin.id);
  expect(ledger.listTasks({}).length).toBe(1);
  expect(moves).toEqual([{ id: origin.id, o: { workspace: { ...WT }, devModel: true } }]);
  expect(task).toMatchObject({ status: "queued", cwd: WT.path, sessionId: "s-1" });
  expect(task.resumePrompt).toContain(`换到 ${WT.path} 接着做这件事`);
  expect(task.resumePrompt).toContain("我的决定 / 补充（以此为准）：\n接手");
  expect(enqueued.map((t) => t.id)).toEqual([origin.id]);
  expect(ledger.getDecision(d.id)?.status).toBe("answered");
});

test("开过会话的任务确认开发：原任务搬到 worktree 接着开发，卡片收掉，不另起开发任务", async () => {
  const origin = ledger.createTask({
    source: "slack",
    prompt: "Dana 说按钮一直转圈",
    cwd: "/home",
    trigger: TRIGGER,
  });
  ledger.updateTask(origin.id, { status: "waiting_decision", sessionId: "s-1" });
  const d = ledger.createDecision({
    taskId: origin.id,
    question: "在 fix-chat 里修？",
    context: "",
    suggestion: null,
    replyTarget: { channel: "D9", threadTs: null, permalink: TRIGGER.permalink },
    workspace: { ...WT, exists: true },
  });
  const moves: { id: string; o: unknown }[] = [];
  await answerDecision(
    d.id,
    { action: "develop", text: "改 onClick" },
    { ...relocDeps(moves), slack: null },
    { path: WT.path },
  );
  expect(ledger.listTasks({}).length).toBe(1);
  expect(moves).toEqual([{ id: origin.id, o: { workspace: { ...WT }, devModel: true } }]);
  const t = ledger.getTask(origin.id)!;
  expect(t).toMatchObject({ status: "queued", cwd: WT.path });
  expect(t.resumePrompt).toContain("确认过的方案（以此为准）：\n改 onClick");
  expect(ledger.getDecision(d.id)?.status).toBe("answered");
  expect(enqueued.map((x) => x.id)).toEqual([origin.id]);
});
