import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import WebSocket from "ws";
import type {
  CalendarEvent,
  StreamMessage,
  Task,
  TerminalSession,
  MeegleItem,
  MeegleSystem,
} from "@personal-agent/protocol";
import { ReplyLimiter } from "../src/agent/tools.js";
import { startServer } from "../src/api/server.js";
import type { Config } from "../src/config.js";
import { Ledger } from "../src/ledger/ledger.js";
import { ensureDataDir, resolvePaths } from "../src/paths.js";
import { TaskQueue } from "../src/queue.js";

const TOKEN = "a".repeat(64);
let ledger: Ledger;
let enqueued: Task[];
let answered: {
  id: string;
  action: string;
  text: string | null;
  workspace?: unknown;
}[];
let meegleRefreshes = 0;
let systemSets: { ids: string[]; system: MeegleSystem | null }[];
let scheduled: string[] = [];
let todoRuns: unknown[];
let kicks: number;
let server: Awaited<ReturnType<typeof startServer>>;
let base: string;
let attachmentsDir: string;
let closed: string[];
let switched: string[];
let shells: TerminalSession[];
let opened: string[];
let typed: string[];
let resized: string[];
let reopened: string[];
let claudeHome: string;
const WS = {
  path: "/w/fe-wt/feat-a",
  repo: "fe",
  repoPath: "/w/fe",
  branch: "feat/a",
  exists: true,
};
const config: Config = {
  port: 0,
  model: "m",
  maxConcurrency: 2,
  defaultCwd: "/home/u",
  protectedBranches: [],
  repos: [],
  writeCommandPatterns: [],
  slack: { pollSeconds: 60, maxRepliesPerHour: 20, backend: "auto" },
  calendar: { enabled: true, pollSeconds: 300, calendarIds: ["primary"] },
};

beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), "pa-api-")));
  await ensureDataDir(p);
  attachmentsDir = p.attachments;
  ledger = Ledger.open(p);
  enqueued = [];
  kicks = 0;
  const queue = {
    enqueue: (t: Task) => enqueued.push(t),
    kick: () => kicks++,
    cancel: () => true,
    counts: () => ({ running: 1, queued: 0 }),
  } as unknown as TaskQueue;
  answered = [];
  systemSets = [];
  todoRuns = [];
  opened = [];
  typed = [];
  resized = [];
  reopened = [];
  claudeHome = await mkdtemp(join(tmpdir(), "pa-claude-home-"));
  closed = [];
  switched = [];
  shells = [];
  server = await startServer(
    {
      ledger,
      queue,
      config,
      token: TOKEN,
      version: "0.1.0",
      attachmentsDir: p.attachments,
      claudeHome,
      slackStatus: () => ({ status: "off", detail: null }),
      calendarStatus: () => ({ status: "ok", detail: "今天 1 个日程" }),
      calendarEvents: () => [EVENT],
      meegleStatus: () => ({
        status: "ok",
        detail: "缺陷 1 · 漏排期 0 · 未提测 0",
      }),
      meegleItems: () => [BUG],
      refreshMeegle: async () => {
        meegleRefreshes++;
        return [BUG];
      },
      startMeegleSchedule: (id) => {
        if (id === "404") throw new Error("这条不是漏排期的需求");
        scheduled.push(id);
        return ledger.createTask({
          source: "adhoc",
          prompt: `排期 ${id}`,
          cwd: "/",
        });
      },
      setMeegleSystem: async (ids, system) => {
        systemSets.push({ ids, system });
        return [{ ...BUG, system, systemPinned: system !== null }];
      },
      answerDecision: async (id, a, ws) => {
        answered.push({ id, ...a, ...(ws ? { workspace: ws } : {}) });
        if (id === "gone") throw new Error("这条已经处理过了");
        return ledger.answerDecision(id, a)!;
      },
      runTodo: async (id, instruction, ws) => {
        todoRuns.push({ instruction, ws });
        const t = ledger.createTask({ source: "adhoc", prompt: "x", cwd: "/" });
        enqueued.push(t);
        return ledger.setTodoWork(id, t.id)!;
      },
      terminal: {
        hook: async (id, tk, event) => {
          if (id !== "tk1" || tk !== "hooktoken") throw new Error("不认识");
          return event === "PreToolUse"
            ? { hookSpecificOutput: { permissionDecision: "allow" } }
            : {};
        },
        mcpContext: (id, tk) =>
          id === "tk1" && tk === "hooktoken"
            ? {
                task: ledger.createTask({
                  source: "adhoc",
                  prompt: "x",
                  cwd: "/",
                }),
                ledger,
                slack: null,
                me: null,
                limiter: new ReplyLimiter(20),
                repos: [],
              }
            : null,
        info: (id) => (id === "tk1" ? { alive: true } : null),
        replay: (id) => (id === "tk1" ? "earlier output" : ""),
        input: (id, data) => (typed.push(`${id}:${data}`), true),
        resize: (id, c, r) => void resized.push(`${id}:${c}x${r}`),
        close: async (id) => void closed.push(id),
        sessions: (taskId) => shells.filter((x) => x.taskId === taskId),
        shellsIn: (cwd) => shells.filter((x) => x.taskId !== null && x.cwd === cwd),
        openShell: ({ taskId, cwd }) => {
          if (cwd === "/nope") throw new Error("目录不存在：/nope");
          const sh = {
            id: `sh-${shells.length + 1}`,
            kind: "shell" as const,
            taskId,
            cwd: cwd ?? "/home",
            title: "x",
            alive: true,
            createdAt: "now",
          };
          shells.push(sh);
          return sh;
        },
        remove: async (id) => void (shells = shells.filter((x) => x.id !== id)),
        switchModel: async (id) => (switched.push(id), "restarted"),
        reopen: async (id) => (reopened.push(id), "reopened"),
      },
      worktrees: {
        list: async () => [
          {
            ...WS,
            main: false,
            meegleId: null,
            lastCommitAt: null,
            lastSubject: null,
            dirty: 2,
          },
        ],
        resolve: async (req) => {
          if ("path" in req && req.path === WS.path) return WS;
          if ("repo" in req && req.repo === "fe")
            return {
              ...WS,
              path: `/w/fe-wt/${req.branch.replace(/\//g, "-")}`,
              branch: req.branch,
            };
          throw new Error("不是 config.yaml 里仓库的 worktree");
        },
        open: async (path, app) => {
          if (path !== WS.path)
            throw new Error("不是 config.yaml 里仓库的 worktree");
          opened.push(`${app}:${path}`);
        },
        remove: async (path, force) => {
          if (path !== WS.path)
            throw new Error("不是 config.yaml 里仓库的 worktree");
          opened.push(`remove:${path}:${force}`);
        },
      },
      completeTodo: async (id) => {
        const t = ledger.completeTodo(id);
        if (!t) throw new Error("这条待办已经勾掉了");
        return t;
      },
    },
    { port: 0 },
  );
  base = `http://127.0.0.1:${server.port}`;
});
afterEach(async () => {
  await server.close();
});

