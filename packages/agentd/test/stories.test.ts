import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import type { MeegleItem, StreamMessage, Task, Workspace } from "@personal-agent/protocol";
import { answerDecision } from "../src/decisions.js";
import { Ledger } from "../src/ledger/ledger.js";
import { startMeegleDev } from "../src/meegle/develop.js";
import { ensureDataDir, resolvePaths } from "../src/paths.js";
import { continueMain, finishStory, finishThing, reopenStory } from "../src/stories.js";
import { storyIdOf } from "../src/todo-thread.js";

const ID = "24100011";
const KEY = `meegle:${ID}`;
let ledger: Ledger;
let enqueued: Task[];
let WT: Workspace;
const queue = { enqueue: (t: Task) => void enqueued.push(t) };

beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), "pa-stories-")));
  await ensureDataDir(p);
  ledger = Ledger.open(p);
  enqueued = [];
  const path = await mkdtemp(join(tmpdir(), "pa-wt-"));
  WT = { path, repo: "fe", repoPath: "/code/fe", branch: `feat/m-${ID}-sso-login`, exists: true };
});

const pause = () => new Promise((r) => setTimeout(r, 3));
const plan = (sessionId: string | null = "s-plan") => {
  const t = ledger.createTask({ source: "adhoc", prompt: "出计划", cwd: "/code/fe", objectKey: KEY });
  return sessionId ? ledger.updateTask(t.id, { sessionId }) : t;
};
const todo = (taskId: string | null, title: string, remindAt: string | null = null) =>
  ledger.createTodo({ taskId, title, detail: null, link: null, due: null, replyTarget: null, remindAt });
const item = { id: ID, kind: "untested", title: "统一登录", url: `https://x/p/story/detail/${ID}`, tag: null, due: null, detail: null } as MeegleItem;
const devDeps = (say?: (id: string, text: string) => Promise<unknown>) => ({
  ledger, queue, items: () => [item], worktrees: async () => [], ...(say ? { say } : {}),
});

test("storyIdOf：需求 worktree 里修缺陷的任务归需求，不归缺陷号", () => {
  expect(storyIdOf({ objectKey: "meegle:24100012", workspace: WT })).toBe(ID);
  expect(storyIdOf({ objectKey: KEY, workspace: null })).toBe(ID);
  expect(storyIdOf({ objectKey: "slack:D1", workspace: null })).toBeNull();
});

test("已有主对话的需求再点「开始开发」：接着它做，不另起会话", async () => {
  const t = plan();
  for (const status of ["waiting_you", "waiting_reply", "done", "failed"] as const) {
    ledger.updateTask(t.id, { status });
    const r = await startMeegleDev(ID, "先做列表页", devDeps());
    expect(r.id).toBe(t.id);
    expect(r.status).toBe("queued");
    expect(r.resumePrompt).toContain("先做列表页");
  }
  expect(ledger.tasksFor(KEY)).toHaveLength(1);
});

test("主对话在跑：话直接递进去；在排队就说明白，不另起", async () => {
  const t = plan();
  await expect(continueMain(t, "补一句", { ledger, queue })).rejects.toThrow("排队");
  const running = ledger.updateTask(t.id, { status: "running" });
  const said: string[] = [];
  const r = await continueMain(running, "补一句", { ledger, queue, say: async (_id, x) => said.push(x) });
  expect(r.id).toBe(t.id);
  expect(said).toEqual(["补一句"]);
  expect(enqueued).toHaveLength(0);
});

test("附属对话不当主对话", async () => {
  const t = plan();
  await pause();
  const side = ledger.createTask({ source: "adhoc", prompt: "随便问问", cwd: WT.path, workspace: WT, objectKey: KEY, side: true });
  ledger.updateTask(side.id, { sessionId: "s-side" });
  expect(ledger.getTask(side.id)!.side).toBe(true);
  expect(ledger.mainTaskFor(KEY)!.id).toBe(t.id);
});

test("点确认时它那一轮还没收尾：等它停下再搬过去，不另起；一直不停就什么都不动", async () => {
  const t = plan();
  ledger.updateTask(t.id, { status: "running" });
  const d = ledger.createDecision({ taskId: t.id, question: "开发？", context: "", suggestion: "p", replyTarget: null, workspace: WT as never });
  const deps = {
    ledger, queue, slack: null,
    relocate: async (id: string, o: { workspace?: Workspace }) => ledger.moveTask(id, o),
  };
  await expect(answerDecision(d.id, { action: "develop", text: "照做" }, { ...deps, settleMs: 0 })).rejects.toThrow("还没收尾");
  expect(ledger.getDecision(d.id)!.status).toBe("pending");
  setTimeout(() => ledger.updateTask(t.id, { status: "waiting_decision" }), 50);
  await answerDecision(d.id, { action: "develop", text: "照做" }, deps);
  expect(enqueued.map((x) => x.id)).toEqual([t.id]);
  expect(ledger.getTask(t.id)!.workspace!.path).toBe(WT.path);
  expect(ledger.tasksFor(KEY)).toHaveLength(1);
});

test("等回复登记在旧会话上：对方回了叫醒主对话", async () => {
  const old = ledger.updateTask(plan().id, { status: "done" });
  ledger.addReplyWait("slack:D1:1.1", old.id, "1.2");
  await pause();
  const dev = ledger.createTask({ source: "adhoc", prompt: "开发", cwd: WT.path, workspace: WT, objectKey: KEY });
  ledger.updateTask(dev.id, { sessionId: "s-dev" });
  expect(ledger.replyWaitFor("slack:D1:1.1")!.task.id).toBe(dev.id);
});

