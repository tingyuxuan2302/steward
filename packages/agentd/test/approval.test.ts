import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@personal-agent/protocol";
import { beforeEach, expect, test } from "vitest";
import { waitForApproval, type AgentToolContext } from "../src/agent/tools.js";
import { objectClient, type ObjectItem } from "../src/approval/objects.js";
import { instanceIdOf, parseInstance, type InstanceInfo } from "../src/approval/instance.js";
import { approvalOrigin, configureApproval } from "../src/approval/settings.js";
import { ApprovalWatcher, INSTANCE, judge } from "../src/approval/watcher.js";
import { Ledger } from "../src/ledger/ledger.js";
import { ensureDataDir, resolvePaths } from "../src/paths.js";
import { endTurn } from "../src/runner/turn-end.js";

let ledger: Ledger;
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pa-approval-"));
  const p = resolvePaths(dir);
  await ensureDataDir(p);
  ledger = Ledger.open(p);
});

const item = (key: string, o: Partial<ObjectItem> = {}): ObjectItem => ({
  key,
  pending: false,
  baseVersion: 1,
  synced: 6,
  total: 6,
  ...o,
});

/** 可变的对象状态：测试里改 state 模拟审批推进 */
function fakeObjects(state: Record<string, ObjectItem | undefined>) {
  const calls: string[][] = [];
  const q = async (_b: string, keys: string[]) => {
    calls.push(keys);
    const m = new Map<string, ObjectItem>();
    for (const k of keys) if (state[k]) m.set(k, state[k]!);
    return m;
  };
  return { q, calls };
}

function runningTask(): Task {
  const t = ledger.createTask({
    source: "adhoc",
    prompt: "加权限点",
    cwd: "/",
  });
  return ledger.updateTask(t.id, { status: "running", sessionId: "s1" });
}

const ctxOf = (task: Task, objects: AgentToolContext["objects"]) =>
  ({
    task,
    ledger,
    objects,
    slack: null,
    me: null,
    repos: [],
  }) as unknown as AgentToolContext;

test("judge: create / update / delete approvals", () => {
  expect(
    judge(
      { baseVersion: null },
      item("a", { pending: true, baseVersion: null }),
    ),
  ).toBe("pending");
  expect(judge({ baseVersion: null }, item("a"))).toBe("approved");
  expect(judge({ baseVersion: null }, undefined)).toBe("rejected");
  expect(judge({ baseVersion: 1 }, item("a", { baseVersion: 2 }))).toBe(
    "approved",
  );
  expect(judge({ baseVersion: 1 }, item("a", { baseVersion: 1 }))).toBe(
    "rejected",
  );
  expect(judge({ baseVersion: 1 }, undefined)).toBe("approved");
});

const URL1 =
  "https://approval.example.com/dashboard/00000000-1111-4222-8333-444444444444#detail";
const ID1 = "00000000-1111-4222-8333-444444444444";

const inst = (status: string, o: Partial<InstanceInfo> = {}): InstanceInfo => ({
  id: ID1,
  status,
  flowName: "权限点申请",
  serial: "0175",
  decisions: [],
  ...o,
});

/** 可变的审批系统：改 state 模拟审批推进；state 为 Error 时查询失败 */
function fakeApproval(state: { v: InstanceInfo | Error }) {
  return async () => {
    if (state.v instanceof Error) throw state.v;
    return state.v;
  };
}

test("instanceIdOf reads the id from an approval link", () => {
  expect(instanceIdOf(URL1)).toBe(ID1);
  expect(instanceIdOf(ID1.toUpperCase())).toBe(ID1);
  expect(instanceIdOf("https://example.com/x")).toBeNull();
});

test("parseInstance keeps who decided and their opinion, skipping skipped approvers", () => {
  const i = parseInstance({
    instance: {
      id: ID1,
      status: "INSTANCE_STATUS_REJECTED",
      serialNumber: "0076",
    },
    flowName: "Slack App 申请",
    timeline: [
      {
        nodeType: "start",
        participants: [{ name: "我", role: "submitter", state: "submitted" }],
      },
      {
        nodeType: "approval",
        nodeName: "直属上级审批",
        participants: [
          { name: "甲", role: "approver", state: "skipped" },
          {
            name: "小成",
            role: "approver",
            state: "rejected",
            opinion: "先用 slackctl ",
            actedAt: "t",
          },
        ],
      },
    ],
  });
  expect(i).toEqual({
    id: ID1,
    status: "rejected",
    flowName: "Slack App 申请",
    serial: "0076",
    decisions: [
      {
        node: "直属上级审批",
        who: "小成",
        state: "rejected",
        opinion: "先用 slackctl",
        at: "t",
      },
    ],
  });
});