const BUG = {
  id: "2",
  kind: "bug",
  title: "文案不对",
  url: "https://meegle.example/p/issue/detail/2",
  tag: "P1",
  due: null,
  detail: null,
} as const;
const EVENT: CalendarEvent = {
  id: "e1",
  calendarId: "primary",
  title: "周会",
  start: "2026-12-01T10:00:00+08:00",
  end: "2026-12-01T11:00:00+08:00",
  allDay: false,
  location: null,
  meetUrl: "https://meet.google.com/abc",
  htmlLink: null,
  response: "accepted",
};

test("GET /api/calendar returns today events", async () => {
  const r = await fetch(`${base}/api/calendar`, { headers: auth });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual([EVENT]);
});

const auth = {
  authorization: `Bearer ${TOKEN}`,
  "content-type": "application/json",
};

test("requires bearer token", async () => {
  expect((await fetch(`${base}/api/state`)).status).toBe(401);
  expect(
    (
      await fetch(`${base}/api/state`, {
        headers: { authorization: "Bearer nope" },
      })
    ).status,
  ).toBe(401);
  const ok = await fetch(`${base}/api/state`, { headers: auth });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({
    paused: false,
    running: 1,
    queued: 0,
    decisions: 0,
    slack: { status: "off", detail: null },
    calendar: { status: "ok", detail: "今天 1 个日程" },
    meegle: { status: "ok", detail: "缺陷 1 · 漏排期 0 · 未提测 0" },
    meegleBase: null,
    defaultModel: "m",
    stories: {},
    version: "0.1.0",
  });
});

test("unknown path is 404", async () => {
  expect((await fetch(`${base}/api/nope`, { headers: auth })).status).toBe(404);
});

test("POST /api/tasks validates and enqueues", async () => {
  const bad = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ prompt: "   " }),
  });
  expect(bad.status).toBe(400);
  expect((await bad.json()).error).toMatch(/prompt/);
  const res = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ prompt: " 总结今天的 MR " }),
  });
  expect(res.status).toBe(201);
  const t = (await res.json()) as Task;
  expect(t).toMatchObject({
    source: "adhoc",
    prompt: "总结今天的 MR",
    cwd: "/home/u",
    status: "queued",
  });
  expect(enqueued.map((x) => x.id)).toEqual([t.id]);
  expect(t.replyTarget).toBeNull();
});

test("POST /api/tasks 同一个 clientId 重发不新建，还原来那条", async () => {
  const post = (body: unknown) =>
    fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(body),
    });
  const first = await post({
    prompt: "mr 里为什么还有 84 条未修",
    clientId: "draft-1",
  });
  expect(first.status).toBe(201);
  const t = (await first.json()) as Task;
  // 卡顿时客户端没收到回应又发了一次：同一份草稿
  const again = await post({
    prompt: "mr 里为什么还有 84 条未修",
    clientId: "draft-1",
  });
  expect(again.status).toBe(200);
  expect(((await again.json()) as Task).id).toBe(t.id);
  // 换一份草稿、或不带 clientId：照常新建
  const other = await post({
    prompt: "mr 里为什么还有 84 条未修",
    clientId: "draft-2",
  });
  expect(other.status).toBe(201);
  const plain = await post({ prompt: "mr 里为什么还有 84 条未修" });
  expect(plain.status).toBe(201);
  const ids = [
    t.id,
    ((await other.json()) as Task).id,
    ((await plain.json()) as Task).id,
  ];
  expect(new Set(ids).size).toBe(3);
  expect(enqueued.map((x) => x.id)).toEqual(ids);
});

test("POST /api/tasks 并发发同一份草稿只建一条", async () => {
  const post = () =>
    fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ prompt: "p", clientId: "draft-x" }),
    });
  const [a, b] = await Promise.all([post(), post()]);
  const ta = (await a.json()) as Task;
  const tb = (await b.json()) as Task;
  expect(ta.id).toBe(tb.id);
  expect([a.status, b.status].sort()).toEqual([200, 201]);
  expect(enqueued).toHaveLength(1);
});

test("POST /api/tasks binds a Slack message link as the reply target", async () => {
  const bad = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ prompt: "p", slack: "https://example.com/x" }),
  });
  expect(bad.status).toBe(400);
  expect((await bad.json()).error).toMatch(/Slack 链接/);
  expect(enqueued).toHaveLength(0);
  const res = await fetch(`${base}/api/tasks`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      prompt: "p",
      slack: " https://acme.slack.com/archives/D0EXAMPLE03/p1796288566092849 ",
    }),
  });
  expect(res.status).toBe(201);
  expect(((await res.json()) as Task).replyTarget).toEqual({
    channel: "D0EXAMPLE03",
    threadTs: "1796288566.092849",
    permalink: "https://acme.slack.com/archives/D0EXAMPLE03/p1796288566092849",
  });
});

test("POST /api/state 暂停、恢复时都走一遍队列（暂停时用来标出排队原因）", async () => {
  const r1 = await fetch(`${base}/api/state`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ paused: true }),
  });
  expect((await r1.json()).paused).toBe(true);
  expect(kicks).toBe(1);
  await fetch(`${base}/api/state`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ paused: false }),
  });
  expect(kicks).toBe(2);
  expect(
    (
      await fetch(`${base}/api/state`, {
        method: "POST",
        headers: auth,
        body: '{"paused":"x"}',
      })
    ).status,
  ).toBe(400);
});

test("activity limit is capped at 200", async () => {
  for (let i = 0; i < 230; i++)
    ledger.createTask({ source: "adhoc", prompt: `p${i}`, cwd: "/" });
  const list = await (
    await fetch(`${base}/api/activity?limit=500`, { headers: auth })
  ).json();
  expect(list).toHaveLength(200);
  const def = await (
    await fetch(`${base}/api/activity`, { headers: auth })
  ).json();
  expect(def).toHaveLength(50);
});

