import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import type {
  Task,
  Workspace,
  WorkspaceRequest,
} from "@personal-agent/protocol";
import { answerDecision, closeDecision } from "../src/decisions.js";
import { handoffTask } from "../src/handoff.js";
import { objectKeyFor, takeOver } from "../src/handover.js";
import { Ledger } from "../src/ledger/ledger.js";
import { withWork } from "../src/meegle/develop.js";
import { ensureDataDir, resolvePaths } from "../src/paths.js";
import { runTodo } from "../src/todos.js";

let ledger: Ledger;
let enqueued: Task[];
const WT = {
  path: "/code/wt/fix-chat",
  repo: "shop-admin",
  repoPath: "/code/shop-admin",
  branch: "fix/chat",
} as Workspace;
const resolveWorkspace = async (req: WorkspaceRequest): Promise<Workspace> =>
  "path" in req
    ? { ...WT, path: req.path }
    : { ...WT, path: `/code/wt/${req.branch}`, branch: req.branch };
const queue = { enqueue: (t: Task) => void enqueued.push(t) };

beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), "pa-handover-")));
  await ensureDataDir(p);
  ledger = Ledger.open(p);
  enqueued = [];
});

const todoFor = (taskId: string, title = "回复小黄") =>
  ledger.createTodo({
    taskId,
    title,
    detail: null,
    link: null,
    due: null,
    replyTarget: null,
  });

test("objectKeyFor: Slack 链接按会话认，原话里只有一条 Meegle 链接时按工作项认", () => {
  const slack = (link: string, threadTs: string) => ({
    channel: link.split("/")[4]!,
    threadTs,
    permalink: link,
  });
  expect(
    objectKeyFor({
      prompt: "x",
      replyTarget: slack(
        "https://a.slack.com/archives/C1/p1700000000000100?thread_ts=1699999999.000100",
        "1699999999.000100",
      ),
    }),
  ).toBe("slack:C1:1699999999.000100");
  expect(
    objectKeyFor({
      prompt: "x",
      replyTarget: slack(
        "https://a.slack.com/archives/C1/p1700000000000100",
        "1700000000.000100",
      ),
    }),
  ).toBe("slack:C1:1700000000.000100");
  expect(
    objectKeyFor({
      prompt: "x",
      replyTarget: slack(
        "https://a.slack.com/archives/D9/p1700000000000100",
        "1700000000.000100",
      ),
    }),
  ).toBe("slack:D9");
  expect(
    objectKeyFor({
      prompt: "修 https://project.larksuite.com/p/issue/detail/123 这个",
      replyTarget: null,
    }),
  ).toBe("meegle:123");
  expect(
    objectKeyFor({
      prompt: "https://h/p/issue/detail/123\nhttps://h/p/issue/detail/1234",
      replyTarget: null,
    }),
  ).toBeNull();
  expect(objectKeyFor({ prompt: "随便干点啥", replyTarget: null })).toBeNull();
});

test("改 1：待决定被收尾（确认、亲自回了、被取代）时原任务算你看过，不进「待你过目」", () => {
  const t = ledger.createTask({
    source: "adhoc",
    prompt: "出方案",
    cwd: "/home",
  });
  ledger.updateTask(t.id, { status: "waiting_decision" });
  const d = ledger.createDecision({
    taskId: t.id,
    question: "这么做？",
    context: "",
    suggestion: null,
    replyTarget: null,
  });
  closeDecision(ledger, d, { action: "superseded", text: null });
  const after = ledger.getTask(t.id)!;
  expect(after.status).toBe("done");
  expect(after.reviewedAt).not.toBeNull();
  expect(ledger.unreviewedTasks()).toEqual([]);
});