test("wait_for_approval refuses a bad link, a settled instance, and unknown opsdesk keys", async () => {
  const task = runningTask();
  const { q } = fakeObjects({ done: item("done") });
  const ctx = (v: InstanceInfo | Error) =>
    ({ ...ctxOf(task, q), approval: fakeApproval({ v }) }) as AgentToolContext;
  await expect(
    waitForApproval(ctx(inst("pending")), { url: "https://x/y", about: "x" }),
  ).rejects.toThrow(/审批单链接/);
  await expect(
    waitForApproval(ctx(inst("approved")), { url: URL1, about: "x" }),
  ).rejects.toThrow(/已经是「approved」/);
  // 审批系统查不了、又没给 opsdesk 兜底
  await expect(
    waitForApproval(ctx(new Error("没有登录")), { url: URL1, about: "x" }),
  ).rejects.toThrow(/查不到审批单：没有登录/);
  await expect(
    waitForApproval(ctx(new Error("没有登录")), {
      url: URL1,
      about: "x",
      business: "ops.permission",
      keys: ["nope"],
    }),
  ).rejects.toThrow(/查不到 nope/);
  expect(ledger.listApprovalWaits()).toEqual([]);
});

test("waits on the approval instance, then resumes with who approved", async () => {
  const task = runningTask();
  const state = { v: inst("pending") as InstanceInfo | Error };
  const approval = fakeApproval(state);
  const { q } = fakeObjects({});
  await waitForApproval({ ...ctxOf(task, q), approval } as AgentToolContext, {
    url: URL1,
    about: "重新发起权限点，通过后挂菜单",
  });
  expect(ledger.listApprovalWaits().map((w) => [w.business, w.key])).toEqual([
    [INSTANCE, ID1],
  ]);
  const ended = endTurn(ledger, task.id, "提交了审批");
  expect(ended.status).toBe("waiting_reply");
  expect(ended.summary).toBe("等 审批：重新发起权限点，通过后挂菜单");

  const queued: Task[] = [];
  const w = new ApprovalWatcher({
    ledger,
    instance: approval,
    objects: q,
    enqueue: (t) => queued.push(t),
  });
  expect(await w.tick()).toBe(0);
  state.v = inst("approved", {
    decisions: [
      { node: "终审", who: "Bob", state: "approved", opinion: null, at: null },
    ],
  });
  expect(await w.tick()).toBe(1);
  expect(queued[0].id).toBe(task.id);
  const t = ledger.getTask(task.id)!;
  expect(t.status).toBe("queued");
  expect(t.waitingFor).toBeNull();
  expect(t.summary).toBe("审批通过了，接着做");
  expect(t.resumePrompt).toContain(
    "审批单 #0175（权限点申请）：已通过 — Bob批准",
  );
  expect(t.resumePrompt).toContain(URL1);
  expect(ledger.listApprovalWaits()).toEqual([]);
});

test("a rejection carries the opinion", async () => {
  const task = runningTask();
  const state = { v: inst("pending") as InstanceInfo | Error };
  const approval = fakeApproval(state);
  await waitForApproval(
    { ...ctxOf(task, fakeObjects({}).q), approval } as AgentToolContext,
    { url: URL1, about: "x" },
  );
  endTurn(ledger, task.id, "等审批");
  state.v = inst("rejected", {
    decisions: [
      {
        node: "终审",
        who: "小成",
        state: "rejected",
        opinion: "先用 slackctl",
        at: null,
      },
    ],
  });
  const w = new ApprovalWatcher({
    ledger,
    instance: approval,
    objects: fakeObjects({}).q,
    enqueue: () => {},
  });
  expect(await w.tick()).toBe(1);
  const t = ledger.getTask(task.id)!;
  expect(t.summary).toBe("审批没通过，接着看怎么办");
  expect(t.resumePrompt).toContain("被驳回 — 小成驳回：「先用 slackctl」");
});

test("falls back to opsdesk objects when the approval system cannot be reached", async () => {
  const task = runningTask();
  const approval = fakeApproval({ v: new Error("没有登录") });
  const fox: Record<string, ObjectItem | undefined> = {
    "crm.a": item("crm.a", {
      pending: true,
      baseVersion: null,
      total: 0,
      synced: 0,
    }),
    "crm.b": item("crm.b", { pending: true, baseVersion: 3 }),
  };
  const { q } = fakeObjects(fox);
  const r = await waitForApproval(
    { ...ctxOf(task, q), approval } as AgentToolContext,
    {
      url: URL1,
      about: "x",
      business: "ops.permission",
      keys: ["crm.a", "crm.b"],
    },
  );
  expect(r).toContain("先按对象状态盯");
  endTurn(ledger, task.id, "等审批");
  const w = new ApprovalWatcher({
    ledger,
    instance: approval,
    objects: q,
    enqueue: () => {},
  });
  fox["crm.a"] = item("crm.a", { baseVersion: 1 });
  expect(await w.tick()).toBe(0); // crm.b 还在审批中
  fox["crm.b"] = item("crm.b", { baseVersion: 4 });
  expect(await w.tick()).toBe(1);
  const p = ledger.getTask(task.id)!.resumePrompt!;
  expect(p).toContain(
    "ops.permission crm.a：已通过，已同步 6/6 个环境",
  );
  expect(p).toContain(`审批单：${URL1}`);
});