test("POST /api/activity/dismiss marks items and validates ids", async () => {
  const t = ledger.createTask({ source: "adhoc", prompt: "x", cwd: "/" });
  ledger.updateTask(t.id, { status: "failed", error: "坏了" });
  const failed = ledger.listActivity({ limit: 1 })[0];
  const r = await fetch(`${base}/api/activity/dismiss`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ ids: [failed.id] }),
  });
  expect(r.status).toBe(200);
  const marked = await r.json();
  expect(marked.map((a: { id: number }) => a.id).sort()).toEqual(
    ledger
      .listActivity({ limit: 5 })
      .filter((a) => a.taskId === t.id)
      .map((a) => a.id)
      .sort(),
  );
  expect(marked.every((a: { dismissed: boolean }) => a.dismissed)).toBe(true);
  const list = await (
    await fetch(`${base}/api/activity`, { headers: auth })
  ).json();
  expect(list.find((a: { id: number }) => a.id === failed.id).dismissed).toBe(
    true,
  );
  for (const body of ['{"ids":[]}', '{"ids":["x"]}', "{}"])
    expect(
      (
        await fetch(`${base}/api/activity/dismiss`, {
          method: "POST",
          headers: auth,
          body,
        })
      ).status,
    ).toBe(400);
});

test("sidebar lists tasks not dismissed; dismiss refuses running tasks and unknown ids", async () => {
  const a = ledger.createTask({ source: "adhoc", prompt: "a", cwd: "/" });
  const b = ledger.createTask({ source: "adhoc", prompt: "b", cwd: "/" });
  ledger.updateTask(a.id, { status: "done" });
  ledger.updateTask(b.id, { status: "running" });
  const dismiss = (id: string) =>
    fetch(`${base}/api/tasks/${id}/dismiss`, { method: "POST", headers: auth });
  const r = await dismiss(a.id);
  expect(r.status).toBe(200);
  expect((await r.json()).dismissedAt).toEqual(expect.any(String));
  expect((await dismiss(b.id)).status).toBe(409);
  expect((await dismiss("missing")).status).toBe(404);
  const list = await (
    await fetch(`${base}/api/tasks?sidebar=1`, { headers: auth })
  ).json();
  expect(list.map((x: { id: string }) => x.id)).toContain(b.id);
  expect(list.map((x: { id: string }) => x.id)).not.toContain(a.id);
});

test("task detail carries no transcript, only its total; 404s unknown", async () => {
  const t = ledger.createTask({ source: "adhoc", prompt: "x", cwd: "/" });
  for (let i = 0; i < 130; i++) ledger.appendTranscript(t.id, { i });
  const d = await (
    await fetch(`${base}/api/tasks/${t.id}`, { headers: auth })
  ).json();
  expect(d).toEqual({
    task: expect.objectContaining({ id: t.id }),
    actions: [],
    transcriptTotal: 130,
    terminal: null,
  });
  expect(
    (await fetch(`${base}/api/tasks/missing`, { headers: auth })).status,
  ).toBe(404);
});

test("transcript is paged through its own endpoint, limit capped at 5000", async () => {
  const t = ledger.createTask({ source: "adhoc", prompt: "x", cwd: "/" });
  for (let i = 0; i < 5120; i++) ledger.appendTranscript(t.id, { i });
  const p1 = await (
    await fetch(`${base}/api/tasks/${t.id}/transcript?offset=100&limit=9000`, {
      headers: auth,
    })
  ).json();
  expect(p1.total).toBe(5120);
  expect(p1.entries).toHaveLength(5000);
  expect(p1.entries[0].seq).toBe(100);
  expect(
    (await fetch(`${base}/api/tasks/missing/transcript`, { headers: auth }))
      .status,
  ).toBe(404);
});

test("transcript drops image data and unused tool results, keeps text and diffs", async () => {
  const t = ledger.createTask({ source: "adhoc", prompt: "x", cwd: "/" });
  const image = { type: "image", source: { type: "base64", data: "A".repeat(5000) } };
  const patch = [{ lines: ["-old", "+new"] }];
  const messages = [
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "截图好了" }, image] }] },
      toolUseResult: [image],
    },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "b", content: "updated" }] },
      toolUseResult: { filePath: "/a.ts", structuredPatch: patch, originalFile: "B".repeat(5000) },
    },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "c", content: "ok" }] },
      toolUseResult: { type: "create", filePath: "/b.ts", content: "new file", structuredPatch: [] },
    },
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "d", content: "ok" }] },
      toolUseResult: { stdout: "ok", bashEditDiff: { files: [{ filePath: "/c.ts", hunks: patch }] } },
    },
    { type: "user", message: { content: [image, { type: "text", text: "看图" }] } },
    {
      type: "assistant",
      uuid: "u",
      cwd: "/",
      timestamp: "2026-12-24T00:00:00.000Z",
      message: { usage: { input_tokens: 1 }, content: [{ type: "thinking", thinking: "想", signature: "C".repeat(500) }] },
    },
  ];
  for (const m of messages) ledger.appendTranscript(t.id, m);
  const page = await (
    await fetch(`${base}/api/tasks/${t.id}/transcript`, { headers: auth })
  ).json();
  const got = page.entries.map((e: { message: unknown }) => e.message);
  expect(got).toEqual([
    {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "a", content: [{ type: "text", text: "截图好了" }, { type: "image" }] }] },
    },
    { ...messages[1], toolUseResult: { filePath: "/a.ts", structuredPatch: patch } },
    messages[2],
    { ...messages[3], toolUseResult: { bashEditDiff: { files: [{ filePath: "/c.ts", hunks: patch }] } } },
    { type: "user", message: { content: [{ type: "image" }, { type: "text", text: "看图" }] } },
    {
      type: "assistant",
      timestamp: "2026-12-24T00:00:00.000Z",
      message: { content: [{ type: "thinking", thinking: "想" }] },
    },
  ]);
  // 磁盘上的日志不动
  const raw = await ledger.readTranscript(t.id, { offset: 0, limit: 1 });
  expect(raw.entries[0].message).toEqual(messages[0]);
});

test("GET /api/meegle returns the polled items", async () => {
  expect(
    await (await fetch(`${base}/api/meegle`, { headers: auth })).json(),
  ).toEqual([BUG]);
});

test("POST /api/meegle/refresh 立即拉一轮并返回最新列表", async () => {
  const before = meegleRefreshes;
  const r = await fetch(`${base}/api/meegle/refresh`, {
    method: "POST",
    headers: auth,
  });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual([BUG]);
  expect(meegleRefreshes).toBe(before + 1);
  expect(
    (await fetch(`${base}/api/meegle/refresh`, { method: "POST" })).status,
  ).toBe(401);
});

test("POST /api/meegle/:id/schedule 派排期任务，派不了带原因 409", async () => {
  const post = (id: string) =>
    fetch(`${base}/api/meegle/${id}/schedule`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: "{}",
    });
  const r = await post("24100001");
  expect(r.status).toBe(201);
  expect(((await r.json()) as Task).prompt).toBe("排期 24100001");
  expect(scheduled).toEqual(["24100001"]);
  const bad = await post("404");
  expect(bad.status).toBe(409);
  expect(((await bad.json()) as { error: string }).error).toContain(
    "不是漏排期",
  );
});