test("改 2：换 worktree 时原任务算看过，留给你的待办转给新任务做", async () => {
  const origin = ledger.createTask({
    source: "adhoc",
    prompt: "修聊天",
    cwd: "/home",
  });
  ledger.updateTask(origin.id, { status: "waiting_you", result: "还差一步" });
  const todo = todoFor(origin.id);
  const task = await handoffTask(origin.id, { path: WT.path }, null, {
    ledger,
    queue,
    resolveWorkspace,
  });
  expect(ledger.getTodo(todo.id)!.work?.taskId).toBe(task.id);
  // 新任务做完：结果挂在待办上，不进「待你过目」
  ledger.updateTask(task.id, { status: "done" });
  expect(ledger.unreviewedTasks()).toEqual([]);
  expect(ledger.getTodo(todo.id)!.status).toBe("open");
});

test("改 2：做完没过目的原任务换地方接着做，原任务算看过；等决定的收尾也算看过", async () => {
  const done = ledger.createTask({
    source: "adhoc",
    prompt: "a",
    cwd: "/home",
  });
  ledger.updateTask(done.id, { status: "done" });
  await handoffTask(done.id, { path: WT.path }, null, {
    ledger,
    queue,
    resolveWorkspace,
  });
  expect(ledger.getTask(done.id)!.reviewedAt).not.toBeNull();

  const waiting = ledger.createTask({
    source: "adhoc",
    prompt: "b",
    cwd: "/home",
  });
  ledger.updateTask(waiting.id, { status: "waiting_decision" });
  await handoffTask(waiting.id, { path: WT.path }, null, {
    ledger,
    queue,
    resolveWorkspace,
  });
  expect(ledger.getTask(waiting.id)!.reviewedAt).not.toBeNull();
  // 两个新任务还在排队，没有做完的
  expect(ledger.unreviewedTasks()).toEqual([]);
});

test("改 3：待办派出的任务做完不进「待你过目」，你在待办上勾掉就都了结", async () => {
  const origin = ledger.createTask({
    source: "slack",
    prompt: "小黄问",
    cwd: "/home",
    objectKey: "slack:C1:1.1",
  });
  ledger.updateTask(origin.id, { status: "waiting_you" });
  const todo = todoFor(origin.id);
  const updated = await runTodo(todo.id, null, { ledger, queue, cwd: "/home" });
  const work = ledger.getTask(updated.work!.taskId)!;
  // 改 5：继承原会话的 objectKey
  expect(work.objectKey).toBe("slack:C1:1.1");
  ledger.updateTask(work.id, { status: "running" });
  ledger.updateTask(work.id, { status: "done", result: "做完了" });
  expect(ledger.getTask(work.id)!.reviewedAt).not.toBeNull();
  expect(ledger.unreviewedTasks()).toEqual([]);
  ledger.completeTodo(todo.id);
  expect(ledger.getTask(origin.id)!.status).toBe("done");
});

test("改 3：没有待办挂着的任务做完照常进「待你过目」", () => {
  const t = ledger.createTask({ source: "adhoc", prompt: "x", cwd: "/home" });
  ledger.updateTask(t.id, { status: "done" });
  expect(ledger.unreviewedTasks().map((x) => x.id)).toEqual([t.id]);
});