test("a opsdesk rejection resumes without waiting for the rest", async () => {
  const task = runningTask();
  const approval = fakeApproval({ v: new Error("没有登录") });
  const fox: Record<string, ObjectItem | undefined> = {
    "crm.a": item("crm.a", { pending: true, baseVersion: null }),
    "crm.b": item("crm.b", { pending: true, baseVersion: 2 }),
  };
  const { q } = fakeObjects(fox);
  await waitForApproval({ ...ctxOf(task, q), approval } as AgentToolContext, {
    url: URL1,
    about: "x",
    business: "ops.permission",
    keys: ["crm.a", "crm.b"],
  });
  endTurn(ledger, task.id, "等审批");
  fox["crm.a"] = undefined;
  const w = new ApprovalWatcher({
    ledger,
    instance: approval,
    objects: q,
    enqueue: () => {},
  });
  expect(await w.tick()).toBe(1);
  const p = ledger.getTask(task.id)!.resumePrompt!;
  expect(p).toContain("crm.a：被驳回或撤回");
  expect(p).toContain("crm.b：仍在审批中");
});

test("no verdict and no resume while neither source can be read", async () => {
  const task = runningTask();
  const state = { v: inst("pending") as InstanceInfo | Error };
  const approval = fakeApproval(state);
  await waitForApproval(
    { ...ctxOf(task, fakeObjects({}).q), approval } as AgentToolContext,
    { url: URL1, about: "x" },
  );
  endTurn(ledger, task.id, "等审批");
  state.v = new Error("网络错误");
  const w = new ApprovalWatcher({
    ledger,
    instance: approval,
    objects: fakeObjects({}).q,
    enqueue: () => {},
  });
  expect(await w.tick()).toBe(0);
  expect(ledger.listApprovalWaits()).toHaveLength(1);
});

test("leaves a task alone while it runs; you marking it done stops the watch", async () => {
  const task = runningTask();
  let calls = 0;
  const approval = async () => {
    calls++;
    return inst("pending");
  };
  await waitForApproval(
    { ...ctxOf(task, fakeObjects({}).q), approval } as AgentToolContext,
    { url: URL1, about: "x" },
  );
  const w = new ApprovalWatcher({
    ledger,
    instance: approval,
    objects: fakeObjects({}).q,
    enqueue: () => {},
  });
  calls = 0;
  expect(await w.tick()).toBe(0);
  expect(calls).toBe(0); // 还在跑，不查
  endTurn(ledger, task.id, "等审批");
  ledger.finishWaiting(task.id);
  expect(ledger.listApprovalWaits()).toEqual([]);
});

test("objectClient reads the MCP server from ~/.claude.json and parses an SSE reply", async () => {
  const configFile = join(dir, "claude.json");
  await writeFile(
    configFile,
    JSON.stringify({
      mcpServers: {
        opsdesk: {
          type: "http",
          url: "https://fox/mcp",
          headers: { Authorization: "tok" },
        },
      },
    }),
  );
  let sent: { url: string; init: RequestInit } | null = null;
  const payload = {
    business: "ops.permission",
    items: [
      { key: "crm.a", progress: { pending: true, summary: { total: 0 } } },
    ],
  };
  const fetchFn = (async (url: string, init: RequestInit) => {
    sent = { url, init };
    const body = `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload } })}\n\n`;
    return new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
  const r = await objectClient({
    configFile,
    fetch: fetchFn,
    source: { server: "opsdesk", tool: "change_list" },
  })(
    "ops.permission",
    ["crm.a"],
  );
  expect(r.get("crm.a")).toEqual({
    key: "crm.a",
    pending: true,
    baseVersion: null,
    synced: 0,
    total: 0,
  });
  expect(sent!.url).toBe("https://fox/mcp");
  expect((sent!.init.headers as Record<string, string>).Authorization).toBe(
    "tok",
  );
  expect(JSON.parse(sent!.init.body as string).params).toEqual({
    name: "change_list",
    arguments: { business: "ops.permission", keys: ["crm.a"] },
  });
});

test("approval system comes from config: unset origin says where to set it", async () => {
  configureApproval({ origin: null, objects: null });
  expect(() => approvalOrigin()).toThrow("approval.origin");
  await expect(objectClient()("ops.permission", ["a"])).rejects.toThrow("approval.objects");
  configureApproval({ origin: "https://approval.example.com", objects: null });
  expect(approvalOrigin()).toBe("https://approval.example.com");
  configureApproval({ origin: null, objects: null });
});