test("POST /api/meegle/system pins bugs to new / old system", async () => {
  const post = (body: unknown) =>
    fetch(`${base}/api/meegle/system`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const r = await post({ ids: ["24100002", "24100003"], system: "new" });
  expect(r.status).toBe(200);
  expect(((await r.json()) as MeegleItem[])[0]).toMatchObject({
    system: "new",
    systemPinned: true,
  });
  expect((await post({ ids: ["1"], system: null })).status).toBe(200);
  expect(systemSets).toEqual([
    { ids: ["24100002", "24100003"], system: "new" },
    { ids: ["1"], system: null },
  ]);
  expect((await post({ ids: ["x"], system: "new" })).status).toBe(400);
  expect((await post({ ids: [], system: "new" })).status).toBe(400);
});

test("GET /api/tasks filters by status", async () => {
  const a = ledger.createTask({ source: "adhoc", prompt: "a", cwd: "/" });
  ledger.createTask({ source: "adhoc", prompt: "b", cwd: "/" });
  ledger.updateTask(a.id, { status: "running" });
  const list = (await (
    await fetch(`${base}/api/tasks?status=running`, { headers: auth })
  ).json()) as Task[];
  expect(list.map((t) => t.id)).toEqual([a.id]);
});

test("GET /api/tasks?q= searches prompt, result and who triggered it, newest first, with a cursor", async () => {
  const trig = {
    kind: "slack",
    channel: "D1",
    channelName: "私信",
    isDm: true,
    ts: "1",
    replyThreadTs: null,
    permalink: "p",
    userId: "U1",
    userName: "小周 (Zoe)",
    playbookId: "x",
    model: null,
  };
  const a = ledger.createTask({
    source: "slack",
    prompt: "一条消息",
    cwd: "/",
    trigger: trig,
  } as Parameters<typeof ledger.createTask>[0]);
  const b = ledger.createTask({
    source: "adhoc",
    prompt: "整理 50%_进度",
    cwd: "/",
  });
  ledger.updateTask(b.id, { result: "已整理" });
  const get = async (qs: string) =>
    (
      (await (
        await fetch(`${base}/api/tasks?${qs}`, { headers: auth })
      ).json()) as Task[]
    ).map((t) => t.id);
  expect(await get(`q=${encodeURIComponent("小周")}`)).toEqual([a.id]);
  expect(await get(`q=${encodeURIComponent("已整理")}`)).toEqual([b.id]);
  expect(await get(`q=${encodeURIComponent("%_")}`)).toEqual([b.id]);
  expect(await get("q=nothing-here")).toEqual([]);
  const all = await get("limit=1");
  expect(all).toHaveLength(1);
  const created = ledger.getTask(all[0])!.createdAt;
  expect(
    (await get(`limit=10&before=${encodeURIComponent(created)}`)).includes(
      all[0],
    ),
  ).toBe(false);
});

test("POST /api/tasks 带 model：建任务时就记下，不带为 null，不合法 400", async () => {
  const post = (body: unknown) =>
    fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(body),
    });
  const t = (await (
    await post({ prompt: "p", model: "claude-sonnet-5-6" })
  ).json()) as Task;
  expect(ledger.getTask(t.id)!.model).toBe("claude-sonnet-5-6");
  const plain = (await (await post({ prompt: "p" })).json()) as Task;
  expect(plain.model).toBeNull();
  expect((await post({ prompt: "p", model: "a b; rm" })).status).toBe(400);
});