test("改 4：同一件事另派新任务，旧任务的待决定作废、待办转过去、等回话的和没过目的都了结", () => {
  const key = "slack:C1:1.1";
  const deciding = ledger.createTask({
    source: "slack",
    prompt: "a",
    cwd: "/home",
    objectKey: key,
  });
  ledger.updateTask(deciding.id, { status: "waiting_decision" });
  const d = ledger.createDecision({
    taskId: deciding.id,
    question: "回什么？",
    context: "",
    suggestion: "好的",
    replyTarget: null,
  });
  const following = ledger.createTask({
    source: "slack",
    prompt: "b",
    cwd: "/home",
    objectKey: key,
  });
  ledger.updateTask(following.id, { status: "waiting_you" });
  const todo = todoFor(following.id);
  const replying = ledger.createTask({
    source: "slack",
    prompt: "c",
    cwd: "/home",
    objectKey: key,
  });
  ledger.updateTask(replying.id, { status: "waiting_reply" });
  const finished = ledger.createTask({
    source: "slack",
    prompt: "d",
    cwd: "/home",
    objectKey: key,
  });
  ledger.updateTask(finished.id, { status: "done" });
  const other = ledger.createTask({
    source: "slack",
    prompt: "e",
    cwd: "/home",
    objectKey: "slack:C2:2.2",
  });
  ledger.updateTask(other.id, { status: "done" });

  const fresh = ledger.createTask({
    source: "adhoc",
    prompt: "f",
    cwd: "/home",
    objectKey: key,
  });
  takeOver(ledger, key, fresh.id, "另派了");

  expect(ledger.getDecision(d.id)!.status).not.toBe("pending");
  expect(ledger.getTask(deciding.id)!.status).toBe("done");
  expect(ledger.getTodo(todo.id)!.work?.taskId).toBe(fresh.id);
  expect(ledger.getTask(replying.id)!.status).toBe("done");
  expect(ledger.unreviewedTasks().map((t) => t.id)).toEqual([other.id]);
  expect(ledger.getTask(fresh.id)!.status).toBe("queued");
});

test("改 6：缺陷挂在 meegle:<id> 上的任务也算它的修复任务", () => {
  const url = "https://h/p/issue/detail/77";
  const t = ledger.createTask({
    source: "adhoc",
    prompt: "修一下",
    cwd: "/home",
    objectKey: "meegle:77",
  });
  const [item] = withWork(
    [{ id: "77", kind: "bug", url, title: "x" } as never],
    ledger,
  );
  expect(item!.work?.taskId).toBe(t.id);
});

test("同一件事另派新任务：旧任务在等的 Slack 回复转给新任务，别的任务的不动", () => {
  const mk = (objectKey: string) =>
    ledger.createTask({ source: "adhoc", prompt: "x", cwd: "/home", objectKey });
  const old = mk("meegle:1");
  const other = mk("meegle:2");
  ledger.updateTask(old.id, { status: "done", sessionId: "s-old" });
  ledger.updateTask(other.id, { status: "done", sessionId: "s-other" });
  ledger.addReplyWait("slack:D1:1.1", old.id, "2.1");
  ledger.addReplyWait("slack:D2:1.1", other.id, "2.1");
  const fresh = mk("meegle:1");
  takeOver(ledger, "meegle:1", fresh.id, "另派了");
  // 新任务还在排队、没开会话也认得出，回复会先攒着等它
  expect(ledger.replyWaitFor("slack:D1:1.1")).toMatchObject({
    task: { id: fresh.id },
    sentTs: "2.1",
  });
  expect(ledger.replyWaitFor("slack:D2:1.1")?.task.id).toBe(other.id);
});

test("确认开发时另起了开发任务：沟通任务在等的 Slack 回复转给开发任务", async () => {
  const talk = ledger.createTask({
    source: "adhoc",
    prompt: "对接口",
    cwd: "/home",
    objectKey: "meegle:1",
  });
  ledger.updateTask(talk.id, { status: "waiting_decision", sessionId: "s-1" });
  ledger.addReplyWait("slack:D1:1.1", talk.id, "2.1");
  const d = ledger.createDecision({
    taskId: talk.id,
    question: "开发？",
    context: "",
    suggestion: "照方案做",
    replyTarget: null,
    workspace: {
      ...WT,
      path: await mkdtemp(join(tmpdir(), "pa-wt-")),
      exists: true,
    } as never,
  });
  await answerDecision(
    d.id,
    { action: "develop", text: "照方案做" },
    { ledger, queue, slack: null },
  );
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]!.id).not.toBe(talk.id);
  expect(ledger.replyWaitFor("slack:D1:1.1")?.task.id).toBe(enqueued[0]!.id);
});