test("被接手的旧会话不再等你过目，主对话的照旧", async () => {
  const old = ledger.updateTask(plan().id, { status: "done" });
  await pause();
  const dev = ledger.updateTask(plan("s-dev").id, { status: "done" });
  expect(ledger.foldSupersededReviews()).toBe(1);
  expect(ledger.getTask(old.id)!.reviewedAt).toBeTruthy();
  expect(ledger.unreviewedTasks().map((t) => t.id)).toEqual([dev.id]);
});

test("需求完成：卡片、待办、在等的一起收掉；没到点的提醒留着；能撤回；又有活干就不算完成", () => {
  const t = plan();
  todo(t.id, "review 改动");
  const remind = todo(t.id, "上线", "2099-01-01T00:00:00.000Z");
  todo(null, "看 m-24100011-sso-login 和 m-24100013-store-booking");
  ledger.updateTask(t.id, { status: "running" });
  expect(() => finishStory(ledger, ID)).toThrow("在跑");
  ledger.updateTask(t.id, { status: "waiting_you" });
  const seen: StreamMessage[] = [];
  ledger.onChange((m) => void seen.push(m));

  expect(finishStory(ledger, ID)).toEqual({ kept: 1 });
  expect(ledger.stories()[ID]!.doneAt).toBeTruthy();
  expect(seen.some((m) => m.type === "stories")).toBe(true);
  expect(ledger.getTask(t.id)).toMatchObject({ status: "done" });
  expect(ledger.unreviewedTasks()).toHaveLength(0);
  expect(ledger.listTodos({ status: "open" }).map((x) => x.title).sort()).toEqual(["上线", "看 m-24100011-sso-login 和 m-24100013-store-booking"].sort());
  expect(ledger.getTodo(remind.id)!.status).toBe("open");

  reopenStory(ledger, ID);
  expect(ledger.getTask(t.id)!.status).toBe("waiting_you");
  expect(ledger.listTodos({ status: "open" })).toHaveLength(3);
  expect(ledger.stories()[ID]!.doneAt).toBeNull();

  finishStory(ledger, ID);
  ledger.requeueWithPrompt(t.id, "对方回了");
  expect(ledger.stories()[ID]!.doneAt).toBeNull();
});

test("需求名字记下来：同名不重复推", () => {
  const seen: StreamMessage[] = [];
  ledger.onChange((m) => void seen.push(m));
  ledger.rememberStories([{ id: ID, title: "统一登录" }]);
  ledger.rememberStories([{ id: ID, title: "统一登录" }]);
  expect(seen).toHaveLength(1);
  expect(ledger.stories()).toEqual({ [ID]: { title: "统一登录", doneAt: null } });
});

test("确认需求完成：对话早看过了，周报替它记的待办也一起收；又发了卡片就先不收", () => {
  const t = ledger.updateTask(plan().id, { status: "done" });
  ledger.reviewTasks([t.id]);
  const weekly = ledger.createTask({ source: "adhoc", prompt: "周报", cwd: "/", objectKey: "weekly-report:2026-12-21" });
  todo(t.id, "核验日志");
  todo(weekly.id, `推进 Meegle 上 m-${ID} 的开发节点`);
  const other = todo(weekly.id, "推进 m-24100013 的开发节点");
  const thing = { storyId: ID, taskIds: [], todoIds: [] };
  const d = ledger.createDecision({ taskId: t.id, question: "提测？", context: "", suggestion: null, replyTarget: null });
  expect(() => finishThing(ledger, thing)).toThrow("先答完");
  ledger.answerDecision(d.id, { action: "dismiss", text: null });
  finishThing(ledger, thing);
  expect(ledger.listTodos({ status: "open" }).map((x) => x.id)).toEqual([other.id]);
  expect(ledger.stories()[ID]!.doneAt).toBeTruthy();
  reopenStory(ledger, ID);
  expect(ledger.listTodos({ status: "open" })).toHaveLength(3);
});

test("不挂需求的一件事确认完成：对话和待办一起收，撤回一起回来；在跑就拒绝", () => {
  const a = ledger.createTask({ source: "adhoc", prompt: "整理报错", cwd: "/" });
  const x = todo(a.id, "发给小周");
  const later = todo(a.id, "明年再看", "2099-01-01T00:00:00.000Z");
  ledger.updateTask(a.id, { status: "running" });
  const thing = { storyId: null, taskIds: [a.id], todoIds: [x.id, later.id] };
  expect(() => finishThing(ledger, thing)).toThrow("在跑");
  ledger.updateTask(a.id, { status: "done", reviewedAt: null });
  expect(finishThing(ledger, thing)).toEqual({ kept: 1 });
  expect(ledger.getTask(a.id)!.reviewedAt).not.toBeNull();
  expect(ledger.listTodos({ status: "open" }).map((t) => t.id)).toEqual([later.id]);
  expect(ledger.reopenTask(a.id)).toMatchObject({ status: "done", reviewedAt: null });
  expect(ledger.getTodo(x.id)!.status).toBe("open");
});

test("只点了待办的一件事：留下它的对话跟着完成，撤回时待办全回来", () => {
  const a = ledger.createTask({ source: "adhoc", prompt: "开发", cwd: "/" });
  const ids = [todo(a.id, "一").id, todo(a.id, "二").id];
  ledger.updateTask(a.id, { status: "waiting_you" });
  finishThing(ledger, { storyId: null, taskIds: [], todoIds: ids });
  expect(ledger.getTask(a.id)!.status).toBe("done");
  expect(ledger.reopenTask(a.id).status).toBe("waiting_you");
  expect(ledger.listTodos({ status: "open" })).toHaveLength(2);
});