test("POST /api/tasks/:id/model switches the model; state carries the default", async () => {
  const t = ledger.createTask({ source: "adhoc", prompt: "x", cwd: "/" });
  const post = (id: string, body: unknown) =>
    fetch(`${base}/api/tasks/${id}/model`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const r = await post(t.id, { model: "claude-sonnet-5-5" });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({
    task: expect.objectContaining({ id: t.id, model: "claude-sonnet-5-5" }),
    applied: "restarted",
  });
  expect(ledger.getTask(t.id)!.model).toBe("claude-sonnet-5-5");
  expect(switched).toEqual([t.id]);
  expect((await post(t.id, { model: "a b; rm" })).status).toBe(400);
  expect((await post(t.id, { model: "" })).status).toBe(400);
  expect((await post("nope", { model: "opus" })).status).toBe(404);
  const st = await (await fetch(`${base}/api/state`, { headers: auth })).json();
  expect(st.defaultModel).toBe("m");
});

test("cancel endpoint", async () => {
  const r = await fetch(`${base}/api/tasks/x/cancel`, {
    method: "POST",
    headers: auth,
  });
  expect(await r.json()).toEqual({ ok: true });
});

test("interrupt：排队的取消；在等后台、已经停下的不动", async () => {
  const t = ledger.createTask({ source: "adhoc", prompt: "x", cwd: "/" });
  const post = (id: string) =>
    fetch(`${base}/api/tasks/${id}/interrupt`, { method: "POST", headers: auth });
  expect(await (await post(t.id)).json()).toEqual({ ok: true, result: "cancelled" });
  // 在跑、但 Esc 不管用（还在启动）：也取消
  ledger.updateTask(t.id, { status: "running" });
  expect(await (await post(t.id)).json()).toEqual({ ok: true, result: "cancelled" });
  ledger.updateTask(t.id, { waitingBackground: "截图" });
  expect((await post(t.id)).status).toBe(409);
  ledger.updateTask(t.id, { status: "done", waitingBackground: null });
  expect((await post(t.id)).status).toBe(409);
  expect((await post("nope")).status).toBe(404);
});

test("retry endpoint requeues a failed task, closing its stuck terminal; running ones are refused", async () => {
  const t = ledger.createTask({ source: "adhoc", prompt: "x", cwd: "/" });
  ledger.updateTask(t.id, {
    status: "failed",
    error: "claude 没有开始执行",
    sessionId: "never-started",
  });
  const r = await fetch(`${base}/api/tasks/${t.id}/retry`, {
    method: "POST",
    headers: auth,
  });
  expect(r.status).toBe(200);
  expect(await r.json()).toMatchObject({
    id: t.id,
    status: "queued",
    error: null,
    sessionId: null,
  });
  expect(enqueued.map((x) => x.id)).toEqual([t.id]);
  expect(closed).toContain(t.id);
  const again = await fetch(`${base}/api/tasks/${t.id}/retry`, {
    method: "POST",
    headers: auth,
  });
  expect(again.status).toBe(409);
  expect(
    (
      await fetch(`${base}/api/tasks/nope/retry`, {
        method: "POST",
        headers: auth,
      })
    ).status,
  ).toBe(404);
});

test("websocket pushes state first, then activity and task", async () => {
  const ws = new WebSocket(
    `ws://127.0.0.1:${server.port}/api/stream?token=${TOKEN}`,
  );
  const got: StreamMessage[] = [];
  await new Promise<void>((resolve) => {
    ws.on("message", (d) => {
      got.push(JSON.parse(String(d)));
      if (got.length === 1)
        ledger.createTask({ source: "adhoc", prompt: "hi", cwd: "/" });
      if (got.some((m) => m.type === "activity")) resolve();
    });
  });
  ws.close();
  expect(got[0].type).toBe("state");
  expect(
    got
      .slice(1)
      .map((m) => m.type)
      .filter((t) => t !== "state"),
  ).toEqual(["task", "activity"]);
});

test("websocket with wrong token is rejected", async () => {
  const ws = new WebSocket(
    `ws://127.0.0.1:${server.port}/api/stream?token=bad`,
  );
  const outcome = await new Promise<string>((resolve) => {
    ws.on("open", () => resolve("open"));
    ws.on("error", () => resolve("error"));
    ws.on("unexpected-response", () => resolve("rejected"));
  });
  expect(outcome).not.toBe("open");
});

test("port in use rejects with clear message", async () => {
  await expect(
    startServer(
      {
        ledger,
        queue: {} as TaskQueue,
        config,
        token: TOKEN,
        version: "x",
        slackStatus: () => ({ status: "off", detail: null }),
        calendarStatus: () => ({ status: "off", detail: null }),
        calendarEvents: () => [],
        answerDecision: async () => {
          throw new Error("x");
        },
      },
      { port: server.port },
    ),
  ).rejects.toThrow(`端口 ${server.port} 已被占用`);
});

test("pushState broadcasts the current state", async () => {
  const ws = new WebSocket(
    `ws://127.0.0.1:${server.port}/api/stream?token=${TOKEN}`,
  );
  const got: StreamMessage[] = [];
  await new Promise<void>((resolve) => {
    ws.on("message", (d) => {
      got.push(JSON.parse(String(d)));
      if (got.length === 1)
        (server as unknown as { pushState(): void }).pushState();
      if (got.length === 2) resolve();
    });
  });
  ws.close();
  expect(got.map((m) => m.type)).toEqual(["state", "state"]);
});

test("decisions can be listed per task, closed ones included", async () => {
  const a = ledger.createTask({ source: "adhoc", prompt: "a", cwd: "/" });
  const b = ledger.createTask({ source: "adhoc", prompt: "b", cwd: "/" });
  const da = ledger.createDecision({
    taskId: a.id,
    question: "qa",
    context: "c",
    suggestion: null,
    replyTarget: null,
  });
  ledger.createDecision({
    taskId: b.id,
    question: "qb",
    context: "c",
    suggestion: null,
    replyTarget: null,
  });
  ledger.answerDecision(da.id, { action: "replied", text: "我回了" });
  const list = await (
    await fetch(`${base}/api/decisions?task=${a.id}`, { headers: auth })
  ).json();
  expect(
    list.map((x: { id: string; status: string }) => [x.id, x.status]),
  ).toEqual([[da.id, "answered"]]);
});

test("decisions are listed and answered through the api", async () => {
  const t = ledger.createTask({ source: "adhoc", prompt: "x", cwd: "/" });
  const d = ledger.createDecision({
    taskId: t.id,
    question: "q",
    context: "c",
    suggestion: "s",
    replyTarget: null,
  });
  const list = await (
    await fetch(`${base}/api/decisions?status=pending`, { headers: auth })
  ).json();
  expect(list.map((x: { id: string }) => x.id)).toEqual([d.id]);
  expect(
    (await (await fetch(`${base}/api/state`, { headers: auth })).json())
      .decisions,
  ).toBe(1);
  const bad = await fetch(`${base}/api/decisions/${d.id}`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ action: "nope" }),
  });
  expect(bad.status).toBe(400);
  const ok = await fetch(`${base}/api/decisions/${d.id}`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ action: "instruct", text: "按 master" }),
  });
  expect(ok.status).toBe(200);
  expect(answered).toEqual([
    { id: d.id, action: "instruct", text: "按 master" },
  ]);
  // 确认开发时换了 worktree：原样交给 answerDecision；路径格式不对直接 400
  const dev = await fetch(`${base}/api/decisions/${d.id}`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      action: "develop",
      text: "p",
      workspace: { repo: "/w/fe", branch: "feat/x" },
    }),
  });
  expect(dev.status).toBe(200);
  expect(answered[1]).toEqual({
    id: d.id,
    action: "develop",
    text: "p",
    workspace: { repo: "/w/fe", branch: "feat/x" },
  });
  // 附带问题的回答原样带给 answerDecision
  const withAnswers = await fetch(`${base}/api/decisions/${d.id}`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      action: "develop",
      text: "p",
      openAnswers: ["一起改"],
    }),
  });
  expect(withAnswers.status).toBe(200);
  expect(answered[2]).toEqual({
    id: d.id,
    action: "develop",
    text: "p",
    openAnswers: ["一起改"],
  });
  const badWs = await fetch(`${base}/api/decisions/${d.id}`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      action: "develop",
      text: "p",
      workspace: { path: "" },
    }),
  });
  expect(badWs.status).toBe(400);
  const gone = await fetch(`${base}/api/decisions/gone`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ action: "dismiss" }),
  });
  expect(gone.status).toBe(409);
  expect((await gone.json()).error).toBe("这条已经处理过了");
});

test("todos are created, listed and completed through the api", async () => {
  const bad = await fetch(`${base}/api/todos`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ title: " ", due: "明天" }),
  });
  expect(bad.status).toBe(400);
  const created = await fetch(`${base}/api/todos`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "录屏",
      due: "2026-12-01",
      link: "https://x/p1",
    }),
  });
  expect(created.status).toBe(201);
  const todo = (await created.json()) as { id: string };
  const open = (await (
    await fetch(`${base}/api/todos?status=open`, { headers: auth })
  ).json()) as { id: string; title: string; due: string }[];
  expect(open).toMatchObject([
    { id: todo.id, title: "录屏", due: "2026-12-01" },
  ]);
  const done = await fetch(`${base}/api/todos/${todo.id}`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ action: "done" }),
  });
  expect(((await done.json()) as { status: string }).status).toBe("done");
  const again = await fetch(`${base}/api/todos/${todo.id}`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ action: "done" }),
  });
  expect(again.status).toBe(409);
});

test("a todo marked in a conversation hangs on that conversation and its story, with the note kept", async () => {
  const t = ledger.createTask({ source: "adhoc", prompt: "p", cwd: "/x", objectKey: "meegle:24100011" });
  const post = (body: unknown) =>
    fetch(`${base}/api/todos`, { method: "POST", headers: auth, body: JSON.stringify(body) });
  expect((await post({ title: "x", taskId: "nope" })).status).toBe(404);
  const created = await post({ title: "看数据", detail: "上线一周后再看", taskId: t.id });
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({
    taskId: t.id,
    storyId: "24100011",
    title: "看数据",
    detail: "上线一周后再看",
    status: "open",
  });
});

test("timed todos from a decision fire once at their time and can be rescheduled", async () => {
  const t = ledger.createTask({ source: "slack", prompt: "p", cwd: "/x" });
  const rt = { channel: "C1", threadTs: "1.2", permalink: "https://slack/p1" };
  const d = ledger.createDecision({
    taskId: t.id,
    question: "下周一发布可以吗",
    context: "c",
    suggestion: null,
    replyTarget: rt,
  });
  const bad = await fetch(`${base}/api/todos`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ title: "x", remindAt: "12/21 10:00" }),
  });
  expect(bad.status).toBe(400);
  const missing = await fetch(`${base}/api/todos`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ title: "x", decisionId: "nope" }),
  });
  expect(missing.status).toBe(404);
  const created = await fetch(`${base}/api/todos`, {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      title: "发布 m-1",
      decisionId: d.id,
      remindAt: "2026-12-21T10:00:00+08:00",
    }),
  });
  expect(created.status).toBe(201);
  const todo = (await created.json()) as {
    id: string;
    taskId: string;
    link: string;
    replyTarget: unknown;
    remindAt: string;
    remindedAt: null;
  };
  expect(todo).toMatchObject({
    taskId: t.id,
    link: rt.permalink,
    replyTarget: rt,
    remindAt: "2026-12-21T02:00:00.000Z",
    remindedAt: null,
  });
  // 没到点不提醒；到点提醒一次，再查不重复
  expect(ledger.fireDueReminders("2026-12-21T01:59:59.000Z")).toEqual([]);
  const fired = ledger.fireDueReminders("2026-12-21T02:00:30.000Z");
  expect(fired.map((x) => x.id)).toEqual([todo.id]);
  expect(fired[0].remindedAt).toBe("2026-12-21T02:00:30.000Z");
  expect(ledger.fireDueReminders("2026-12-21T03:00:00.000Z")).toEqual([]);
  // 改提醒时间：清掉已提醒，到新时间再提醒
  const post = (body: unknown) =>
    fetch(`${base}/api/todos/${todo.id}`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(body),
    });
  const moved = (await (
    await post({ action: "remind", remindAt: "2026-12-22T09:00:00+08:00" })
  ).json()) as { remindAt: string; remindedAt: null };
  expect(moved).toMatchObject({
    remindAt: "2026-12-22T01:00:00.000Z",
    remindedAt: null,
  });
  expect(ledger.fireDueReminders("2026-12-22T01:00:00.000Z")).toHaveLength(1);
  // 取消提醒、勾掉的都不再提醒
  expect(
    (
      (await (await post({ action: "remind", remindAt: null })).json()) as {
        remindAt: null;
      }
    ).remindAt,
  ).toBeNull();
  ledger.completeTodo(todo.id);
  expect(
    (await post({ action: "remind", remindAt: "2026-12-23T09:00:00+08:00" }))
      .status,
  ).toBe(409);
});

test("todo run and reopen actions", async () => {
  const t = ledger.createTodo({
    taskId: null,
    title: "录屏",
    detail: null,
    link: null,
    due: null,
    replyTarget: null,
  });
  const post = (body: unknown) =>
    fetch(`${base}/api/todos/${t.id}`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(body),
    });
  const run = (await (
    await post({ action: "run", instruction: "先 pull" })
  ).json()) as { work: { status: string } };
  expect(run.work.status).toBe("queued");
  expect(enqueued).toHaveLength(1);
  expect(
    (await post({ action: "run", workspace: { path: WS.path } })).status,
  ).toBe(200);
  expect(todoRuns).toEqual([
    { instruction: "先 pull", ws: null },
    { instruction: null, ws: { path: WS.path } },
  ]);
  expect((await post({ action: "reopen" })).status).toBe(409);
  ledger.completeTodo(t.id);
  expect(
    ((await (await post({ action: "reopen" })).json()) as { status: string })
      .status,
  ).toBe("open");
  expect((await post({ action: "nope" })).status).toBe(400);
});

const upload = (body: BodyInit, name: string | null) =>
  fetch(`${base}/api/attachments`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/octet-stream",
      ...(name === null ? {} : { "x-filename": name }),
    },
    body,
  });

test("POST /api/attachments stores the file under the attachments dir", async () => {
  const res = await upload(
    "你好 attachment",
    encodeURIComponent("需求 截图.png"),
  );
  expect(res.status).toBe(201);
  const a = (await res.json()) as { path: string; name: string; size: number };
  expect(a.name).toBe("需求 截图.png");
  expect(a.size).toBe(Buffer.byteLength("你好 attachment"));
  expect(a.path.startsWith(attachmentsDir + "/")).toBe(true);
  expect(await readFile(a.path, "utf8")).toBe("你好 attachment");
  expect((await stat(a.path)).mode & 0o777).toBe(0o600);
});

test("POST /api/attachments keeps a hostile name inside its own folder", async () => {
  const a = (await (
    await upload("x", encodeURIComponent("../../etc/passwd"))
  ).json()) as { path: string; name: string };
  expect(a.name).toBe("passwd");
  expect(a.path.startsWith(attachmentsDir + "/")).toBe(true);
  const b = (await (await upload("x", null)).json()) as { name: string };
  expect(b.name).toBe("file");
});

test("POST /api/attachments rejects an empty body and a bad name", async () => {
  expect((await upload("", "a.txt")).status).toBe(400);
  expect((await upload("x", "%E0%A4%A")).status).toBe(400);
});

test("tasks can be dispatched into a chosen or a new worktree, several tasks may share a worktree", async () => {
  const create = (body: unknown) =>
    fetch(`${base}/api/tasks`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(body),
    });
  const wts = (await (
    await fetch(`${base}/api/worktrees`, { headers: auth })
  ).json()) as { path: string; dirty: number }[];
  expect(wts).toMatchObject([{ path: WS.path, dirty: 2, busyTaskId: null }]);

  const r1 = await create({ prompt: "修一下", workspace: { path: WS.path } });
  expect(r1.status).toBe(201);
  const t1 = (await r1.json()) as Task;
  expect(t1).toMatchObject({ cwd: WS.path, workspace: WS });
  expect(ledger.getTask(t1.id)!.workspace).toEqual(WS);

  // 清单上标出有任务在跑的 worktree；同一个 worktree 还能再派一个，各开各的终端
  const after = (await (
    await fetch(`${base}/api/worktrees`, { headers: auth })
  ).json()) as { busyTaskId: string | null }[];
  expect(after[0].busyTaskId).toBe(t1.id);
  const again = await create({
    prompt: "再来一个",
    workspace: { path: WS.path },
  });
  expect(again.status).toBe(201);
  expect(((await again.json()) as Task).cwd).toBe(WS.path);

  const r2 = await create({
    prompt: "新需求",
    workspace: { repo: "fe", branch: "feat/b" },
  });
  expect(((await r2.json()) as Task).cwd).toBe("/w/fe-wt/feat-b");
  const bad = await create({
    prompt: "x",
    workspace: { path: "/tmp/anything" },
  });
  expect(bad.status).toBe(409);
  expect(
    (await create({ prompt: "x", workspace: { path: WS.path, branch: "y" } }))
      .status,
  ).toBe(400);

  const plain = (await (await create({ prompt: "问个问题" })).json()) as Task;
  expect(plain).toMatchObject({ cwd: "/home/u", workspace: null });
  expect(enqueued).toHaveLength(4);
});

test("open a worktree in Finder, only known worktrees", async () => {
  const open = (body: unknown) =>
    fetch(`${base}/api/open`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(body),
    });
  expect((await open({ path: WS.path, app: "finder" })).status).toBe(200);
  expect((await open({ path: WS.path, app: "orca" })).status).toBe(400);
  expect((await open({ path: "/etc", app: "finder" })).status).toBe(409);
  expect((await open({ path: WS.path, app: "terminal" })).status).toBe(400);
  expect(opened).toEqual([`finder:${WS.path}`]);
});

test("删 worktree：有任务在跑就拒绝，删完这个目录下的任务都从侧边栏移除", async () => {
  const remove = (body: unknown) =>
    fetch(`${base}/api/worktrees/remove`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify(body),
    });
  const a = ledger.createTask({
    source: "adhoc",
    prompt: "a",
    cwd: WS.path,
    workspace: WS,
  });
  const b = ledger.createTask({
    source: "adhoc",
    prompt: "b",
    cwd: WS.path,
    workspace: WS,
  });
  const other = ledger.createTask({
    source: "adhoc",
    prompt: "c",
    cwd: "/elsewhere",
  });
  ledger.updateTask(a.id, { status: "running" });
  expect((await remove({ path: WS.path })).status).toBe(409);
  expect(opened).toEqual([]);

  ledger.updateTask(a.id, { status: "done" });
  ledger.updateTask(b.id, { status: "failed" });
  const res = await remove({ path: WS.path, force: true });
  expect(res.status).toBe(200);
  const list = (await res.json()) as Task[];
  expect(list.map((t) => t.id).sort()).toEqual([a.id, b.id].sort());
  expect(list.every((t) => t.dismissedAt)).toBe(true);
  expect(ledger.getTask(other.id)!.dismissedAt).toBeNull();
  expect(opened).toEqual([`remove:${WS.path}:true`]);
  expect((await remove({ path: "/etc" })).status).toBe(409);
});

test("claude hooks use the per-task token, and PreToolUse fails closed with a 200 deny", async () => {
  const hook = (id: string, tk: string, event: string, body: unknown = {}) =>
    fetch(`${base}/hooks/${id}/${event}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tk}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const ok = await hook("tk1", "hooktoken", "PreToolUse");
  expect(ok.status).toBe(200);
  // 不让 claude 复用连接：撞上空闲关闭时钩子会丢，等于放行
  expect(ok.headers.get("connection")).toBe("close");
  expect(await ok.json()).toEqual({
    hookSpecificOutput: { permissionDecision: "allow" },
  });
  // token 不对、主 token 也不行：PreToolUse 回 200 + 拒绝，别的事件回空对象
  for (const tk of ["bad", TOKEN]) {
    const r = await hook("tk1", tk, "PreToolUse");
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
      },
    });
  }
  expect(await (await hook("tk1", "bad", "Stop")).json()).toEqual({});
  const bad = await fetch(`${base}/hooks/tk1/PreToolUse`, {
    method: "POST",
    headers: { authorization: "Bearer hooktoken" },
    body: "{not json",
  });
  expect(await bad.json()).toMatchObject({
    hookSpecificOutput: { permissionDecision: "deny" },
  });
});

test("agent tools are served over HTTP MCP to the task terminal only", async () => {
  const rpc = (tk: string, body: unknown) =>
    fetch(`${base}/mcp/tk1`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${tk}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(body),
    });
  expect(
    (await rpc(TOKEN, { jsonrpc: "2.0", id: 1, method: "tools/list" })).status,
  ).toBe(401);
  const init = await rpc("hooktoken", {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "1" },
    },
  });
  expect(init.status).toBe(200);
  expect(
    ((await init.json()) as { result: { serverInfo: { name: string } } }).result
      .serverInfo.name,
  ).toBe("agent");
  const list = (await (
    await rpc("hooktoken", { jsonrpc: "2.0", id: 2, method: "tools/list" })
  ).json()) as { result: { tools: { name: string }[] } };
  expect(list.result.tools.map((t) => t.name)).toEqual(
    expect.arrayContaining([
      "reply_slack",
      "request_decision",
      "list_worktrees",
    ]),
  );
});

test("a client subscribes to a task terminal: replay first, then typing and resizing go back", async () => {
  const ws = new WebSocket(
    `ws://127.0.0.1:${server.port}/api/stream?token=${TOKEN}`,
  );
  const got: StreamMessage[] = [];
  ws.on("message", (d) => got.push(JSON.parse(String(d)) as StreamMessage));
  await new Promise((r) => ws.once("open", r));
  ws.send(JSON.stringify({ type: "pty-subscribe", id: "tk1" }));
  ws.send(JSON.stringify({ type: "pty-input", id: "tk1", data: "y\r" }));
  ws.send(
    JSON.stringify({ type: "pty-resize", id: "tk1", cols: 100, rows: 30 }),
  );
  ws.send(
    JSON.stringify({ type: "pty-resize", id: "tk1", cols: 99999, rows: 30 }),
  );
  ws.send("not json");
  for (let i = 0; i < 50 && typed.length === 0; i++)
    await new Promise((r) => setTimeout(r, 10));
  expect(got).toContainEqual({
    type: "pty",
    id: "tk1",
    data: "earlier output",
    reset: true,
  });
  expect(got).toContainEqual({
    type: "pty-state",
    id: "tk1",
    terminal: { alive: true },
  });
  // 只有订阅者收得到终端输出
  const other = new WebSocket(
    `ws://127.0.0.1:${server.port}/api/stream?token=${TOKEN}`,
  );
  const otherGot: StreamMessage[] = [];
  other.on("message", (d) =>
    otherGot.push(JSON.parse(String(d)) as StreamMessage),
  );
  await new Promise((r) => other.once("open", r));
  server.pushPty("tk1", "live bytes");
  await new Promise((r) => setTimeout(r, 50));
  expect(got).toContainEqual({ type: "pty", id: "tk1", data: "live bytes" });
  expect(otherGot.some((m) => m.type === "pty")).toBe(false);
  expect(typed).toEqual(["tk1:y\r"]);
  expect(resized).toEqual(["tk1:100x30"]);
  ws.close();
  other.close();
});

test("terminal sessions: list per task or global, open a shell, close and remove it", async () => {
  const t = ledger.createTask({ source: "adhoc", prompt: "x", cwd: "/w" });
  const call = (method: string, path: string, body?: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const opened = await call("POST", "/api/terminals", { taskId: t.id });
  expect(opened.status).toBe(201);
  const sh = (await opened.json()) as TerminalSession;
  expect(sh).toMatchObject({ kind: "shell", taskId: t.id });
  expect((await call("POST", "/api/terminals", { cwd: "/tmp" })).status).toBe(
    201,
  );
  expect(
    await (await call("GET", `/api/terminals?task=${t.id}`)).json(),
  ).toEqual([sh]);
  expect(
    (
      (await (await call("GET", "/api/terminals")).json()) as TerminalSession[]
    ).map((x) => x.cwd),
  ).toEqual(["/tmp"]);
  expect(
    (await call("POST", "/api/terminals", { taskId: "missing" })).status,
  ).toBe(404);
  expect((await call("POST", "/api/terminals", { cwd: "/nope" })).status).toBe(
    400,
  );
  // 带换行的命令拒掉，免得一次塞进多条
  expect(
    (await call("POST", "/api/terminals", { cwd: "/tmp", command: "a\nb" }))
      .status,
  ).toBe(400);
  expect((await call("POST", `/api/terminals/${sh.id}/close`)).status).toBe(
    200,
  );
  expect(closed).toEqual([sh.id]);
  // 任务自己的 claude 终端只能关不能移除
  expect((await call("DELETE", `/api/terminals/${t.id}`)).status).toBe(409);
  expect((await call("DELETE", `/api/terminals/${sh.id}`)).status).toBe(200);
  expect(
    await (await call("GET", `/api/terminals?task=${t.id}`)).json(),
  ).toEqual([]);
  expect((await fetch(`${base}/api/terminals`)).status).toBe(401);
});

test("GET /api/skills?path= only serves known worktrees", async () => {
  const get = (p: string) =>
    fetch(`${base}/api/skills?path=${encodeURIComponent(p)}`, { headers: auth });
  expect((await get("/etc")).status).toBe(404);
  expect((await get(WS.path)).status).toBe(200);
});

test("GET /api/changes only serves known worktrees and relative files", async () => {
  expect(
    (
      await fetch(`${base}/api/changes?path=${encodeURIComponent("/etc")}`, {
        headers: auth,
      })
    ).status,
  ).toBe(404);
  const known = encodeURIComponent(WS.path);
  expect(
    (
      await fetch(
        `${base}/api/changes/diff?path=${known}&file=${encodeURIComponent("../../etc/passwd")}`,
        { headers: auth },
      )
    ).status,
  ).toBe(400);
  expect(
    (
      await fetch(
        `${base}/api/changes/diff?path=${known}&file=${encodeURIComponent("/etc/passwd")}`,
        { headers: auth },
      )
    ).status,
  ).toBe(400);
});

test("claude sessions: list ones not owned by a task, import one as a task and reopen it", async () => {
  const sid = "11111111-2222-3333-4444-555555555555";
  const other = "66666666-2222-3333-4444-555555555555";
  const dir = join(claudeHome, ".claude", "projects", "-w-fe-wt-feat-a");
  await mkdir(dir, { recursive: true });
  const line = (o: unknown) => JSON.stringify(o) + "\n";
  await writeFile(
    join(dir, `${sid}.jsonl`),
    line({ type: "session-owner", sessionId: sid }) +
      line({ type: "user", cwd: WS.path, isMeta: true, message: { content: "<command-name>/x</command-name>" } }) +
      line({ type: "user", cwd: WS.path, message: { role: "user", content: "修一下登录页" } }) +
      line({ type: "assistant", cwd: WS.path, message: { role: "assistant", content: [{ type: "text", text: "好" }] } }) +
      line({ type: "user", cwd: WS.path, isSidechain: true, message: { content: "子 agent" } }) +
      line({ type: "ai-title", aiTitle: "登录页修复", sessionId: sid }),
  );
  // 已经挂在任务上的会话不列
  await writeFile(
    join(dir, `${other}.jsonl`),
    line({ type: "user", cwd: "/x", message: { content: "别的" } }),
  );
  const owner = ledger.createTask({ source: "adhoc", prompt: "o", cwd: "/x" });
  ledger.updateTask(owner.id, { sessionId: other });

  const list = (await (
    await fetch(`${base}/api/claude-sessions`, { headers: auth })
  ).json()) as { id: string; cwd: string; title: string; firstPrompt: string }[];
  expect(list.map((s) => [s.id, s.cwd, s.title, s.firstPrompt])).toEqual([
    [sid, WS.path, "登录页修复", "修一下登录页"],
  ]);

  const imp = () =>
    fetch(`${base}/api/claude-sessions/import`, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid }),
    });
  const r = await imp();
  expect(r.status).toBe(201);
  const task = (await r.json()) as Task;
  expect(task).toMatchObject({
    sessionId: sid,
    status: "done",
    cwd: WS.path,
    prompt: "登录页修复",
    workspace: WS,
  });
  expect(task.reviewedAt).not.toBeNull();
  expect(reopened).toEqual([task.id]);
  // 主线的 user / assistant 补进了执行日志，子 agent 的不进
  expect((await ledger.readTranscript(task.id, { offset: 0, limit: 100 })).total).toBe(3);
  expect(enqueued).toEqual([]);

  // 再导一次：还原来那条，不重复建
  const again = (await (await imp()).json()) as Task;
  expect(again.id).toBe(task.id);
  expect(reopened).toEqual([task.id]);
  // 导过的不再列
  expect(
    await (await fetch(`${base}/api/claude-sessions`, { headers: auth })).json(),
  ).toEqual([]);

  const missing = await fetch(`${base}/api/claude-sessions/import`, {
    method: "POST",
    headers: { ...auth, "content-type": "application/json" },
    body: JSON.stringify({ sessionId: "99999999-2222-3333-4444-555555555555" }),
  });
  expect(missing.status).toBe(404);
});
