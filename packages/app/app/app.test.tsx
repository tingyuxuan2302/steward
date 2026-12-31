import { expect, open, test } from "nsh/test";
import { dayKey, formatTime } from "./format";
import { askInstruction, blockerInstruction, instructWithAnswers } from "./views/DecisionCard";
import type { StubResponse } from "nsh/test";

const B = "http://127.0.0.1:47615/api";
/** 派任务的请求体：clientId 是每份草稿随机起的幂等键，断言带上了，再拿其余字段去比 */
const taskBody = (body: unknown) => {
  const { clientId, ...rest } = JSON.parse(body as string) as Record<
    string,
    unknown
  >;
  expect(typeof clientId).toBe("string");
  return rest;
};
const task = {
  id: "t1",
  source: "adhoc",
  objectKey: null,
  prompt: "回复产品",
  status: "done",
  summary: "已回复产品关于导出字段",
  error: null,
  sessionId: "s",
  cwd: "/",
  costUsd: 0.12,
  createdAt: "2026-11-26T10:00:00.000Z",
  startedAt: null,
  finishedAt: null,
};
const detail = {
  task,
  actions: [
    {
      id: 1,
      taskId: "t1",
      kind: "mcp",
      tool: "mcp__slack__send_message",
      toolUseId: "u1",
      status: "ok",
      inputSummary: '{"text":"hi"}',
      input: "{}",
      output: "ok",
      outputTruncated: false,
      link: "https://example.com/m/1",
      blocked: false,
      blockReason: null,
      at: "2026-11-26T10:00:01.000Z",
    },
    {
      id: 2,
      taskId: "t1",
      kind: "bash",
      tool: "Bash",
      toolUseId: "u2",
      status: "error",
      inputSummary: "git push origin feat/a",
      input: "{}",
      output: "exit 1: rejected",
      outputTruncated: false,
      link: null,
      blocked: false,
      blockReason: null,
      at: "2026-11-26T10:00:02.000Z",
    },
    {
      id: 3,
      taskId: "t1",
      kind: "bash",
      tool: "Bash",
      toolUseId: "u3",
      status: "unknown",
      inputSummary: "gh pr create",
      input: "{}",
      output: null,
      outputTruncated: false,
      link: null,
      blocked: false,
      blockReason: null,
      at: "2026-11-26T10:00:03.000Z",
    },
  ],
  transcriptTotal: 120,
};
const WORKTREES = [
  {
    repo: "fe",
    repoPath: "/w/fe",
    path: "/w/fe",
    branch: "master",
    main: true,
    meegleId: null,
    lastCommitAt: null,
    lastSubject: null,
    dirty: 0,
  },
  {
    repo: "fe",
    repoPath: "/w/fe",
    path: "/w/fe-wt/feat-a",
    branch: "feat/a",
    main: false,
    meegleId: null,
    lastCommitAt: null,
    lastSubject: null,
    dirty: 2,
  },
  {
    repo: "fe",
    repoPath: "/w/fe",
    path: "/w/fe-wt/feat-c",
    branch: "feat/c",
    main: false,
    meegleId: null,
    lastCommitAt: null,
    lastSubject: null,
    dirty: 0,
    busyTaskId: "t2",
  },
  {
    repo: "fe",
    repoPath: "/w/fe",
    path: "/w/fe-wt/m-24100020-dca",
    branch: "feat/m-24100020-dca",
    main: false,
    meegleId: "24100020",
    lastCommitAt: null,
    lastSubject: null,
    dirty: 0,
  },
];
const WS = {
  path: "/w/fe-wt/feat-a",
  repo: "fe",
  repoPath: "/w/fe",
  branch: "feat/a",
  exists: true,
};
const state = (paused: boolean, o: Record<string, unknown> = {}) => ({
  paused,
  running: 0,
  queued: 0,
  decisions: 0,
  slack: {
    status: "off",
    detail: "未配置 Slack token，运行 agentd slack login",
  },
  version: "0.1.0",
  ...o,
});

function routes(
  over: Record<
    string,
    StubResponse | ((r: { body?: string | null; url?: string }) => StubResponse)
  > = {},
) {
  return {
    [`GET ${B}/state`]: { body: state(false) },
    [`GET ${B}/activity*`]: { body: [] },
    [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: {
      body: [],
    },
    [`GET ${B}/tasks?sidebar=1`]: { body: [] },
    [`GET ${B}/tasks?unreviewed=1`]: { body: [] },
    [`GET ${B}/decisions*`]: { body: [] },
    [`GET ${B}/todos?status=open`]: { body: [] },
    [`GET ${B}/todos?status=done`]: { body: [] },
    [`GET ${B}/tasks?status=done`]: { body: [] },
    [`GET ${B}/tasks/t1/transcript*`]: (r: { url?: string }) => {
      const offset = Number(
        new URL(String((r as { url: string }).url)).searchParams.get(
          "offset",
        ) ?? 0,
      );
      const n = Math.max(0, Math.min(100, 120 - offset));
      return {
        body: {
          total: 120,
          entries: Array.from({ length: n }, (_, i) => ({
            seq: offset + i,
            at: "2026-11-26T10:00:00.000Z",
            message: { type: "system", subtype: `s${offset + i}` },
          })),
        },
      };
    },
    [`GET ${B}/tasks/t1`]: { body: detail },
    [`GET ${B}/worktrees`]: { body: WORKTREES },
    ...over,
  };
}

test("streamed activity shows up and opens its task detail", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-history");
  await app.press("id:history-mode-activity");
  await app.waitFor("text:还没有任何活动。");
  await app.keyboard.press("ctrl+1");
  await app.waitFor("text:已回复产品关于导出字段");
  await app.press("id:activity-101");
  await app.waitUntil(() =>
    app.requests().some((r) => r.url === `${B}/tasks/t1`),
  );
  await app.waitFor("id:task-title");
});

test("done task can be reopened back to its previous state", async () => {
  const done = { ...task, reviewedAt: "2026-11-26T10:25:00.000Z", undoStatus: "waiting_reply" };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks/t1`]: { body: { ...detail, task: done } },
      [`POST ${B}/tasks/t1/reopen`]: { body: { ...done, status: "waiting_reply", reviewedAt: null, undoStatus: null } },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-history");
  await app.press("id:history-mode-activity");
  await app.waitFor("text:还没有任何活动。");
  await app.keyboard.press("ctrl+1");
  await app.waitFor("text:已回复产品关于导出字段");
  await app.press("id:activity-101");
  await app.waitFor("id:reopen-t1");
  await app.waitFor("text:退回等待回复");
  await app.press("id:reopen-t1");
  await app.waitUntil(() => app.requests().some((r) => r.url === `${B}/tasks/t1/reopen`));
  await app.waitUntil(() => !app.shows("id:reopen-t1"));
});

test("composer sends the prompt", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/tasks`]: { status: 201, body: { ...task, status: "queued" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:composer");
  expect(app.enabled("id:send")).toBe(false);
  await app.type("id:composer", "总结今天的 MR");
  await app.press("id:send");
  await app.waitFor("text:/^已完成/");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/tasks`)!;
  expect(taskBody(post.body)).toEqual({ prompt: "总结今天的 MR" });
  // 刚开的会话：光标已在对话输入框里，直接敲键就能接着说
  await app.waitFor("id:chat-input");
  await app.keyboard.press("y");
  await app.waitUntil(() => app.value("id:chat-input") === "y");
  await app.press("id:task-back");
  expect(app.value("id:composer")).toBe("");
});

test("composer resends a failed draft with the same clientId, so agentd builds one task", async () => {
  // 卡顿时：第一次 agentd 其实建成了，客户端却拿到失败、草稿还在，你又点了一次发送
  let calls = 0;
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/tasks`]: () =>
        ++calls === 1
          ? { status: 502, body: { error: "超时" } }
          : { status: 200, body: { ...task, status: "queued" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:composer");
  await app.type("id:composer", "mr 里为什么还有 84 条未修");
  await app.press("id:send");
  await app.waitFor("text:/派活失败/");
  expect(app.value("id:composer")).toBe("mr 里为什么还有 84 条未修");
  await app.press("id:send");
  await app.waitFor("text:/^已完成/");
  const ids = app
    .requests()
    .filter((r) => r.method === "POST" && r.url === `${B}/tasks`)
    .map(
      (r) => (JSON.parse(r.body as string) as { clientId: string }).clientId,
    );
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
});

test("composer sends just the prompt; there is no Slack link box", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/tasks`]: { status: 201, body: { ...task, status: "queued" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:composer");
  expect(app.shows("id:composer-slack")).toBe(false);
  await app.type("id:composer", "改完回复对方");
  await app.press("id:send");
  await app.waitFor("text:/^已完成/");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/tasks`)!;
  expect(taskBody(post.body)).toEqual({ prompt: "改完回复对方" });
  await app.press("id:task-back");
  await app.waitFor("id:page-heading");
});

test("composer attaches a pasted file and sends its path with the prompt", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/attachments`]: {
        status: 201,
        body: {
          path: "/Users/me/.personal-agent/attachments/u1/需求.pdf",
          name: "需求.pdf",
          size: 3,
        },
      },
      [`POST ${B}/tasks`]: { status: 201, body: { ...task, status: "queued" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:composer");
  // 附件只靠拖拽和粘贴，不摆按钮
  expect(app.shows("id:composer-attach")).toBe(false);
  await app.paste("id:composer", {
    files: [new URL("./app.test.tsx", import.meta.url).href],
  });
  await app.waitFor("text:需求.pdf");
  const up = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/attachments`)!;
  expect(decodeURIComponent(up.headers["x-filename"])).toBe("app.test.tsx");
  await app.type("id:composer", "按这个文档改");
  await app.press("id:send");
  await app.waitFor("text:/^已完成/");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/tasks`)!;
  expect(taskBody(post.body)).toEqual({
    prompt:
      "按这个文档改\n\n附件（本机文件，按路径读取）：\n- /Users/me/.personal-agent/attachments/u1/需求.pdf",
  });
});

test("composer takes dropped files by path, can remove one, and sends with no text", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/tasks`]: { status: 201, body: { ...task, status: "queued" } },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:composer");
  await app.dropFiles("id:composer", [
    "file:///Users/me/a%20b.png",
    "file:///Users/me/c.log",
  ]);
  await app.waitFor("text:a b.png");
  expect(app.enabled("id:send")).toBe(true);
  await app.press("id:composer-files-remove-c.log");
  expect(app.shows("text:c.log")).toBe(false);
  await app.press("id:send");
  await app.waitFor("text:/^已完成/");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/tasks`)!;
  expect(taskBody(post.body)).toEqual({
    prompt: "附件（本机文件，按路径读取）：\n- /Users/me/a b.png",
  });
  expect(app.requests().some((r) => r.url === `${B}/attachments`)).toBe(false);
});

test("an image that cannot be read falls back to a file chip that can still be removed", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:composer");
  await app.dropFiles("id:composer", ["file:///Users/me/missing.png"]);
  await app.waitFor("text:missing.png");
  expect(app.shows("id:composer-files-preview-missing.png")).toBe(false);
  await app.press("id:composer-files-remove-missing.png");
  expect(app.shows("text:missing.png")).toBe(false);
});

test("settings page switches palette and appearance", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-settings");
  await app.waitFor("id:settings");
  expect(app.accessibility("id:palette-default")?.selected).toBe(true);
  await app.press("id:palette-bean");
  expect(app.accessibility("id:palette-bean")?.selected).toBe(true);
  expect(app.accessibility("id:palette-default")?.selected).toBe(false);
  expect(app.accessibility("id:appearance-system")?.selected).toBe(true);
  await app.press("id:appearance-dark");
  expect(app.accessibility("id:appearance-dark")?.selected).toBe(true);
  await app.press("id:palette-default");
  await app.press("id:appearance-system");
});

/** 120×60 的三色竖条（红、绿、蓝） */
const AVATAR_PNG = "iVBORw0KGgoAAAANSUhEUgAAAHgAAAA8CAIAAAAiz+n/AAAAhElEQVR42u3QQQ0AMAgEMISdEnROEzomAx5NqqA1yYq83tGzokSLFi1atGjRokWLFi1atGjRokWLFi1atGjRokWLFi1atGjRokWLFi1atGjRokWLFi1atGjRokWLFi1atGjRokWLFi1atGjRokWLFi1atGjRokWLFi1atGjRokWLvhX9AXEu07tsPEGsAAAAAElFTkSuQmCC";
const avatarFile = () => ({ name: "me.png", type: "image/png", data: Uint8Array.from(atob(AVATAR_PNG), (c) => c.charCodeAt(0)) });

test("your avatar can be uploaded in settings, shows next to what you said, and can be reset", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/tasks/t1`]: { body: { ...detail, terminal: { alive: true }, transcriptTotal: 1 } },
      [`GET ${B}/tasks/t1/transcript*`]: {
        body: { total: 1, entries: [{ seq: 0, at: "2026-11-26T10:00:00.000Z", message: { type: "user", message: { content: "你好" } } }] },
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-avatar");
  expect(app.shows("id:avatar-reset")).toBe(false);
  // 取消选图：什么都不变，也不报错
  app.onPick(() => null);
  await app.press("id:avatar-upload");
  expect(app.shows("id:settings-avatar-image")).toBe(false);
  expect(app.shows("id:avatar-error")).toBe(false);
  app.onPick(() => [avatarFile()]);
  await app.press("id:avatar-upload");
  await app.waitFor("id:settings-avatar-image");
  expect(app.picks().at(-1)?.kind).toBe("images");
  expect(app.picks().at(-1)?.maxDimension).toBe(512);
  expect(app.storage()["profile.avatar"]).toBe(`data:image/png;base64,${AVATAR_PNG}`);
  await openT1(app);
  await app.waitFor("id:chat-avatar-user-0-0-image");
  await app.press("id:nav-settings");
  await app.press("id:avatar-reset");
  await app.waitUntil(() => !app.shows("id:settings-avatar-image"));
  expect(app.storage()["profile.avatar"]).toBe(undefined);
  expect(app.shows("id:avatar-reset")).toBe(false);
});

test("the uploaded avatar is still there after a restart", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    storage: { "profile.avatar": `data:image/png;base64,${AVATAR_PNG}` },
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-settings");
  await app.waitFor("id:settings-avatar-image");
  await app.waitFor("id:avatar-reset");
});

test("sidebar right edge drags to resize, clamped to a min width", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:sidebar-resizer");
  const before = app.layout("id:nav")!.width;
  await app.drag("id:sidebar-resizer", { x: 100 });
  const wider = app.layout("id:nav")!.width;
  expect({ before, wider }).toEqual({ before, wider: before + 100 });
  await app.drag("id:sidebar-resizer", { x: -400 });
  // 最窄 200：减去两侧 12px 内边距和 1px 右边框
  expect(app.layout("id:nav")!.width).toBe(200 - 24 - 1);
});

test("agentd not running shows guidance", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({ [`GET ${B}/state`]: { error: "connection refused" } }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:agentd 未运行");
  await app.waitFor("id:retry");
});

test("blocked activity stays out of the feed", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-history");
  await app.press("id:history-mode-activity");
  await app.keyboard.press("ctrl+2");
  await app.keyboard.press("ctrl+1");
  await app.waitFor("id:activity-101");
  expect(app.shows("id:activity-102")).toBe(false);
});

test("a running task streams Claude output live into the chat", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-history");
  await app.press("id:history-mode-activity");
  await app.keyboard.press("ctrl+1");
  await app.press("id:activity-101");
  await app.waitFor("id:chat-input");
  await app.keyboard.press("ctrl+a");
  await app.keyboard.press("ctrl+b");
  await app.waitFor("id:chat-live");
  await app.keyboard.press("ctrl+c");
  await app.waitUntil(() => !app.shows("id:chat-live"));
  await app.waitFor("text:/正在看导出字段的来源/");
});

test("other tasks changing does not refetch this detail", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-history");
  await app.press("id:history-mode-activity");
  await app.keyboard.press("ctrl+1");
  await app.press("id:activity-101");
  await app.waitUntil(() =>
    app.requests().some((r) => r.url === `${B}/tasks/t1`),
  );
  const before = app.requests().filter((r) => r.url === `${B}/tasks/t1`).length;
  await app.keyboard.press("ctrl+3");
  await app.wait(50);
  expect(app.requests().filter((r) => r.url === `${B}/tasks/t1`).length).toBe(
    before,
  );
});

test("a new action on this task refreshes its detail", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-history");
  await app.press("id:history-mode-activity");
  await app.keyboard.press("ctrl+1");
  await app.press("id:activity-101");
  await app.waitUntil(() =>
    app.requests().some((r) => r.url === `${B}/tasks/t1`),
  );
  const before = app.requests().filter((r) => r.url === `${B}/tasks/t1`).length;
  await app.keyboard.press("ctrl+2");
  await app.waitUntil(
    () =>
      app.requests().filter((r) => r.url === `${B}/tasks/t1`).length > before,
  );
});

test("after reconnecting, a task left running locally is reconciled", async () => {
  const stale = { ...task, id: "t9", prompt: "残留的任务", status: "running" };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: {
        body: [],
      },
      [`GET ${B}/tasks/t9`]: {
        body: {
          task: { ...stale, status: "failed", error: "agentd 重启，任务中断" },
          actions: [],
          transcriptTotal: 0,
        },
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+4"); // 推一条 t9 running
  await app.waitFor("id:side-group-/w/fe-wt/feat-a");
  await app.keyboard.press("ctrl+5"); // 模拟断线重连
  await app.waitUntil(() => !app.shows("id:side-group-/w/fe-wt/feat-a"));
  expect(app.shows("id:sidebar-tasks")).toBe(false);
});

test("worktrees stay in the sidebar without tasks; closing the last chat keeps the row", async () => {
  const st = (path: string, branch: string) => ({
    path,
    repo: "fe",
    exists: true,
    branch,
    upstream: null,
    ahead: null,
    behind: null,
    dirty: 0,
    lastCommitAt: "2026-11-20T10:00:00.000Z",
    lastSubject: null,
  });
  const only = {
    ...task,
    id: "w1",
    prompt: "唯一的对话",
    status: "done",
    workspace: {
      path: "/w/fe-wt/feat-a",
      repo: "fe",
      repoPath: "/w/fe",
      branch: "feat/a",
      exists: true,
    },
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?sidebar=1`]: { body: [only] },
      [`GET ${B}/branches`]: {
        body: [
          st("/w/fe-wt/feat-a", "feat/a"),
          st("/w/fe-wt/idle", "feat/idle"),
        ],
      },
      [`GET ${B}/tasks/w1`]: {
        body: { task: only, actions: [], transcriptTotal: 0 },
      },
      [`POST ${B}/tasks/w1/dismiss`]: {
        body: { ...only, dismissedAt: "2026-11-26T10:00:00.000Z" },
      },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  // 一个对话都没有的 worktree 也有一行，点进去是在它里面开新对话
  await app.waitFor("id:side-group-/w/fe-wt/idle");
  expect(app.shows("text:feat/idle")).toBe(true);
  await app.press("id:side-group-/w/fe-wt/idle");
  await app.waitFor("id:new-chat");
  expect(app.shows("text:在 /w/fe-wt/idle 里开一个新的 claude")).toBe(true);
  // 关掉 worktree 里唯一的对话：行还在，留在它的新对话页
  await app.press("id:side-group-/w/fe-wt/feat-a");
  await app.waitFor("id:wt-tab-close-w1");
  await app.press("id:wt-tab-close-w1");
  await app.waitFor("text:在 /w/fe-wt/feat-a 里开一个新的 claude");
  expect(app.shows("id:side-group-/w/fe-wt/feat-a")).toBe(true);
});

test("opening a conversation expands its project and scrolls its worktree into view", async () => {
  const at = (i: number) => new Date(Date.UTC(2026, 10, 20, 10, 60 - i)).toISOString();
  const wt = (i: number) => ({
    ...task,
    id: `w${i}`,
    prompt: `对话 ${i}`,
    summary: null,
    createdAt: at(i),
    workspace: {
      path: `/w/fe-wt/b${i}`,
      repo: "fe",
      repoPath: "/w/fe",
      branch: `b${i}`,
      exists: true,
    },
  });
  const all = Array.from({ length: 40 }, (_, i) => wt(i));
  // 已从侧边栏移除的旧对话：只有任务历史里有，它的 worktree 还在
  const old = { ...wt(38), id: "old", prompt: "旧对话", dismissedAt: at(0) };
  // 没有对应行的对话：侧边栏不动
  const bare = { ...task, id: "bare", prompt: "没有 worktree", summary: null };
  const details = Object.fromEntries(
    [...all, old, bare].map((t) => [
      `GET ${B}/tasks/${t.id}`,
      { body: { task: t, actions: [], transcriptTotal: 0 } },
    ]),
  );
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...details,
      [`GET ${B}/tasks?sidebar=1`]: { body: all },
      [`GET ${B}/tasks?q=*`]: { body: [all[39], old, bare] },
      [`GET ${B}/tasks?limit=*`]: { body: [all[39], old, bare] },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  const row = (i: number) => `id:side-group-/w/fe-wt/b${i}`;
  const inView = (i: number) => {
    if (!app.shows(row(i))) return false;
    const box = app.layout("id:sidebar-tasks")!;
    const r = app.layout(row(i))!;
    return r.y >= box.y && r.y + r.height <= box.y + box.height + 1;
  };
  const openFromHistory = async (id: string, text: string) => {
    await app.press("id:nav-history");
    await app.waitFor("id:history-search");
    if (!app.shows(`id:history-task-${id}`)) await app.type("id:history-search", text);
    await app.waitFor(`id:history-task-${id}`);
    await app.press(`id:history-task-${id}`);
  };
  await app.waitFor(row(0));
  expect(inView(39)).toBe(false);
  // 项目折叠着：展开，并把最底下那一行滚出来
  await app.press("id:side-repo-fe");
  await app.waitUntil(() => !app.shows(row(0)));
  await openFromHistory("w39", "对话");
  await app.waitUntil(() => inView(39));
  // 定位只做一次：之后自己滚走、折叠都不会被拽回来
  await app.scroll("id:sidebar-tasks", -5000);
  await app.waitUntil(() => inView(0));
  expect(inView(39)).toBe(false);
  await app.press("id:side-repo-fe");
  await app.waitUntil(() => !app.shows(row(0)));
  // 已移除的旧对话也能认出它的 worktree
  await openFromHistory("old", "对话");
  await app.waitUntil(() => inView(38));
  // 没有对应行：折叠着的项目保持折叠
  await app.press("id:side-repo-fe");
  await app.waitUntil(() => !app.shows(row(38)));
  await openFromHistory("bare", "对话");
  await app.waitFor("id:chat-input");
  expect(app.shows(row(38))).toBe(false);
});

test("a worktree being removed shows 删除中 until it is gone", async () => {
  const idle = {
    path: "/w/fe-wt/idle",
    repo: "fe",
    exists: true,
    branch: "feat/idle",
    upstream: null,
    ahead: null,
    behind: null,
    dirty: 0,
    lastCommitAt: null,
    lastSubject: null,
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/branches`]: { body: [idle] },
      // 删大目录要一会儿
      [`POST ${B}/worktrees/remove`]: { body: [], delay: 800 },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  app.onDialog(() => "删除");
  await app.waitFor("id:side-group-/w/fe-wt/idle");
  await app.rightClick("id:side-group-/w/fe-wt/idle");
  await app.chooseMenuItem("删除 worktree");
  await app.waitFor("id:side-removing-/w/fe-wt/idle");
  expect(app.shows("text:删除中…")).toBe(true);
  // 删除中再右键不弹菜单，免得重复删
  await app.rightClick("id:side-group-/w/fe-wt/idle");
  expect(app.menu()).toBeNull();
  await app.waitUntil(() => !app.shows("id:side-group-/w/fe-wt/idle"));
});

test("a project can be removed from the sidebar and put back from settings", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/branches`]: {
        body: [
          {
            path: "/w/fe-wt/idle",
            repo: "fe",
            exists: true,
            branch: "feat/idle",
            upstream: null,
            ahead: null,
            behind: null,
            dirty: 0,
            lastCommitAt: null,
            lastSubject: null,
          },
        ],
      },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:side-repo-fe");
  // 右键项目行：只从侧边栏移除，不碰 config 和磁盘
  await app.rightClick("id:side-repo-fe");
  expect(app.menu()?.map((m) => m.label)).toEqual(["从侧边栏移除"]);
  await app.chooseMenuItem("从侧边栏移除");
  await app.waitUntil(() => !app.shows("id:side-group-/w/fe-wt/idle"));
  expect(app.shows("id:side-repo-fe")).toBe(false);
  // 设置页能放回来
  await app.press("id:nav-settings");
  await app.waitFor("id:hidden-repos");
  await app.press("id:unhide-repo-fe");
  await app.waitFor("id:side-group-/w/fe-wt/idle");
  expect(app.shows("id:hidden-repos")).toBe(false);
});

test("a new worktree row keeps its title and time as its task goes queued → running → done", async () => {
  // 已有两个旧 worktree：新开的那个最新，会插到它们前面
  const old = (id: string, b: string) => ({
    ...task,
    id,
    prompt: id,
    status: "done",
    createdAt: "2026-11-20T10:00:00.000Z",
    workspace: {
      path: `/w/fe-wt/${b}`,
      repo: "fe",
      repoPath: "/w/fe",
      branch: b,
      exists: true,
    },
  });
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?sidebar=1`]: {
        body: [old("o1", "old-1"), old("o2", "old-2")],
      },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:side-group-/w/fe-wt/old-1");
  // shows 只看 JS 侧的树；原生侧丢了节点时 layout 为 null，所以按 layout 判
  const laidOut = (s: string) =>
    app.layout(s) !== null && app.layout(s)!.width > 0;
  await app.keyboard.press("ctrl+q"); // 排队
  await app.waitUntil(() => laidOut("id:side-status-/w/fe-wt/feat-a"));
  // 派完活会直接打开这条任务：这一行是选中态
  await app.press("id:side-group-/w/fe-wt/feat-a");
  await app.keyboard.press("ctrl+g"); // git 状态晚到（在悬停卡片里）
  await app.hover("id:side-group-/w/fe-wt/feat-a");
  await app.waitUntil(() => laidOut("id:side-branch-/w/fe-wt/feat-a"));
  expect(laidOut("id:side-title-/w/fe-wt/feat-a")).toBe(true);
  // 顶部页签的标题也不能在状态切换时丢掉
  await app.waitUntil(() => laidOut("id:wt-tab-title-t9"));
  await app.keyboard.press("ctrl+4"); // 在跑
  await app.waitUntil(() => laidOut("id:side-status-/w/fe-wt/feat-a-spin"));
  await app.waitUntil(() => laidOut("id:wt-tab-status-t9-spin"));
  expect(laidOut("id:side-title-/w/fe-wt/feat-a")).toBe(true);
  expect(laidOut("id:wt-tab-title-t9")).toBe(true);
  await app.keyboard.press("ctrl+e"); // 做完
  await app.waitUntil(() => laidOut("id:side-status-/w/fe-wt/feat-a"));
  await app.waitUntil(() => laidOut("id:wt-tab-status-t9"));
  expect(laidOut("id:side-title-/w/fe-wt/feat-a")).toBe(true);
  expect(laidOut("id:wt-tab-title-t9")).toBe(true);
});

test("sidebar groups tasks by worktree, shows branch status, leaves out tasks with no worktree, and removes on request", async () => {
  const ws = {
    path: "/w/fe-wt/feat-a",
    repo: "fe",
    repoPath: "/w/fe",
    branch: "feat/a",
    exists: true,
  };
  const wb = {
    path: "/w/fe-wt/feat-b",
    repo: "fe",
    repoPath: "/w/fe",
    branch: "feat/b",
    exists: true,
  };
  const side = [
    {
      ...task,
      id: "a1",
      prompt: "修导出字段",
      status: "done",
      workspace: ws,
      createdAt: "2026-11-26T09:00:00.000Z",
    },
    {
      ...task,
      id: "a2",
      prompt: "跑着的需求",
      status: "running",
      workspace: ws,
      createdAt: "2026-11-26T11:00:00.000Z",
    },
    { ...task, id: "b1", prompt: "查权限", status: "failed", workspace: wb },
    ...Array.from({ length: 5 }, (_, i) => ({
      ...task,
      id: `b${i + 2}`,
      prompt: `问 ${i + 2}`,
      workspace: wb,
      createdAt: `2026-11-2${i}T10:00:00.000Z`,
    })),
    {
      ...task,
      id: "o1",
      prompt: "Slack 上的问答",
      status: "done",
      workspace: null,
    },
  ];
  const st = (path: string, o: Record<string, unknown>) => ({
    path,
    exists: true,
    branch: null,
    upstream: null,
    ahead: null,
    behind: null,
    dirty: 0,
    lastCommitAt: null,
    lastSubject: null,
    ...o,
  });
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?sidebar=1`]: { body: side },
      [`GET ${B}/branches`]: {
        body: [
          st(ws.path, {
            branch: "feat/a2",
            upstream: "origin/feat/a",
            ahead: 2,
            behind: 1,
            dirty: 3,
            mr: {
              iid: 1418,
              state: "merged",
              draft: false,
              title: "fix",
              url: "https://gitlab/x/-/merge_requests/1418",
              targetBranch: "master",
              hasConflicts: false,
            },
          }),
          st(wb.path, { branch: "feat/b", mr: null }),
        ],
      },
      [`POST ${B}/tasks/a1/dismiss`]: {
        body: { ...side[0], dismissedAt: "2026-11-27T00:00:00.000Z" },
      },
      [`POST ${B}/tasks/b1/dismiss`]: {
        status: 409,
        body: { error: "任务还在跑，先 Esc 打断再移除" },
      },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:side-group-/w/fe-wt/feat-a");
  // 标题以实际分支为准；行内不平铺 git 状态，有未提交改动只标「✎ 个数」
  expect(app.shows("text:feat/a2")).toBe(true);
  expect(app.shows("text:3 个改动")).toBe(false);
  expect(app.shows("text:2 个任务")).toBe(false);
  expect(app.shows("id:side-attention-/w/fe-wt/feat-a")).toBe(true);
  expect(app.shows("text:3")).toBe(true);
  // 悬停看细节：MR 状态排在 git 状态前面
  await app.hover("id:side-group-/w/fe-wt/feat-a");
  await app.waitFor("id:side-detail-/w/fe-wt/feat-a");
  // 悬停卡片第一行用文字讲清行内的任务状态图标是什么
  expect(app.shows("id:side-detail-status-/w/fe-wt/feat-a")).toBe(true);
  for (const t of [
    "3 个改动",
    "↑2 待推",
    "↓1 落后",
    "!1418 已合并",
    "2 个任务",
  ])
    expect(app.shows(`text:${t}`)).toBe(true);
  expect(app.layout("id:side-mr-/w/fe-wt/feat-a")!.width).toBeGreaterThan(0);
  // 没有 MR 的不占位
  await app.hover("id:side-group-/w/fe-wt/feat-b");
  await app.waitFor("id:side-detail-/w/fe-wt/feat-b");
  expect(app.shows("text:未推送")).toBe(true);
  expect(app.shows("text:6 个任务")).toBe(true);
  expect(app.shows("id:side-mr-/w/fe-wt/feat-b")).toBe(false);
  // 行首图标：合并了是合并图标，没有 MR 是普通分支图标
  expect(app.shows("id:side-mr-icon-/w/fe-wt/feat-a-git-merge")).toBe(true);
  expect(app.shows("id:side-mr-icon-/w/fe-wt/feat-b-git-branch")).toBe(true);
  // 没有 worktree 的不进侧边栏；任务不在树里展开，只显示个数
  expect(app.shows("id:side-group-other")).toBe(false);
  expect(app.shows("text:修导出字段")).toBe(false);
  // worktree 挂在项目目录下，项目可以折叠
  expect(app.shows("id:side-repo-fe")).toBe(true);
  await app.press("id:side-repo-fe");
  await app.waitUntil(() => !app.shows("id:side-group-/w/fe-wt/feat-a"));
  await app.press("id:side-repo-fe");
  await app.waitFor("id:side-group-/w/fe-wt/feat-a");
  // 点 worktree 打开在跑的那条，同一 worktree 的任务排成页签
  await app.press("id:side-group-/w/fe-wt/feat-a");
  await app.waitFor("id:wt-tab-a2");
  expect(app.shows("id:wt-tab-a1")).toBe(true);
  expect(app.shows("id:wt-tab-b1")).toBe(false);
  expect(app.shows("text:跑着的需求")).toBe(true);
  // 在跑的转圈，了结了的是符号：一眼分得清在跑还是卡住
  expect(app.shows("id:wt-tab-status-a2-spin")).toBe(true);
  expect(app.shows("id:wt-tab-status-a1")).toBe(true);
  expect(app.shows("id:wt-tab-status-a1-spin")).toBe(false);
  expect(app.shows("id:side-status-/w/fe-wt/feat-a-spin")).toBe(true);
  expect(app.shows("id:side-status-/w/fe-wt/feat-b-spin")).toBe(false);
  // 在跑的不能移除
  expect(app.shows("id:wt-tab-close-a2")).toBe(false);
  await app.press("id:wt-tab-a1");
  await app.waitFor("id:wt-tab-close-a1");
  await app.press("id:wt-tab-close-a1");
  await app.waitUntil(() => !app.shows("id:wt-tab-a1"));
  // 关掉正在看的，跳到剩下的那条
  await app.waitFor("id:wt-tab-a2");
  await app.hover("id:side-group-/w/fe-wt/feat-a");
  await app.waitFor("id:side-detail-/w/fe-wt/feat-a");
  expect(app.shows("id:side-group-count-/w/fe-wt/feat-a")).toBe(false);
  await app.press("id:side-group-/w/fe-wt/feat-b");
  await app.waitFor("id:wt-tab-close-b1");
  expect(app.shows("id:wt-tab-b6")).toBe(true);
  await app.press("id:wt-tab-close-b1");
  await app.waitFor("text:任务还在跑，先 Esc 打断再移除");
  // 「＋」在这个 worktree 里开新对话：起草时页签栏多一个「新对话」，✕ 收回
  await app.press("id:wt-tab-new");
  await app.chooseMenuItem("新对话");
  await app.waitFor("id:wt-tab-draft");
  // 原来那条的页签标题不能丢；点它回到原来的对话
  const laidOut = (s: string) =>
    app.layout(s) !== null && app.layout(s)!.width > 0;
  await app.wait(100);
  expect(laidOut("id:wt-tab-title-b1")).toBe(true);
  await app.press("id:wt-tab-b1");
  await app.waitFor("id:chat-input");
  expect(laidOut("id:wt-tab-title-b1")).toBe(true);
  // 切回别的页签草稿页签不消失，敲过的字也还在
  expect(app.shows("id:wt-tab-draft")).toBe(true);
  expect(app.shows("id:new-chat-input")).toBe(false);
  await app.press("id:wt-tab-draft");
  await app.waitFor("id:new-chat-input");
  await app.type("id:new-chat-input", "先记一笔");
  await app.press("id:wt-tab-b6");
  await app.waitFor("id:wt-tab-title-b6");
  await app.wait(100);
  expect(app.shows("id:wt-tab-draft")).toBe(true);
  await app.press("id:wt-tab-draft");
  await app.waitUntil(() => app.value("id:new-chat-input") === "先记一笔");
  await app.press("id:wt-tab-draft-close");
  await app.waitUntil(() => !app.shows("id:wt-tab-draft"));
  // ⌘T 也能开
  await app.press("id:wt-tab-new");
  await app.chooseMenuItem("新对话");
  await app.waitFor("id:wt-tab-draft");
  await app.press("id:new-chat-cancel");
  await app.waitUntil(() => !app.shows("id:wt-tab-draft"));
  await app.keyboard.press("mod+t");
  // 新对话一打开光标就在输入框里：不点直接敲键就进去
  await app.waitFor("id:new-chat-input");
  await app.keyboard.press("x");
  await app.waitUntil(() => app.value("id:new-chat-input") === "x");
  await app.keyboard.press("backspace");
  await app.waitUntil(() => app.value("id:new-chat-input") === "");
  await app.type("id:new-chat-input", "接着把导出补上");
  await app.press("id:new-chat-send");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url === `${B}/tasks`),
  );
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/tasks`)!;
  expect(taskBody(post.body)).toEqual({
    prompt: "接着把导出补上",
    workspace: { path: "/w/fe-wt/feat-b" },
  });
});

const runningT1 = () => ({
  ...withTerminal(true),
  [`GET ${B}/tasks/t1`]: {
    body: {
      ...detail,
      task: { ...task, status: "running" },
      terminal: { alive: true },
    },
  },
  [`GET ${B}/terminals?task=t1`]: { body: [shellT1] },
  [`POST ${B}/tasks/t1/message`]: { body: { ok: true } },
  [`POST ${B}/tasks/t1/interrupt`]: { body: { ok: true, result: "interrupted" } },
});

for (const queuedFor of ["compacting", "limit", "same_object", "paused", "asleep"])
  test(`还没开跑（${queuedFor}）时按 Esc 也能停：确认后才停`, async () => {
    const app = await open("../AppHarness.tsx", {
      network: routes({
        ...runningT1(),
        [`GET ${B}/tasks/t1`]: {
          body: {
            ...detail,
            task: { ...task, status: "queued", queuedFor, resumePrompt: "再出几版" },
            terminal: { alive: false },
          },
        },
      }),
      width: 1200,
      height: 800,
    });
    await openT1(app);
    await app.waitFor("id:chat-preparing");
    const stops = () =>
      app.requests().filter((r) => r.method === "POST" && r.url === `${B}/tasks/t1/interrupt`).length;
    let answer = "继续等";
    app.onDialog(() => answer);
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.dialogs().length === 1);
    expect(app.dialogs()[0].buttons).toEqual(["继续等", "停止"]);
    await app.wait(100);
    expect(stops()).toBe(0);
    answer = "停止";
    await app.keyboard.press("escape");
    await app.waitUntil(() => stops() === 1);
  });

test("停下后没送到的话还看得到，不再说在排队；Esc 不再问", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...runningT1(),
      [`GET ${B}/tasks/t1`]: {
        body: {
          ...detail,
          task: { ...task, status: "cancelled", error: "已取消", resumePrompt: "再出几版" },
          terminal: { alive: false },
        },
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("text:再出几版");
  await app.waitUntil(() => app.texts().some((t) => t.includes("已停下，这句还没发给它")));
  await app.keyboard.press("escape");
  await app.wait(100);
  expect(app.dialogs().length).toBe(0);
});

test("Esc while it runs asks first, and only interrupts claude once confirmed", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(runningT1()),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-working");
  // 打断和终端画面都不摆按钮
  expect(app.shows("id:chat-interrupt")).toBe(false);
  expect(app.shows("id:chat-show-terminal")).toBe(false);
  expect(app.shows("id:chat-attach")).toBe(false);
  const sent = () =>
    app
      .requests()
      .filter((r) => r.method === "POST" && r.url === `${B}/tasks/t1/interrupt`);
  let answer = "继续干活";
  app.onDialog(() => answer);
  // 光标在输入框里也认
  await app.type("id:chat-input", "半句话");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.dialogs().length === 1);
  expect(app.dialogs()[0].buttons).toEqual(["继续干活", "打断"]);
  await app.wait(100);
  expect(sent().length).toBe(0);
  answer = "打断";
  await app.keyboard.press("escape");
  await app.waitUntil(() => sent().length === 1);
  expect(app.dialogs().length).toBe(2);
  expect(app.value("id:chat-input")).toBe("半句话");
});

test("在等后台时按 Esc：问的是停止等待，确认后停后台，不往终端发 Esc；没停成要说出来", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...runningT1(),
      [`GET ${B}/tasks/t1`]: {
        body: {
          ...detail,
          task: { ...task, status: "running", waitingBackground: "截图 等 2 项" },
          terminal: { alive: true },
        },
      },
      [`POST ${B}/tasks/t1/background/stop`]: { status: 409, body: { error: "有 1 个后台进程没停掉" } },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-working");
  const posts = (path: string) =>
    app.requests().filter((r) => r.method === "POST" && r.url === `${B}/tasks/t1/${path}`).length;
  let answer = "继续等";
  app.onDialog(() => answer);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.dialogs().length === 1);
  expect(app.dialogs()[0].buttons).toEqual(["继续等", "停止"]);
  await app.wait(100);
  expect(posts("background/stop")).toBe(0);
  answer = "停止";
  await app.keyboard.press("escape");
  await app.waitUntil(() => posts("background/stop") === 1);
  await app.waitUntil(() => app.texts().some((t) => t.includes("没有停成") && t.includes("有 1 个后台进程没停掉")));
  expect(posts("interrupt")).toBe(0);
});

test("Esc does not ask to interrupt when nothing runs or the conversation is hidden behind a shell", async () => {
  const idle = await open("../AppHarness.tsx", {
    network: routes(withTerminal(true)),
    width: 1200,
    height: 800,
  });
  await openT1(idle);
  await idle.waitFor("id:chat-input");
  await idle.keyboard.press("escape");
  await idle.wait(100);
  expect(idle.dialogs().length).toBe(0);

  const app = await open("../AppHarness.tsx", {
    network: routes(runningT1()),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-working");
  await app.press("id:wt-shell-sh-1");
  await terminalLive(app);
  await app.keyboard.press("escape");
  await app.wait(100);
  expect(app.dialogs().length).toBe(0);
});

test("while it runs, Esc on an open image preview closes the preview instead of asking to interrupt", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(runningT1()),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-working");
  await app.dropFiles("id:chat-list", [
    new URL("../../../docs/intro/images/01-today.png", import.meta.url).href,
  ]);
  await app.press("id:chat-files-preview-01-today.png");
  await app.waitFor("id:chat-files-dialog");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:chat-files-dialog"));
  expect(app.dialogs().length).toBe(0);
});

test("the conversation takes files dropped anywhere on it, and pasted ones", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(withTerminal(true)),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-input");
  await app.dropFiles("id:chat-list", ["file:///Users/me/a.log"]);
  await app.waitFor("text:a.log");
  await app.paste("id:chat-input", { uris: ["file:///Users/me/b.log"] });
  await app.waitFor("text:b.log");
  expect(app.enabled("id:chat-send")).toBe(true);
});

test("a decision can be turned into a timed todo; without a time in its context the time must be picked", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+6");
  await app.press("id:today-decision-d1");
  await app.waitFor("id:decision-remind-toggle-d1");
  expect(app.shows("id:decision-remind-d1")).toBe(false);
  await app.press("id:decision-remind-toggle-d1");
  await app.waitFor("id:decision-remind-d1");
  // 标题默认是问题；「周五」相对卡片创建那天（11/26）已经过去，不预填，要自己选
  expect(app.value("id:decision-remind-title-d1")).toBe("要不要答应周五上线？");
  await app.waitFor("text:选提醒时间");
  await app.waitFor("text:/选个时间/");
  expect(app.enabled("id:decision-remind-add-d1")).toBe(false);
  await app.press("id:decision-remind-toggle-d1");
  await app.waitUntil(() => !app.shows("id:decision-remind-d1"));
});

test("dev decisions, blocked or not, can be turned into a timed todo too", async () => {
  for (const id of ["d2", "d3", "d4"]) {
    const app = await open("../AppHarness.tsx", {
      network: routes(),
      width: 1200,
      height: 800,
    });
    await app.keyboard.press(id === "d2" ? "ctrl+0" : id === "d3" ? "ctrl+d" : "ctrl+u");
    await app.press(`id:today-decision-${id}`);
    await app.press(`id:decision-remind-toggle-${id}`);
    await app.waitFor(`id:decision-remind-${id}`);
    expect(app.shows(`id:decision-remind-at-${id}`)).toBe(true);
  }
});

test("a timed todo added from a blocked dev decision is posted, and both leave 待你处理 until the time comes", async () => {
  const at = new Date(Date.now() + 2 * 86400_000);
  const day = `${at.getFullYear()}-${at.getMonth() + 1}-${at.getDate()}`;
  const d = {
    id: "d8", taskId: "t1", source: "slack", from: "阿哲", question: `等 ${day} 接口登记后再看`,
    context: "", suggestion: "方案：2099-01-01 上线", replyTarget: null, status: "pending", answer: null,
    createdAt: new Date().toISOString(), answeredAt: null,
    workspace: { path: "/w/fe-wt/feat-a", repoPath: "/w/fe", branch: "feat/a", exists: true },
    openQuestions: [{ question: "接口从哪拿？", options: [], blocking: true }],
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/decisions*`]: { body: [d] },
      [`POST ${B}/todos`]: { status: 201, body: {
        id: "td8", taskId: "t1", source: "slack", from: "阿哲", title: d.question, detail: null, link: null, due: null,
        remindAt: at.toISOString(), remindedAt: null, replyTarget: null, status: "open", createdAt: d.createdAt, doneAt: null,
      } },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:today-decision-d8");
  await app.press("id:decision-remind-toggle-d8");
  await app.press("id:decision-remind-add-d8");
  // 到点前卡片和待办都收起来，待办在「以后的待办」里能找到
  await app.waitFor("id:today-later");
  await app.waitUntil(() => !app.shows("id:today-decision-d8"));
  expect(app.shows("id:today-handle")).toBe(false);
  await app.press("id:today-later");
  await app.waitFor("id:todo-remind-td8");
  const body = JSON.parse(app.requests().find((r) => r.method === "POST")!.body as string);
  expect(body.decisionId).toBe("d8");
  expect(new Date(body.remindAt).getDate()).toBe(at.getDate());
});

test("a decision shows up with its count, and send posts the edited reply", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d1`]: { body: { id: "d1", status: "answered" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+6");
  await app.waitFor("text:待你处理");
  await app.press("id:today-decision-d1");
  await app.waitFor("text:要不要答应周五上线？");
  await app.waitFor("text:/产品在私信里问能否周五上线/");
  // 草稿直接就是输入框，不用先切「编辑原文」
  await app.waitFor("id:decision-text-d1");
  expect(app.shows("id:decision-preview-d1-mode")).toBe(false);
  await app.press("id:decision-preview-d1-copy");
  await app.waitFor("text:已复制");
  expect(app.clipboard()).toBe("收到，我确认下排期后回复你");
  expect(app.value("id:decision-text-d1")).toBe("收到，我确认下排期后回复你");
  await app.clear("id:decision-text-d1");
  await app.type("id:decision-text-d1", "周五不行，下周二可以");
  await app.press("id:decision-send-d1");
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => r.method === "POST" && r.url === `${B}/decisions/d1`),
  );
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/decisions/d1`)!;
  expect(JSON.parse(post.body as string)).toEqual({
    action: "send",
    text: "周五不行，下周二可以",
  });
});

test("Meegle 评论的卡片：显示谁评论的，能把改过的回复发到评论区", async () => {
  const card = {
    id: "dm1", taskId: "tm", source: "meegle", question: "后台时间能不能提前？", context: "多比在评论里问", suggestion: "可以，周三给", replyTarget: null,
    commentTarget: { workItemId: "1234567", url: "https://m.example/story/detail/1234567", at: 0, to: [{ userKey: "1", name: "多比", email: "" }] },
    workspace: null, openQuestions: [], status: "pending", from: "多比", answer: null, createdAt: "2026-12-31T02:00:00.000Z", answeredAt: null,
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/decisions*`]: { body: [card] },
      [`POST ${B}/decisions/dm1`]: { body: { ...card, status: "answered" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+6");
  await app.press("id:today-decision-dm1");
  await app.waitFor("text:发到 Meegle 评论区");
  await app.waitFor("text:原消息");
  await app.waitFor("text:多比");
  await app.press("id:decision-send-dm1");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url === `${B}/decisions/dm1`));
  const post = app.requests().find((r) => r.method === "POST" && r.url === `${B}/decisions/dm1`)!;
  expect(JSON.parse(post.body as string)).toEqual({ action: "send", text: "可以，周三给" });
});

test("instruct and dismiss send the right action", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d1`]: { body: { id: "d1", status: "answered" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+6");
  await app.press("id:today-decision-d1");
  await app.clear("id:decision-text-d1");
  await app.type("id:decision-text-d1", "按 master 回答");
  await app.press("id:decision-instruct-d1");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST"));
  expect(
    JSON.parse(app.requests().find((r) => r.method === "POST")!.body as string),
  ).toEqual({ action: "instruct", text: "按 master 回答" });
  // 交代完不消失：它还在按指示做，今日页一直留着这条，仍展开着、显示你给的指示
  await app.waitFor("id:today-following-d1");
  // 在做就是转圈，和别的行一样；任务推送还没到也不能闪成「等你确认」
  await app.waitFor("id:following-busy-d1-spin");
  expect(app.shows("id:following-busy-d1-asking")).toBe(false);
  expect(app.shows("id:today-decision-d1")).toBe(false);
  await app.waitFor("text:按 master 回答");
  await app.press("id:today-following-d1");
  expect(app.shows("text:按 master 回答")).toBe(false);
});

test("a decision takes dropped and pasted files and hands their paths over with the instruction", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d1`]: { body: { id: "d1", status: "answered" } },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+6");
  await app.press("id:today-decision-d1");
  await app.waitFor("id:decision-text-d1");
  await app.dropFiles("id:decision-text-d1", ["file:///Users/me/a.log"]);
  await app.waitFor("text:a.log");
  await app.paste("id:decision-text-d1", { uris: ["file:///Users/me/b.log"] });
  await app.waitFor("text:b.log");
  // 本机路径发到 Slack 没意义：有附件时不能直接发回复，移除后恢复
  expect(app.enabled("id:decision-send-d1")).toBe(false);
  await app.waitFor("id:decision-files-hint-d1");
  await app.press("id:decision-files-d1-remove-b.log");
  await app.press("id:decision-files-d1-remove-a.log");
  expect(app.enabled("id:decision-send-d1")).toBe(true);
  expect(app.shows("id:decision-files-hint-d1")).toBe(false);
  // 只给附件不写字也能交代
  await app.clear("id:decision-text-d1");
  expect(app.enabled("id:decision-instruct-d1")).toBe(false);
  await app.dropFiles("id:decision-text-d1", ["file:///Users/me/a.log"]);
  await app.waitFor("text:a.log");
  await app.type("id:decision-text-d1", "看这个日志");
  await app.press("id:decision-instruct-d1");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST"));
  expect(
    JSON.parse(app.requests().find((r) => r.method === "POST")!.body as string),
  ).toEqual({
    action: "instruct",
    text: "看这个日志\n\n附件（本机文件，按路径读取）：\n- /Users/me/a.log",
  });
});

test("files dropped on a decision card inside the chat stay on the card, not the chat input", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`POST ${B}/decisions/d1`]: { body: { id: "d1", status: "answered" } },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-input");
  await app.keyboard.press("ctrl+6");
  await app.waitFor("id:chat-decision-d1");
  await app.dropFiles("id:decision-text-d1", ["file:///Users/me/a.log"]);
  await app.waitFor("id:decision-files-d1");
  expect(app.shows("id:chat-files")).toBe(false);
  await app.clear("id:decision-text-d1");
  await app.press("id:decision-instruct-d1");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url === `${B}/decisions/d1`));
  expect(
    JSON.parse(app.requests().find((r) => r.url === `${B}/decisions/d1`)!.body as string),
  ).toEqual({ action: "instruct", text: "附件（本机文件，按路径读取）：\n- /Users/me/a.log" });
});

test("develop carries the files dropped on a dev decision", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d2`]: { body: { id: "d2", status: "answered" } },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+0");
  await app.press("id:today-decision-d2");
  await app.waitFor("id:decision-text-d2");
  await app.dropFiles("id:decision-text-d2", ["file:///Users/me/spec.pdf"]);
  await app.waitFor("text:spec.pdf");
  await app.press("id:decision-develop-d2");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST"));
  const body = JSON.parse(app.requests().find((r) => r.method === "POST")!.body as string);
  expect(body.action).toBe("develop");
  expect(body.text).toContain("附件（本机文件，按路径读取）：\n- /Users/me/spec.pdf");
});

test("a dev decision shows the worktree and confirms with develop", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d2`]: { body: { id: "d2", status: "answered" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+0");
  await app.press("id:today-decision-d2");
  await app.waitFor("text:/shop-admin-wt\\/m-1-shop-onboarding/");
  await app.waitFor(
    "text:它提议在已有 worktree 开发：/w/shop-admin-wt/m-1-shop-onboarding",
  );
  expect(app.shows("id:decision-send-d2")).toBe(false);
  await app.clear("id:decision-text-d2");
  await app.type("id:decision-text-d2", "只改 zh-CN 的 locale");
  await app.press("id:decision-develop-d2");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST"));
  expect(
    JSON.parse(app.requests().find((r) => r.method === "POST")!.body as string),
  ).toEqual({ action: "develop", text: "只改 zh-CN 的 locale" });
});

test("confirming a dev decision stays locked after collapsing and reopening the card", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d2`]: { status: 409, body: { error: "建 worktree 失败" }, delay: 2500 },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+0");
  await app.press("id:today-decision-d2");
  await app.press("id:decision-develop-d2");
  await app.waitFor("text:正在开工…");
  // 收起再展开，卡片重建了也还是处理中
  await app.press("id:today-decision-d2");
  await app.waitUntil(() => !app.shows("id:decision-develop-d2"));
  await app.press("id:today-decision-d2");
  await app.waitFor("text:正在开工…");
  for (const b of ["develop", "instruct", "dismiss"])
    expect(app.enabled(`id:decision-${b}-d2`)).toBe(false);
  expect(app.requests().filter((r) => r.method === "POST")).toHaveLength(1);
  // 失败了说明原因，并且可以再点
  await app.waitFor("text:建 worktree 失败", { timeout: 5000 });
  expect(app.enabled("id:decision-develop-d2")).toBe(true);
});

test("a dev decision with open questions must answer them all before develop", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d3`]: { body: { id: "d3", status: "answered" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+d");
  await app.press("id:today-decision-d3");
  await app.waitFor("text:1. 跟进表单的拖拽排序要不要一起改？");
  await app.waitFor("text:还有 2 个问题没回答");
  // 没答完时提示答案填在哪，免得写进正文再点「作为指示」以为开工了
  await app.waitFor("id:decision-unanswered-hint-d3");
  await app.press("id:decision-open-d3-0-opt-0");
  await app.waitFor("text:还有 1 个问题没回答");
  // 没答完按钮是禁用的，按不下去
  await expect(app.press("id:decision-develop-d3")).rejects.toThrow("disabled");
  expect(app.requests().some((r) => r.method === "POST")).toBe(false);
  await app.type("id:decision-open-d3-1", "固定在最后");
  await app.waitFor("text:确认在这里开发");
  expect(app.shows("id:decision-unanswered-hint-d3")).toBe(false);
  await app.press("id:decision-develop-d3");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST"));
  expect(
    JSON.parse(app.requests().find((r) => r.method === "POST")!.body as string),
  ).toEqual({
    action: "develop",
    text: "改拖拽排序传 sort_val",
    openAnswers: ["一起改（推荐）", "固定在最后"],
  });
});

test("picking an option fills the input so it can be edited before develop", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d3`]: { body: { id: "d3", status: "answered" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+d");
  await app.press("id:today-decision-d3");
  await app.press("id:decision-open-d3-0-opt-0");
  await app.waitUntil(() => app.value("id:decision-open-d3-0") === "一起改（推荐）");
  // 换一个选项，输入框跟着换
  await app.press("id:decision-open-d3-0-opt-1");
  await app.waitUntil(() => app.value("id:decision-open-d3-0") === "只改关闭原因页");
  // 接着选项往后写，提交的是改过的内容
  await app.type("id:decision-open-d3-0", "，表单下期再说");
  expect(app.value("id:decision-open-d3-0")).toBe("只改关闭原因页，表单下期再说");
  await app.type("id:decision-open-d3-1", "固定在最后");
  await app.press("id:decision-develop-d3");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST"));
  expect(
    JSON.parse(app.requests().find((r) => r.method === "POST")!.body as string).openAnswers,
  ).toEqual(["只改关闭原因页，表单下期再说", "固定在最后"]);
});

test("a dev decision question can be handed back to ask the sender first", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d3`]: { body: { id: "d3", status: "answered" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+d");
  await app.press("id:today-decision-d3");
  await app.waitFor("text:还有 2 个问题没回答");
  await app.press("id:decision-open-d3-0-ask");
  // 选了「先问小森」：不能确认开发，也不再给「作为指示」，主按钮变成去问
  await app.waitFor("text:去问小森，回了再提方案");
  await app.waitFor("id:decision-ask-hint-d3");
  expect(app.shows("id:decision-develop-d3")).toBe(false);
  expect(app.shows("id:decision-instruct-d3")).toBe(false);
  expect(app.shows("id:decision-open-d3-0")).toBe(false);
  await app.press("id:decision-ask-d3");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST"));
  const body = JSON.parse(app.requests().find((r) => r.method === "POST")!.body as string);
  expect(body.action).toBe("instruct");
  expect(body.text).toContain("先别开工");
  expect(body.text).toContain("- 跟进表单的拖拽排序要不要一起改？（候选：一起改（推荐） / 只改关闭原因页）");
  expect(body.text).toContain("wait_for_reply");
  expect(body.text).toContain("- 「其他」放在哪？");
});

test("instruct on a dev decision carries the question answers instead of dropping them", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d3`]: { body: { id: "d3", status: "answered" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+d");
  await app.press("id:today-decision-d3");
  await app.waitFor("text:还有 2 个问题没回答");
  await app.type("id:decision-open-d3-0", "问下小森");
  await app.press("id:decision-instruct-d3");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST"));
  const body = JSON.parse(app.requests().find((r) => r.method === "POST")!.body as string);
  expect(body.action).toBe("instruct");
  expect(body.text).toContain("改拖拽排序传 sort_val");
  expect(body.text).toContain("- 跟进表单的拖拽排序要不要一起改？\n  我的回答：问下小森");
  expect(body.text).toContain("- 「其他」放在哪？\n  我的回答：（还没回答）");
});

test("instructWithAnswers leaves plain plans alone and askInstruction keeps decided answers", () => {
  expect(instructWithAnswers("方案", [], [])).toBe("方案");
  const qs = [
    { question: "A？", options: ["a1", "a2"] },
    { question: "B？", options: [] },
  ];
  const text = askInstruction("方案", qs, ["先去问对方，等回复再定", "b"], "小九");
  expect(text).toContain("先问小九");
  expect(text).toContain("- B？\n  我的决定：b");
  expect(text).not.toContain("还没回答");
});

test("a blocked dev decision asks how to unblock first, with a do-nothing-and-let-me-instruct option", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d4`]: { body: { id: "d4", status: "answered" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+u");
  await app.press("id:today-decision-d4");
  await app.waitFor(
    "text:开发前卡住了，先定怎么解决；要你拍板的问题等它拿到接口后再列",
  );
  // 依赖接口的问题先不露出来，也不能确认开发
  expect(app.shows("text:2. 新页面放哪个子应用？")).toBe(false);
  expect(app.shows("id:decision-develop-d4")).toBe(false);
  expect(app.shows("id:decision-instruct-d4")).toBe(false);
  await expect(app.press("id:decision-unblock-d4")).rejects.toThrow("disabled");
  // 选「先什么都不做」：要写下让它先做什么才能发
  await app.press("id:decision-open-d4-0-opt-2");
  await app.waitFor("text:先不动，按我的指示来");
  await expect(app.press("id:decision-unblock-d4")).rejects.toThrow("disabled");
  await app.type("id:decision-hold-d4", "先看下老仓同类页面");
  await app.press("id:decision-unblock-d4");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST"));
  expect(
    JSON.parse(app.requests().find((r) => r.method === "POST")!.body as string),
  ).toEqual({
    action: "instruct",
    text: "先什么都不要做：不改文件、不去要文档、不重新提案。按我的指示来：先看下老仓同类页面",
  });
});

test("blockerInstruction tells it to unblock then re-propose with real questions", () => {
  const qs = [
    { question: "接口从哪拿？", options: [], blocking: true },
    { question: "放哪？", options: [] },
  ];
  const text = blockerInstruction(qs, ["我去要接口文档贴给你", ""], "");
  expect(text).toContain("- 接口从哪拿？\n  我的决定：我去要接口文档贴给你");
  expect(text).not.toContain("放哪？");
  expect(text).toContain("重新 propose_dev");
});

test("a dev decision can be moved to another worktree before confirming", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d2`]: { body: { id: "d2", status: "answered" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+0");
  await app.press("id:today-decision-d2");
  await app.press("id:decision-worktree-d2");
  // 开发必须有 worktree：没有「不指定」
  await app.waitFor("text:feat/a · 2 个未提交");
  expect(app.shows("text:不指定 worktree（家目录，适合问答）")).toBe(false);
  await app.press("text:feat/a · 2 个未提交");
  await app.waitFor("text:你换了位置，确认后在你选的这里开发");
  await app.press("id:decision-develop-d2");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST"));
  expect(
    JSON.parse(app.requests().find((r) => r.method === "POST")!.body as string),
  ).toEqual({
    action: "develop",
    text: "改 locale 里 remark 的中文文案",
    workspace: { path: "/w/fe-wt/feat-a" },
  });
});

test("a decision answer error is shown on the card", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/decisions/d1`]: {
        status: 409,
        body: { error: "这条已经处理过了" },
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.keyboard.press("ctrl+6");
  await app.press("id:today-decision-d1");
  await app.press("id:decision-dismiss-d1");
  await app.waitFor("text:这条已经处理过了");
});

test("connection status shows in the sidebar only when it fails", async () => {
  const ok = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/state`]: {
        body: state(false, { slack: { status: "ok", detail: "acme" } }),
      },
    }),
    width: 1200,
    height: 800,
  });
  await ok.waitFor("id:nav-settings");
  expect(ok.shows("id:slack-status")).toBe(false);
  const bad = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/state`]: {
        body: state(false, {
          slack: { status: "error", detail: "token 失效" },
        }),
      },
    }),
    width: 1200,
    height: 800,
  });
  await bad.waitFor("text:Slack 出错：token 失效");
});

test("claude usage stays in the sidebar: 5h bar, weekly and per-model, and a stale note on error", async () => {
  const later = (ms: number) => new Date(Date.now() + ms).toISOString();
  const usage = {
    fiveHour: { percent: 54, resetsAt: later(48 * 60_000 + 30_000) },
    sevenDay: {
      percent: 32,
      resetsAt: later((5 * 24 + 9) * 3_600_000 + 30_000),
    },
    models: [{ name: "Fable", percent: 2, resetsAt: null }],
    fetchedAt: new Date().toISOString(),
    error: null,
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({ [`GET ${B}/state`]: { body: state(false, { usage }) } }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:54% 48m");
  await app.waitFor("text:本周 32% 5d 9h · Fable 2%");
  const stale = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/state`]: {
        body: state(false, { usage: { ...usage, error: "boom" } }),
      },
    }),
    width: 1200,
    height: 800,
  });
  await stale.waitFor("text:用量没更新：boom");
  const none = await open("../AppHarness.tsx", {
    network: routes(),
    width: 1200,
    height: 800,
  });
  await none.waitFor("id:nav-settings");
  expect(none.shows("id:usage-meter")).toBe(false);
});

const slackTask = (
  id: string,
  user: string,
  channel: string,
  createdAt: string,
  o: Record<string, unknown> = {},
) => ({
  ...task,
  id,
  source: "slack",
  prompt: `${user} 在 私信 给我发了一条 Slack 消息`,
  summary: `回了${user}`,
  createdAt,
  trigger: {
    kind: "slack",
    channel,
    channelName: "私信",
    isDm: true,
    ts: "1",
    replyThreadTs: null,
    permalink: "p",
    userId: channel,
    userName: user,
    playbookId: "x",
    model: null,
  },
  ...o,
});

test("history groups past tasks by day and by conversation, collapsed until opened, and searches on the server", async () => {
  const today = new Date();
  today.setHours(9, 30, 0, 0);
  const all = [
    slackTask("a2", "小周", "D1", today.toISOString()),
    slackTask(
      "b1",
      "Dave",
      "D2",
      new Date(today.getTime() - 60_000).toISOString(),
    ),
    slackTask(
      "a1",
      "小周",
      "D1",
      new Date(today.getTime() - 120_000).toISOString(),
      { summary: "小周第一条" },
    ),
    {
      ...task,
      id: "old",
      summary: "很早以前手动派的活",
      createdAt: "2020-03-02T02:00:00.000Z",
    },
  ];
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?limit=*`]: (r: { url?: string }) => {
        const q = new URL(String(r.url)).searchParams.get("q");
        return {
          body: q ? all.filter((t) => JSON.stringify(t).includes(q)) : all,
        };
      },
    }),
    width: 1200,
    height: 800,
  });
  expect(app.shows("id:history-search")).toBe(false);
  await app.press("id:nav-history");
  await app.waitFor("text:今天");
  await app.waitFor("text:/^2020年3月2日/");
  await app.waitFor("text:小周 · 私信");
  await app.waitFor("text:Dave · 私信");
  await app.waitFor("text:/^2 条 · 09:30/");
  // 收起时只看到这段会话最新一条的结论
  expect(app.shows("text:小周第一条")).toBe(false);
  expect(app.shows("id:composer")).toBe(false);
  await app.press(`id:thread-${dayKey(today.toISOString())}-slack:D1`);
  await app.waitFor("text:小周第一条");
  await app.press("id:history-task-a1");
  await app.waitFor("text:返回回溯");
  await app.press("id:task-back");
  await app.type("id:history-search", "Dave");
  await app.waitUntil(() =>
    app.requests().some((r) => r.url.includes("q=Dave")),
  );
  await app.waitUntil(() => !app.shows("text:小周 · 私信"));
  // 搜索结果直接展开
  await app.waitFor("text:回了Dave");
  await app.clear("id:history-search");
  await app.type("id:history-search", "没有这种事");
  await app.waitFor("text:没有找到和「没有这种事」有关的事。");
});

test("todos due later are folded away from today", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: {
        body: [
          todo({ id: "late", title: "下个月的事", due: "2999-01-01" }),
          todo(),
        ],
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:录手机端素材发给小黄");
  await app.waitFor("text:待你处理");
  expect(app.shows("text:下个月的事")).toBe(false);
  await app.press("id:today-later");
  await app.waitFor("text:下个月的事");
});

test("today gathers decisions and today's failures across categories", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:今天没有要你处理的事。");
  await app.keyboard.press("ctrl+2"); // 旧日期的拦截，不算今天
  await app.keyboard.press("ctrl+8");
  await app.keyboard.press("ctrl+6");
  await app.waitFor("text:要不要答应周五上线？");
  await app.press("id:today-decision-d1");
  await app.waitFor("id:decision-text-d1");
  await app.waitFor("text:今天失败的任务");
  expect(app.shows("text:/禁止推送到受保护分支/")).toBe(false);
  await app.press("id:today-attention-104");
  await app.waitFor("id:task-title");
});

const todo = (o: Record<string, unknown> = {}) => ({
  id: "td1",
  taskId: "t1",
  source: "slack",
  from: "小黄",
  title: "录手机端素材发给小黄",
  detail: "先 pull demo-app 最新 main",
  link: "https://example.com/p1",
  due: "2020-01-02",
  replyTarget: {
    channel: "D1",
    threadTs: null,
    permalink: "https://example.com/p1",
  },
  work: null,
  status: "open",
  createdAt: "2026-11-26T10:00:00.000Z",
  doneAt: null,
  ...o,
});

test("todos the agent already finished sit in their own group with a one-press confirm", async () => {
  const finished = todo({
    id: "td2",
    taskId: "t8",
    title: "录好的素材",
    work: {
      taskId: "w1",
      status: "done",
      summary: "录好了",
      result: "录好了",
      error: null,
      finishedAt: "2026-11-26T11:00:00.000Z",
    },
  });
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [todo(), finished] },
      [`POST ${B}/todos/td2`]: { body: { ...finished, status: "done" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:做完了，等你确认 1");
  await app.waitFor("text:录手机端素材发给小黄");
  expect(app.shows("id:todo-quick-done-td1")).toBe(false);
  // 先弹窗问，取消就不动
  await app.press("id:todo-quick-done-td2");
  await app.press("id:finish-ask-cancel");
  await app.waitUntil(() => !app.shows("id:finish-ask-cancel"));
  expect(app.shows("id:todo-quick-done-td2")).toBe(true);
  await app.press("id:todo-quick-done-td2");
  await app.press("id:finish-ask-ok");
  await app.waitUntil(() => !app.shows("text:录好的素材"));
  // 做完的确认掉了，还没动的照样在
  expect(app.shows("text:/^做完了，等你确认/")).toBe(false);
  expect(app.shows("text:录手机端素材发给小黄")).toBe(true);
});

test("单独派的一个任务做完留在「待你处理」，点「确认完成」才收走", async () => {
  const chat = {
    ...task,
    id: "t9",
    prompt: "找一些客户端渲染组件的 UI 设计",
    summary: "找到了几种方案",
    finishedAt: new Date().toISOString(),
    reviewedAt: null,
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?unreviewed=1`]: { body: [chat] },
      [`POST ${B}/things/finish`]: { body: { kept: 0, stories: {} } },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:today-handle");
  await app.waitFor("text:找一些客户端渲染组件的 UI 设计");
  await app.press("id:review-done-t9");
  await app.press("id:finish-ask-ok");
  await app.waitUntil(() => !app.shows("id:review-task-t9"));
  const post = app.requests().find((r) => r.url === `${B}/things/finish`)!;
  expect(JSON.parse(post.body as string)).toEqual({ storyId: null, taskIds: ["t9"], todoIds: [] });
  expect(app.shows("id:today-handle")).toBe(false);
});

test("同一个 worktree 里移除了的对话不再出现在「待你处理」，没移除的照常；重启后也认得", async () => {
  const workspace = { path: "/w/fe-wt/feat-a", repoPath: "/w/fe", repo: "fe", branch: "feat/a", exists: true };
  const chat = (id: string, prompt: string, o = {}) => ({
    ...task, id, prompt, summary: `${prompt}的结果`, objectKey: null, workspace,
    status: "done", finishedAt: new Date().toISOString(), reviewedAt: null, dismissedAt: null, ...o,
  });
  const dismissedAt = "2026-12-26T16:12:20.333Z";
  const gone = chat("gone", "优化整体设计", { status: "waiting_you", dismissedAt });
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?unreviewed=1`]: {
        body: [chat("gone2", "修一下报错", { dismissedAt }), chat("keep1", "推翻重来"), chat("keep2", "页面在哪个模块")],
      },
      [`GET ${B}/todos?status=open`]: { body: [todo({ id: "td-gone", taskId: "gone", title: "看新风格的效果", due: null })] },
      [`GET ${B}/tasks/gone`]: { body: { task: gone, activity: [], transcript: [], transcriptTotal: 0 } },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:2 项");
  await app.press("id:thing-review:keep1");
  await app.waitFor("id:review-task-keep2");
  expect(app.shows("id:review-task-keep1")).toBe(true);
  expect(app.shows("id:review-task-gone2")).toBe(false);
  expect(app.texts().some((t) => /看新风格的效果|优化整体设计|修一下报错/.test(t))).toBe(false);
});

test("它在做的待办不进「待你处理」，单独列在下面的「它在做」一栏", async () => {
  const working = todo({
    id: "td3",
    taskId: "t9",
    title: "它在做的",
    due: null,
    work: {
      taskId: "w3",
      status: "running",
      summary: null,
      result: null,
      error: null,
      finishedAt: null,
    },
  });
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [todo(), working] },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:它在做的");
  const rows = app
    .texts()
    .filter((t) =>
      ["待你处理", "它在做", "它在做的", "录手机端素材发给小黄"].includes(t),
    );
  expect(rows).toEqual([
    "待你处理",
    "录手机端素材发给小黄",
    "它在做",
    "它在做的",
  ]);
});

test("事项行跟着任务状态走：任务续跑后不再写「要你动手」，改成「它在做」", async () => {
  const run = (status: string) => ({ taskId: "w3", status, summary: null, result: null, error: null, finishedAt: null });
  const mine = todo({ id: "td5", taskId: "w3", title: "review 提交", due: null, work: run("running") });
  const waiting = { ...task, id: "w4", status: "waiting_reply", waitingFor: "小泽", objectKey: "meegle:24100011" };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [{ ...mine, detail: "m-24100011-sso-login" }] },
      [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: { body: [waiting] },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:2 项");
  await app.waitFor("text:它在做：review 提交");
  expect(app.shows("id:today-doing")).toBe(true);
  expect(app.shows("id:today-handle")).toBe(false);
  expect(app.texts().some((t) => t.startsWith("要你动手"))).toBe(false);
});

test("它在做的事只是在等后台监听回来：图标换沙漏不转圈，真有对话在干活才转", async () => {
  const background = (id: string, waitingBackground: string | null) => ({
    ...task,
    id,
    prompt: "发sit",
    status: "running",
    objectKey: "meegle:24100011",
    waitingBackground,
  });
  const openWith = (list: unknown[]) =>
    open("../AppHarness.tsx", {
      network: routes({
        [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: { body: list },
      }),
      width: 1200,
      height: 800,
    });
  const idle = await openWith([background("b1", "后台盯 MR 合入"), background("b2", "盯部署")]);
  await idle.waitFor("text:2 项");
  await idle.waitFor("label:等后台：后台盯 MR 合入、盯部署");
  expect(idle.shows("id:thing-busy-running:b1-spin")).toBe(false);
  await idle.press("id:thing-running:b1");
  await idle.waitFor("id:running-chat-busy-b1-waiting");
  const busy = await openWith([background("b1", "后台盯 MR 合入"), background("b2", null)]);
  await busy.waitFor("text:2 项");
  expect(busy.shows("label:等后台：后台盯 MR 合入")).toBe(false);
  await busy.waitFor("id:thing-busy-running:b1-spin");
});

test("它在做的事停在弹窗上等你确认：图标换 ⚠ 不转圈", async () => {
  const running = (id: string, more: object) => ({
    ...task,
    id,
    prompt: "找小林建配置项",
    status: "running",
    objectKey: "meegle:24100011",
    ...more,
  });
  const at = "2026-11-26T10:20:00.000Z";
  const openWith = (list: unknown[], todos: unknown[] = []) =>
    open("../AppHarness.tsx", {
      network: routes({
        [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: { body: list },
        [`GET ${B}/todos?status=open`]: { body: todos },
      }),
      width: 1200,
      height: 800,
    });
  // 只画在终端里的框；同一件事另一个对话还在跑，也先提醒你
  const dialog = await openWith([
    running("b1", { terminalDialog: { from: null, text: "Do you want to proceed?", at } }),
    running("b2", {}),
  ]);
  await dialog.waitFor("text:2 项");
  await dialog.waitFor("id:thing-busy-running:b1-asking");
  expect(dialog.shows("id:thing-busy-running:b1-spin")).toBe(false);
  await dialog.press("id:thing-running:b1");
  await dialog.waitFor("id:running-chat-busy-b1-asking");
  await dialog.waitFor("text:等你确认");
  await dialog.waitFor("id:running-chat-busy-b2-spin");
  // 护栏弹的确认（例如发 Slack）：待办那一行还列在「它在做」
  const confirm = await openWith(
    [running("b1", { pendingConfirm: { tool: "slack_send_message", detail: "message: hi", at } })],
    [todo({ id: "m1", taskId: "b1", title: "找小林建配置项", detail: null, due: null, work: { taskId: "b1", status: "running" } })],
  );
  await confirm.waitFor("id:today-doing");
  await confirm.waitFor("id:todo-state-m1-asking");
  expect(confirm.shows("id:todo-state-m1-spin")).toBe(false);
});

test("同一个 worktree 里另开的对话在跑：待办那一行挪到「它在做」，停下来回到「待你处理」", async () => {
  const workspace = { path: "/w/fe-wt/feat-a", repoPath: "/w/fe", repo: "fe", branch: "feat/a", exists: true };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: {
        body: [todo({ id: "mr", taskId: "wa", title: "review 并合入 MR", detail: null, due: null })],
      },
      // 留下待办的对话不在侧边栏了：单独补拉，才知道它在哪个 worktree
      [`GET ${B}/tasks/wa`]: { body: { ...detail, task: { ...task, id: "wa", status: "waiting_you", workspace } } },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:review 并合入 MR");
  expect(app.shows("id:today-doing")).toBe(false);
  // t9：同一个 worktree 里另开的对话跑起来了
  await app.keyboard.press("ctrl+4");
  await app.waitFor("text:它在做：残留的任务");
  expect(app.shows("id:today-doing")).toBe(true);
  expect(app.shows("id:today-handle")).toBe(false);
  await app.press("id:thing-todo:mr");
  await app.waitFor("id:running-chat-t9");
  expect(app.shows("id:todo-mr")).toBe(true);
  await app.keyboard.press("ctrl+e");
  await app.waitFor("id:today-handle");
  expect(app.shows("id:today-doing")).toBe(false);
  expect(app.shows("text:它在做：残留的任务")).toBe(false);
});

test("主对话等你决定、同一个 worktree 里另开的对话在跑：等你的留在「待你处理」，在跑的列进「它在做」", async () => {
  const workspace = { path: "/w/fe-wt/feat-a", repoPath: "/w/fe", repo: "fe", branch: "feat/a", exists: true };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/decisions*`]: ({ url }) => ({
        body: url!.includes("status=pending") ? [{
          id: "dw", taskId: "wa", question: "8143 现在发生产吗？", context: "", suggestion: null, replyTarget: null,
          workspace: null, openQuestions: null, status: "pending", answer: null,
          createdAt: "2026-11-26T10:00:00.000Z", answeredAt: null,
        }] : [],
      }),
      [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: {
        body: [{ ...task, id: "wb", status: "running", workspace }],
      },
      [`GET ${B}/tasks?sidebar=1`]: { body: [{ ...task, id: "wa", status: "waiting_decision", workspace }] },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:另有 1 个对话在做");
  expect(app.shows("id:today-handle")).toBe(true);
  expect(app.shows("id:today-doing")).toBe(true);
  expect(app.shows("id:running-chat-wb")).toBe(true);
});

test("同一件事堆的几条待办只占一行：显示这件事和最新的下一步，展开可一键只留最新一条", async () => {
  const first = todo({ id: "g1", title: "店铺子账号页接入模板", due: null, createdAt: "2026-12-16T02:00:00.000Z" });
  const next = todo({ id: "g2", title: "跟进：权限补上后可以走查了", due: null, createdAt: "2026-12-16T07:00:00.000Z" });
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [first, next] },
      [`POST ${B}/todos/g1`]: { body: { ...first, status: "done" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:下一步：权限补上后可以走查了");
  expect(app.texts()).toContain("店铺子账号页接入模板");
  expect(app.texts()).toContain("2 条");
  expect(app.shows("id:todo-g2")).toBe(false);
  await app.press("id:todo-group-g1");
  await app.waitFor("id:todo-g2");
  await app.press("id:todo-group-clear-g1");
  await app.waitFor("text:跟进：权限补上后可以走查了");
  expect(app.shows("id:todo-group-g1")).toBe(false);
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/todos/g1`)!;
  expect(JSON.parse(post.body as string)).toEqual({ action: "done" });
});

test("提醒到点的待办单独拎到最上面「到点提醒」，不再折进同一件事的分组", async () => {
  const first = todo({ id: "g1", title: "阿哲提出：12/21 发布，你同意这个发布排期吗？", due: null, createdAt: "2026-12-15T06:21:00.000Z", remindAt: "2026-12-21T02:00:00.000Z", remindedAt: "2026-12-21T06:42:57.000Z" });
  const next = todo({ id: "g2", title: "跟进：权限补上后可以走查了", due: null, createdAt: "2026-12-18T10:55:00.000Z" });
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [first, next] },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:today-reminders");
  await app.waitFor("id:todo-g1");
  await app.waitFor("id:todo-g2");
  expect(app.shows("id:todo-group-g1")).toBe(false);
  expect(app.texts().some((t) => t.startsWith("到点了 · "))).toBe(true);
  const top = (id: string) => app.layout(id)?.y ?? 0;
  expect(top("id:today-reminders")).toBeLessThan(top("id:today-handle"));
});

test("pressing a todo only expands it; done is an explicit button", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [todo()] },
      [`POST ${B}/todos/td1`]: { body: todo({ status: "done" }) },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:录手机端素材发给小黄");
  await app.waitFor("text:已逾期 1/2");
  await app.waitFor("label:未开始");
  expect(app.shows("id:todo-done-td1")).toBe(false);
  await app.press("id:todo-td1");
  await app.waitFor("text:先 pull demo-app 最新 main");
  expect(app.requests().some((r) => r.method === "POST")).toBe(false);
  await app.press("id:todo-done-td1");
  await app.waitFor("text:今天没有要你处理的事。");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/todos/td1`)!;
  expect(JSON.parse(post.body as string)).toEqual({ action: "done" });
});

test("done on a todo with a future reminder asks first; keeping it sends nothing", async () => {
  const remindAt = new Date(Date.now() + 3 * 86400_000).toISOString();
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [todo({ remindAt })] },
      [`POST ${B}/todos/td1`]: { body: todo({ status: "done" }) },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:today-later");
  await app.waitFor("text:录手机端素材发给小黄");
  await app.press("id:todo-td1");
  await app.press("id:todo-done-td1");
  await app.waitFor("id:todo-done-confirm-td1");
  expect(app.requests().some((r) => r.method === "POST")).toBe(false);
  await app.press("id:todo-done-confirm-no-td1");
  expect(app.shows("id:todo-done-confirm-td1")).toBe(false);
  expect(app.requests().some((r) => r.method === "POST")).toBe(false);
  await app.press("id:todo-done-td1");
  await app.press("id:todo-done-confirm-yes-td1");
  await app.waitFor("id:todo-td1", { state: "gone" });
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/todos/td1`)!;
  expect(JSON.parse(post.body as string)).toEqual({ action: "done" });
});

test("run sends a pasted file path along with the instruction", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [todo()] },
      [`POST ${B}/todos/td1`]: {
        body: todo({
          work: {
            taskId: "t1",
            status: "queued",
            summary: null,
            result: null,
            error: null,
            finishedAt: null,
          },
        }),
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:todo-td1");
  await app.type("id:todo-instruction-td1", "照这个录");
  await app.paste("id:todo-instruction-td1", {
    uris: ["file:///Users/me/脚本.md"],
  });
  await app.waitFor("text:脚本.md");
  await app.press("id:todo-run-td1");
  await app.waitFor("label:它在做…");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/todos/td1`)!;
  expect(JSON.parse(post.body as string)).toEqual({
    action: "run",
    instruction:
      "照这个录\n\n附件（本机文件，按路径读取）：\n- /Users/me/脚本.md",
  });
  expect(app.shows("text:脚本.md")).toBe(false);
});

test("run sends the instruction and shows the work result with a link to the process", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [todo()] },
      [`POST ${B}/todos/td1`]: {
        body: todo({
          work: {
            taskId: "t1",
            status: "done",
            summary: "已拉代码并录好",
            result:
              "已拉代码并录好\n做了什么：git pull；录了 1 遍\n还需要你做：把 .mov 发给小黄",
            error: null,
            finishedAt: null,
          },
        }),
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:todo-td1");
  await app.type("id:todo-instruction-td1", "只录 1 遍");
  await app.press("id:todo-run-td1");
  await app.waitFor("label:已做完，待你确认");
  await app.waitFor("text:/还需要你做：把 .mov 发给小黄/");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/todos/td1`)!;
  expect(JSON.parse(post.body as string)).toEqual({
    action: "run",
    instruction: "只录 1 遍",
  });
  await app.press("id:todo-work-td1");
  await app.waitFor("id:task-title");
  await app.press("id:task-back");
  await app.waitFor("id:todo-td1");
});

test("completing a todo with a reply sends the text", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [todo()] },
      [`POST ${B}/todos/td1`]: { status: 409, body: { error: "Slack 未配置" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:todo-td1");
  await app.press("id:todo-reply-td1");
  expect(app.value("id:todo-reply-text-td1")).toBe("弄好了，");
  await app.clear("id:todo-reply-text-td1");
  await app.type("id:todo-reply-text-td1", "录好了，发你了");
  await app.press("id:todo-reply-send-td1");
  await app.waitFor("text:Slack 未配置");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/todos/td1`)!;
  expect(JSON.parse(post.body as string)).toEqual({
    action: "done",
    reply: "录好了，发你了",
  });
  expect(app.shows("text:录手机端素材发给小黄")).toBe(true);
});

test("等别人回话的任务不进「已完成」：都放在「待你处理」，等满半天的提醒去催，点「完成」就收掉", async () => {
  const now = new Date().toISOString();
  const longAgo = new Date(Date.now() - 13 * 3_600_000).toISOString();
  const wokenAt = new Date(Date.now() - 600_000).toISOString();
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: {
        body: [
          {
            ...task,
            status: "waiting_reply",
            finishedAt: now,
            summary: "等 小林：给一个有画像的客户编号",
            waitingFor: "小林：给一个有画像的客户编号",
            wokenBy: {
              from: "小林",
              text: "接口好了，但还缺一个有画像的客户",
              at: wokenAt,
              permalink: "",
            },
          },
          {
            ...task,
            id: "t2",
            status: "waiting_reply",
            finishedAt: longAgo,
            summary: "等 小周：确认部署",
            waitingFor: "小周：确认部署",
          },
        ],
      },
      [`POST ${B}/tasks/t2/finish`]: {
        body: {
          ...task,
          id: "t2",
          status: "done",
          finishedAt: now,
          summary: "等 小周：确认部署",
          waitingFor: null,
        },
      },
    }),
    width: 1200,
    height: 800,
  });
  // 在等别人的不用你动手：折在「待你处理」下面一行，点开才列出来
  await app.waitFor("text:有等了超过半天的，要不要催一下");
  expect(app.shows("id:today-handle")).toBe(false);
  await app.press("id:today-others");
  await app.waitFor("text:等 小周：确认部署");
  await app.waitFor("text:等了 13 小时，要不要催一下");
  await app.waitFor("text:等 小林：给一个有画像的客户编号");
  // 是被哪条消息叫醒后停下来等的：副标题显示那条消息
  await app.waitFor(
    `text:小林 ${formatTime(wokenAt)} 发来：接口好了，但还缺一个有画像的客户`,
  );
  expect(app.shows("id:today-waiting")).toBe(false);
  await app.press("id:waiting-finish-t2");
  await app.waitUntil(() => !app.shows("text:等 小周：确认部署"));
  await app.press("id:waiting-task-t1");
  await app.waitFor("id:task-title");
});

test("network failures stay out of today but remain in the activity feed", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:今天没有要你处理的事。");
  await app.keyboard.press("ctrl+9");
  await app.keyboard.press("ctrl+8");
  await app.waitFor("text:今天失败的任务");
  expect(app.shows("text:/Request blocked before it reached/")).toBe(false);
  expect(app.shows("id:today-handle")).toBe(true);
  await app.press("id:nav-history");
  await app.press("id:history-mode-activity");
  await app.waitFor("text:/Request blocked before it reached/");
});

const iso = (minutes: number) =>
  new Date(Date.now() + minutes * 60_000).toISOString();
const event = (o: Record<string, unknown> = {}) => ({
  id: "e1",
  calendarId: "primary",
  title: "前端周会",
  start: iso(-10),
  end: iso(50),
  allDay: false,
  location: "3F 大会议室",
  meetUrl: "https://meet.google.com/abc-defg-hij",
  htmlLink: "https://calendar.google.com/event?eid=e1",
  response: null,
  ...o,
});

test("today lists calendar events; pressing one opens the meeting link", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/state`]: {
        body: state(false, {
          calendar: { status: "ok", detail: "今天 3 个日程" },
        }),
      },
      [`GET ${B}/calendar`]: {
        body: [
          event({
            id: "hol",
            title: "公司年会",
            start: "2026-12-01",
            end: "2026-12-02",
            allDay: true,
            location: null,
            meetUrl: null,
          }),
          event({
            id: "old",
            title: "晨会",
            start: iso(-180),
            end: iso(-150),
            location: null,
            meetUrl: null,
          }),
          event({ response: "needsAction" }),
        ],
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:今天的会议");
  await app.waitFor("text:全天");
  await app.waitFor("text:进行中 · 待回复 · 3F 大会议室");
  // 已结束的会议不展示
  expect(app.shows("text:晨会")).toBe(false);
  expect(app.shows("id:calendar-status")).toBe(false);
  expect(app.shows("text:今天没有要你处理的事。")).toBe(false);
  await app.press("id:today-event-e1");
  expect(app.openedUrls()).toEqual(["https://meet.google.com/abc-defg-hij"]);
});

test("去开会的待办不进「待你处理」：日历里有的不重复，日历里没有的列在「今天的会议」", async () => {
  const createdAt = iso(-1);
  const meeting = (o: Record<string, unknown>) =>
    todo({ due: null, taskId: null, link: null, detail: null, createdAt, ...o });
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/calendar`]: { body: [event()] },
      [`GET ${B}/todos?status=open`]: {
        body: [
          meeting({
            id: "m1",
            title: "12/24 周四 16:00 参加阿熊的需求评审",
            detail: "16:00 https://meet.google.com/abc-defg-hij",
          }),
          meeting({ id: "m2", title: "加入小黄发来的 Google Meet 会议" }),
          meeting({ id: "m3", title: "参加昨天的评审会", due: "2020-01-02" }),
          meeting({ id: "m4", title: "参加小黄的评审会，评估工时" }),
          meeting({ id: "m5", title: "跟进客户开会" }),
        ],
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:todo-m4");
  await app.waitFor("id:today-event-e1");
  expect(app.shows("id:todo-m1")).toBe(false);
  expect(app.shows("id:todo-m3")).toBe(false);
  const texts = app.texts();
  const at = (s: string) => texts.indexOf(s);
  expect(at("加入小黄发来的 Google Meet 会议")).toBeGreaterThan(at("今天的会议"));
  expect(at("加入小黄发来的 Google Meet 会议")).toBeLessThan(at("待你处理"));
  expect(at("参加小黄的评审会，评估工时")).toBeGreaterThan(at("待你处理"));
  expect(at("跟进客户开会")).toBeGreaterThan(at("待你处理"));
});

test("calendar endpoint failing does not break the rest of today", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/state`]: {
        body: state(false, {
          calendar: {
            status: "off",
            detail:
              "gws 未登录，运行 gws auth login -s calendar --readonly 登录",
          },
        }),
      },
      [`GET ${B}/calendar`]: { status: 404, body: { error: "not found" } },
      [`GET ${B}/todos?status=open`]: { body: [todo()] },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:录手机端素材发给小黄");
  expect(app.shows("id:calendar-status")).toBe(false);
  await app.waitFor("text:/^今天的会议未接入：gws 未登录/");
  expect(app.shows("text:今天的会议")).toBe(false);
});

test("登录失效的服务在顶部常驻横幅，带登录命令；没带 login 的 off 不提示", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/state`]: {
        body: state(false, {
          calendar: { status: "off", detail: "本机没有 gws" },
          meegle: {
            status: "off",
            detail: "meegle 未登录，运行 meegle auth login 登录",
            login: "meegle auth login",
          },
        }),
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:login-banner-meegle");
  expect(app.shows("text:Meegle 登录已失效")).toBe(true);
  expect(app.shows("id:login-banner-go-meegle")).toBe(true);
  expect(app.shows("id:login-banner-cmd-meegle")).toBe(true);
  expect(app.shows("id:login-banner-calendar")).toBe(false);
});

test("横幅「去登录」在终端页开 shell 替你跑登录命令", async () => {
  const sh = {
    id: "sh-login",
    kind: "shell",
    taskId: null,
    cwd: "/Users/me",
    title: "me",
    alive: true,
    createdAt: "2026-11-26T11:00:00.000Z",
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/state`]: {
        body: state(false, {
          meegle: {
            status: "off",
            detail: "meegle 未登录",
            login: "meegle auth login",
          },
        }),
      },
      [`GET ${B}/terminals`]: { body: [] },
      [`POST ${B}/terminals`]: { status: 201, body: sh },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:login-banner-go-meegle");
  await app.waitFor("id:term-tab-sh-login");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/terminals`);
  expect(JSON.parse(String(post?.body))).toEqual({
    command: "meegle auth login",
  });
  // 页签就在工具栏里，下面整块是终端
  await app.waitFor("id:task-terminal");
});

test("侧边栏「终端」：在家目录开不挂任务的 shell", async () => {
  const sh = {
    id: "sh-g",
    kind: "shell",
    taskId: null,
    cwd: "/Users/me",
    title: "me",
    alive: true,
    createdAt: "2026-11-26T11:00:00.000Z",
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/terminals`]: { body: [] },
      [`POST ${B}/terminals`]: { status: 201, body: sh },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-terminal");
  await app.waitFor("text:还没有终端：点右上角的「+」在家目录里开一个");
  await app.press("id:term-add");
  await app.waitFor("id:term-tab-sh-g");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/terminals`);
  expect(JSON.parse(String(post?.body))).toEqual({});
});

test("Meegle 页「立即刷新」让 agentd 马上拉一轮，用返回的列表替换", async () => {
  const fresh = {
    id: "999",
    kind: "bug",
    title: "刚提给你的缺陷",
    url: "https://project.larksuite.com/p/issue/detail/999",
    tag: "P1",
    due: null,
    detail: null,
    story: null,
    work: null,
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/meegle`]: { body: [] },
      [`POST ${B}/meegle/refresh`]: { body: [fresh] },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-meegle");
  await app.press("id:meegle-refresh");
  await app.waitFor("text:刚提给你的缺陷");
  expect(
    app
      .requests()
      .some((r) => r.method === "POST" && r.url === `${B}/meegle/refresh`),
  ).toBe(true);
  await app.waitFor("text:立即刷新");
});

test("立即刷新失败在按钮旁说原因", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/meegle/refresh`]: {
        status: 404,
        body: { error: "not found" },
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-meegle");
  await app.press("id:meegle-refresh");
  await app.waitFor("text:刷新失败：agentd 版本太旧，重启 agentd 后再试");
});

test("the work result is rendered as markdown, not shown as raw text", async () => {
  const result =
    "视频在桌面的 `demo-app-promo-v2` 文件夹里。\n\n## 做了什么\n- **主推成片**：`take1.mov`\n\n## 还需要你做\n- 看片后自己发给小黄";
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: {
        body: [
          todo({
            work: {
              taskId: "t1",
              status: "done",
              summary: "视频在桌面",
              result,
              error: null,
              finishedAt: null,
            },
          }),
        ],
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:todo-td1");
  await app.waitFor("id:todo-result-td1");
  await app.waitFor("text:做了什么");
  await app.waitFor("text:/主推成片/");
  expect(app.shows("text:/## /")).toBe(false);
  expect(app.shows("text:/\\*\\*主推成片/")).toBe(false);
});

const mi = (o: Record<string, unknown>) => ({
  id: "x",
  kind: "bug",
  title: "",
  url: "https://meegle.example/x",
  tag: null,
  due: null,
  detail: null,
  ...o,
});

test("today lists the Meegle requirements due today; bugs are a link away and later ones live on the Meegle page", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/state`]: {
        body: state(false, {
          meegle: { status: "ok", detail: "缺陷 1 · 漏排期 1 · 未提测 2" },
        }),
      },
      [`GET ${B}/meegle`]: {
        body: [
          mi({
            id: "b1",
            title: "繁体词条混入简体字",
            tag: "P1",
            detail: "关联需求：订单验收",
            url: "https://meegle.example/issue/b1",
          }),
          mi({
            id: "s1",
            kind: "unscheduled",
            title: "门店预约",
            tag: "设计中",
            detail: "服务端排期 11-20 ~ 11-25",
          }),
          mi({
            id: "s2",
            kind: "untested",
            title: "会员等级模型",
            due: "2020-11-18",
            detail: "前端排期 11-17 ~ 11-18 · 节点进行中",
          }),
          mi({
            id: "s3",
            kind: "untested",
            title: "下个月才提测的",
            due: "2999-01-04",
            start: "2999-01-01",
            techDocs: [{ label: null, url: "https://docs.example/s3" }],
          }),
          mi({
            id: "s4",
            kind: "untested",
            title: "已经开工还没到截止的",
            due: "2999-01-04",
            start: "2020-01-01",
          }),
        ],
      },
    }),
    width: 1200,
    height: 800,
  });
  // 今日 TODO：只有今天要跟的需求，按类别分组
  await app.waitFor("id:today-meegle");
  // 排期覆盖今天（已开工、没到截止）的就是今天要做的，直接列出；已逾期的默认折叠，点开才看到；漏排期的照常列出
  await app.waitFor("text:已经开工还没到截止的");
  await app.waitFor("text:已逾期 1 项");
  expect(app.shows("text:会员等级模型")).toBe(false);
  await app.waitFor("text:设计中");
  await app.press("id:today-meegle-overdue-untested");
  await app.waitFor("text:会员等级模型");
  await app.waitFor("text:已逾期 11/18");
  expect(app.shows("text:繁体词条混入简体字")).toBe(false);
  expect(app.shows("text:下个月才提测的")).toBe(false);
  // 缺陷去 Meegle 需求页
  await app.press("id:today-goto-bugs");
  await app.waitFor("id:meegle-bugs");
  await app.waitFor("text:繁体词条混入简体字");
  // 排期还没开始的需求默认折叠，点开才看到；已经开工的哪怕没到截止日也直接列出
  await app.waitFor("text:会员等级模型");
  await app.waitFor("text:已经开工还没到截止的");
  expect(app.shows("text:下个月才提测的")).toBe(false);
  // 服务端贴了技术文档：折叠着就有提示，展开后点一下直接打开
  await app.waitFor("text:1 项已有技术文档");
  await app.press("id:meegle-later-untested");
  await app.waitFor("text:下个月才提测的");
  expect(app.shows("id:today-meegle-doc-s4")).toBe(false);
  await app.press("id:today-meegle-doc-s3");
  await app.press("id:meegle-bug-b1");
  expect(app.openedUrls()).toEqual([
    "https://docs.example/s3",
    "https://meegle.example/issue/b1",
  ]);
});

test("Meegle page groups bugs by linked requirement or by system, and a batch can be marked or sent off to be fixed", async () => {
  const story = { id: "24100008", name: "新后台优化-订单需求" };
  let items = [
    mi({
      id: "101",
      title: "【新后台订单】弹窗不回撤",
      tag: "P1",
      story,
      system: "new",
      repo: "shop-console-1",
      url: "https://meegle.example/issue/101",
    }),
    mi({
      id: "102",
      title: "【新后台订单】负数被改成 0",
      tag: "P2",
      story,
      system: "new",
      repo: "shop-console-1",
      url: "https://meegle.example/issue/102",
    }),
    mi({
      id: "103",
      title: "EDM 头图样式异常",
      tag: "P2",
      story: null,
      system: null,
      url: "https://meegle.example/issue/103",
    }),
  ];
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/meegle`]: () => ({ body: items }),
      [`POST ${B}/meegle/system`]: (r) => {
        const { ids, system } = JSON.parse(String(r.body)) as {
          ids: string[];
          system: string | null;
        };
        items = items.map((i) =>
          ids.includes(i.id as string)
            ? { ...i, system, systemPinned: system !== null }
            : i,
        );
        return { body: items };
      },
      [`POST ${B}/tasks`]: (r) => ({
        status: 201,
        body: {
          ...task,
          id: "t9",
          status: "queued",
          prompt: (JSON.parse(String(r.body)) as { prompt: string }).prompt,
        },
      }),
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-meegle");
  await app.waitFor("id:meegle-bugs");
  // 按关联需求分组：有需求的在前，没填的最后
  await app.waitFor(`id:meegle-bug-group-${story.id}`);
  await app.waitFor("id:meegle-bug-group-none");
  await app.waitFor("text:没填关联需求");
  expect(app.shows("id:meegle-batch")).toBe(false);
  // 整组勾上 → 出现操作条
  await app.press(`id:meegle-bug-group-check-${story.id}`);
  await app.waitFor("id:meegle-batch");
  await app.waitFor("text:已选 2 条");
  // 再单独勾上没认出系统的那条，标成老系统
  await app.press("id:meegle-bug-check-103");
  await app.waitFor("text:已选 3 条");
  await app.press("id:meegle-bug-check-101");
  await app.press("id:meegle-bug-check-102");
  await app.waitFor("text:已选 1 条");
  await app.press("id:meegle-mark-old");
  await app.waitUntil(() =>
    app.requests().some((r) => r.url === `${B}/meegle/system`),
  );
  const mark = app.requests().find((r) => r.url === `${B}/meegle/system`)!;
  expect(JSON.parse(mark.body as string)).toEqual({
    ids: ["103"],
    system: "old",
  });
  // 切到按新老系统分组
  await app.press("id:meegle-group-by-system");
  await app.waitFor("id:meegle-bug-group-new");
  await app.waitFor("id:meegle-bug-group-old");
  expect(app.shows("id:meegle-bug-group-unknown")).toBe(false);
  // 新系统整组派给它修
  await app.press("id:meegle-bug-check-103");
  await app.press("id:meegle-bug-group-check-new");
  await app.waitFor("text:已选 2 条");
  await app.press("id:meegle-fix-open");
  // 没有现成 worktree：「自动」在新系统的主仓新开分支
  await app.waitFor("text:自动 · 在 shop-console-1 新开 fix/m-101-and-1-more");
  await app.type("id:meegle-fix-instruction", "先别推状态");
  await app.press("id:meegle-fix-run");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url === `${B}/tasks`),
  );
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/tasks`)!;
  const body = JSON.parse(post.body as string) as {
    prompt: string;
    workspace?: unknown;
  };
  expect(body.workspace).toEqual({
    repo: "shop-console-1",
    branch: "fix/m-101-and-1-more",
  });
  expect(body.prompt.split("\n")[0]).toBe(
    "/bo-meegle-bug-fix 下面 2 条缺陷一起处理：",
  );
  expect(body.prompt).toContain(
    "- https://meegle.example/issue/101 P1 【新后台订单】弹窗不回撤（关联需求 新后台优化-订单需求 m-24100008）",
  );
  expect(body.prompt).toContain("https://meegle.example/issue/102");
  expect(body.prompt).not.toContain("issue/103");
  expect(body.prompt).toContain("我的补充：先别推状态");
  // 派出去之后：这两条标「在修」，再勾上也不会被派第二次，只派没在修的
  await app.press("id:nav-meegle");
  await app.waitFor("id:meegle-bug-fixing-101");
  await app.waitFor("id:meegle-bug-fixing-102");
  expect(app.shows("id:meegle-bug-fixing-103")).toBe(false);
  await app.press("id:meegle-bug-check-101");
  await app.waitFor("text:都在修了");
  expect(app.shows("id:meegle-fix-run")).toBe(false);
  await app.press("id:meegle-bug-check-103");
  await app.press("id:meegle-fix-open");
  await app.waitFor("text:派给它修 1 条（1 条已在修，跳过）");
});

test("a requirement in Meegle can start development: it plans first and waits for you to confirm", async () => {
  const mi = {
    id: "24000222",
    kind: "untested",
    title: "会员画像管理后台",
    url: "https://meegle.example/story/24000222",
    tag: "In Development",
    due: "2020-12-07",
    detail: "前端排期 12-07 ~ 12-07",
    work: null,
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/state`]: {
        body: state(false, { meegle: { status: "ok", detail: "未提测 1" } }),
      },
      [`GET ${B}/meegle`]: { body: [mi] },
      [`POST ${B}/meegle/24000222/develop`]: {
        status: 201,
        body: {
          ...task,
          id: "t9",
          status: "queued",
          objectKey: "meegle:24000222",
        },
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:today-meegle");
  // 这条已逾期，先展开折叠
  await app.press("id:today-meegle-overdue-untested");
  // ↗ 单独去 Meegle；点这一行是展开
  await app.press("id:today-meegle-open-24000222");
  expect(app.openedUrls()).toEqual(["https://meegle.example/story/24000222"]);
  await app.press("id:today-meegle-24000222");
  await app.waitFor("text:/feat\\/m-24000222-\\{slug\\}/");
  await app.type("id:today-meegle-instruction-24000222", "先只做列表页");
  await app.press("id:today-meegle-develop-24000222");
  await app.waitFor("text:它在做…");
  const post = app
    .requests()
    .find(
      (r) => r.method === "POST" && r.url === `${B}/meegle/24000222/develop`,
    );
  expect(JSON.parse(post!.body!)).toEqual({ instruction: "先只做列表页" });
  await app.waitFor("id:today-meegle-state-24000222");
  await app.waitFor("id:today-meegle-work-24000222");
});

test("composer dispatches into the worktree of the requirement named in it, and the detail shows where it works", async () => {
  const MW = WORKTREES.find((w) => w.meegleId === "24100020")!;
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/tasks`]: {
        status: 201,
        body: { ...task, status: "queued", cwd: MW.path, workspace: MW },
      },
      [`GET ${B}/tasks/t1`]: {
        body: { ...detail, task: { ...task, cwd: MW.path, workspace: MW } },
      },
      [`POST ${B}/open`]: { body: { ok: true } },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:composer");
  expect(app.shows("id:composer-worktree")).toBe(false);
  await app.type("id:composer", "修导出字段 m-24100020");
  await app.press("id:send");
  await app.waitFor("id:task-workspace");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/tasks`)!;
  expect(taskBody(post.body)).toEqual({
    prompt: "修导出字段 m-24100020",
    workspace: { path: MW.path },
  });
  expect(app.texts()).toContain(MW.path);
  await app.press("id:open-finder");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url === `${B}/open`),
  );
  const opened = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/open`)!;
  expect(JSON.parse(opened.body as string)).toEqual({
    path: MW.path,
    app: "finder",
  });
});

test("composer sends no worktree when nothing in it names a requirement", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`POST ${B}/tasks`]: { status: 201, body: { ...task, status: "queued" } },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:composer");
  await app.type("id:composer", "问个问题");
  await app.press("id:send");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url === `${B}/tasks`),
  );
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/tasks`)!;
  expect(taskBody(post.body)).toEqual({ prompt: "问个问题" });
});

test("a todo picks its worktree automatically from the Meegle link in it", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: {
        body: [
          todo({
            detail:
              "需求：https://project.larksuite.com/acme/story/detail/24100020",
          }),
        ],
      },
      [`POST ${B}/todos/td1`]: { body: todo() },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:todo-td1");
  await app.waitFor("text:自动 · fe · feat/m-24100020-dca");
  await app.press("id:todo-run-td1");
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => r.method === "POST" && r.url === `${B}/todos/td1`),
  );
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/todos/td1`)!;
  expect(JSON.parse(post.body as string)).toEqual({
    action: "run",
    workspace: { path: "/w/fe-wt/m-24100020-dca" },
  });
});

test("a todo is run in the worktree picked next to it", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [todo()] },
      [`POST ${B}/todos/td1`]: {
        body: todo({
          work: {
            taskId: "t1",
            status: "queued",
            summary: null,
            result: null,
            error: null,
            finishedAt: null,
            workspacePath: WS.path,
          },
        }),
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:todo-td1");
  await app.press("id:todo-worktree-td1");
  await app.press("text:＋ 新开分支… >> nth=0");
  // 新开分支要先填分支名
  expect(app.enabled("id:todo-run-td1")).toBe(false);
  await app.type("id:todo-branch-td1", "feat/m-1-export");
  await app.press("id:todo-run-td1");
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => r.method === "POST" && r.url === `${B}/todos/td1`),
  );
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/todos/td1`)!;
  expect(JSON.parse(post.body as string)).toEqual({
    action: "run",
    workspace: { repo: "/w/fe", branch: "feat/m-1-export" },
  });
});

test("continuing a todo defaults to the worktree it worked in last time", async () => {
  const work = {
    taskId: "t1",
    status: "done",
    summary: "改好了",
    result: "改好了",
    error: null,
    finishedAt: null,
    workspacePath: WS.path,
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [todo({ work })] },
      [`POST ${B}/todos/td1`]: {
        body: todo({ work: { ...work, status: "queued" } }),
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:todo-td1");
  await app.waitFor("text:fe · feat/a · 2 个未提交");
  await app.press("id:todo-run-td1");
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => r.method === "POST" && r.url === `${B}/todos/td1`),
  );
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/todos/td1`)!;
  expect(JSON.parse(post.body as string)).toEqual({
    action: "run",
    workspace: { path: WS.path },
  });
});

test("a task without a worktree shows its directory instead", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-history");
  await app.press("id:history-mode-activity");
  await app.keyboard.press("ctrl+1");
  await app.press("id:activity-101");
  await app.waitFor("id:task-cwd");
  expect(app.shows("id:task-workspace")).toBe(false);
});

/** 进 t1 的详情页（经流水入口） */
async function openT1(app: Awaited<ReturnType<typeof open>>) {
  await app.press("id:nav-history");
  await app.press("id:history-mode-activity");
  await app.keyboard.press("ctrl+1");
  await app.press("id:activity-101");
}
/** claude 自己的画面：它弹了没有编号选项的框时，直接展开在对话里 */
async function openT1Terminal(app: Awaited<ReturnType<typeof open>>) {
  await openT1(app);
  await app.waitFor("id:chat-screen");
}
/** 在 t1 的目录里开的 shell */
const shellT1 = {
  id: "sh-1",
  kind: "shell",
  taskId: "t1",
  cwd: "/w/fe",
  title: "fe",
  alive: true,
  createdAt: "2026-11-26T11:00:00.000Z",
};
const withTerminal = (alive: boolean) => ({
  [`GET ${B}/tasks/t1`]: { body: { ...detail, terminal: { alive } } },
  [`POST ${B}/tasks/t1/terminal/close`]: { body: { ok: true } },
});

/** 终端里停着一个等你答的框：对话里就地展开画面 */
const withTerminalDialog = (alive: boolean) => ({
  ...withTerminal(alive),
  [`GET ${B}/tasks/t1`]: {
    body: {
      ...detail,
      task: {
        ...task,
        terminalDialog: { from: "opsdesk", text: "确认写入？", at: task.createdAt },
      },
      terminal: { alive },
    },
  },
});

/** 终端连上了：状态字（连接中、已关闭）只在没连着时出现 */
const terminalLive = (app: Awaited<ReturnType<typeof open>>) =>
  app.waitUntil(() => app.shows("id:task-terminal") && !app.shows("id:terminal-status"));

const termText = (app: Awaited<ReturnType<typeof open>>) =>
  app.texts().join("\n");

test("a task that ran in a terminal shows its live terminal in the drawer, and typing reaches it", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(withTerminalDialog(true)),
    width: 1200,
    height: 800,
  });
  await openT1Terminal(app);
  await terminalLive(app);
  await app.waitUntil(() => termText(app).includes("正在看导出字段的来源"));
  await app.type("id:task-terminal", "ls");
  // 假 agentd 把打进去的字回显：说明输入经 pty-input 发到了 agentd
  await app.waitUntil(() => /> ?ls/.test(termText(app)));
  // 已完成的任务终端还活着：可以手动关掉
  await app.press("id:terminal-close");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (r) => r.method === "POST" && r.url === `${B}/tasks/t1/terminal/close`,
      ),
  );
});

test("pressing a web address in the terminal opens it; pressing beside it does not", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(withTerminalDialog(true)),
    width: 1200,
    height: 800,
  });
  await openT1Terminal(app);
  await terminalLive(app);
  await app.type("id:task-terminal", "http://localhost:8010/ ok");
  await app.waitUntil(() => termText(app).includes("localhost:8010"));
  const box = (await app.layout("id:task-terminal"))!;
  const line = (await app.layout("text:/localhost:8010/"))!;
  const y = line.y + line.height / 2 - box.y;
  // 等宽字约 7.8 点一列：「> 」后面是网址，到第 24 列为止
  await app.press("id:task-terminal", { position: { x: 7.8 * 26, y } });
  await app.wait(100);
  expect(app.openedUrls()).toEqual([]);
  await app.press("id:task-terminal", { position: { x: 7.8 * 10, y } });
  await app.waitUntil(() => app.openedUrls().length > 0);
  expect(app.openedUrls()).toEqual(["http://localhost:8010/"]);
});

test("closing the terminal drawer and reopening it keeps the live terminal as it was, without reconnecting", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(withTerminalDialog(true)),
    width: 1200,
    height: 800,
  });
  await openT1Terminal(app);
  await terminalLive(app);
  await app.type("id:task-terminal", "ls");
  await app.waitUntil(() => /> ?ls/.test(termText(app)));
  await app.press("id:chat-screen-close");
  await app.waitUntil(() => !app.shows("id:chat-screen"));
  expect(app.shows("id:task-terminal")).toBe(false);
  await app.press("id:chat-dialog-screen");
  await app.waitFor("id:task-terminal");
  // 重连的话 agentd 会带 reset 整段回放，回显的 ls 就没了；状态也不会先闪「连接终端…」
  expect(app.shows("text:连接终端…")).toBe(false);
  expect(app.shows("id:task-terminal")).toBe(true);
  expect(/> ?ls/.test(termText(app))).toBe(true);
});

test("a shell is a tab of its own beside the conversation: only the terminal shows, and it keeps its screen", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/terminals?task=t1`]: { body: [shellT1] },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.press("id:wt-shell-sh-1");
  await terminalLive(app);
  // 看终端时就只有终端：对话的标题、页签、输入框都不在
  expect(app.shows("id:task-title")).toBe(false);
  expect(app.shows("id:tab-chat")).toBe(false);
  expect(app.shows("id:chat-input")).toBe(false);
  await app.type("id:task-terminal", "pwd");
  await app.waitUntil(() => /pwd/.test(termText(app)));
  await app.press("id:wt-tab-t1");
  await app.waitFor("id:chat-input");
  expect(app.shows("id:task-terminal")).toBe(false);
  await app.press("id:wt-shell-sh-1");
  expect(app.shows("text:连接终端…")).toBe(false);
  expect(/pwd/.test(termText(app))).toBe(true);
  expect(app.count("id:task-terminal")).toBe(1);
});

test("switching away from chat and back keeps where you scrolled to, without reloading the transcript", async () => {
  const msgs = Array.from({ length: 60 }, (_, i) =>
    i % 2
      ? {
          type: "assistant",
          message: { content: [{ type: "text", text: `回复 ${i}` }] },
        }
      : { type: "user", message: { content: `消息 ${i}` } },
  );
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/terminals?task=t1`]: { body: [shellT1] },
      [`GET ${B}/tasks/t1`]: {
        body: {
          ...detail,
          terminal: { alive: true },
          transcriptTotal: msgs.length,
        },
      },
      [`GET ${B}/tasks/t1/transcript*`]: (r: { url?: string }) => {
        const offset = Number(
          new URL(String(r.url)).searchParams.get("offset") ?? 0,
        );
        return {
          body: {
            total: msgs.length,
            entries: msgs
              .slice(offset, offset + 100)
              .map((message, i) => ({
                seq: offset + i,
                at: "2026-11-26T10:00:00.000Z",
                message,
              })),
          },
        };
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("text:回复 59");
  await app.waitFor("id:chat-to-top");
  await app.press("id:chat-to-top");
  await app.waitFor("id:chat-to-bottom");
  await app.waitUntil(() => !app.layout("text:消息 0")?.clipped);
  await app.wait(500);
  const y = app.layout("text:消息 0")!.y;
  const loads = () =>
    app.requests().filter((r) => r.url.startsWith(`${B}/tasks/t1/transcript`))
      .length;
  const before = loads();
  await app.press("id:wt-shell-sh-1");
  await app.waitFor("id:task-terminal");
  expect(app.shows("id:chat-list")).toBe(false);
  await app.press("id:wt-tab-t1");
  await app.waitFor("id:chat-list");
  await app.wait(500);
  expect(app.layout("text:消息 0")!.y).toBe(y);
  expect(app.shows("id:chat-to-bottom")).toBe(true);
  expect(loads()).toBe(before);
});

test("jumping again to the conversation already open goes back to the very bottom, also from its terminal", async () => {
  const msgs = Array.from({ length: 60 }, (_, i) =>
    i % 2
      ? { type: "assistant", message: { content: [{ type: "text", text: `回复 ${i}` }] } }
      : { type: "user", message: { content: `消息 ${i}` } },
  );
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/terminals?task=t1`]: { body: [shellT1] },
      [`GET ${B}/tasks/t1`]: {
        body: { ...detail, terminal: { alive: true }, transcriptTotal: msgs.length },
      },
      [`GET ${B}/tasks/t1/transcript*`]: {
        body: {
          total: msgs.length,
          entries: msgs.map((message, seq) => ({ seq, at: "2026-11-26T10:00:00.000Z", message })),
        },
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("text:回复 59");
  // ctrl+6：t1 有件事等你决定，点提醒就是跳到 t1
  await app.keyboard.press("ctrl+6");
  const jump = async () => {
    await app.press("id:reminder-bell");
    await app.press("id:reminder-d:d1");
  };
  const up = async () => {
    await app.press("id:chat-to-top");
    await app.waitUntil(() => !app.layout("text:消息 0")?.clipped);
    await app.wait(500);
    expect(app.shows("id:chat-to-bottom")).toBe(true);
  };
  const atEnd = async () => {
    await app.wait(500);
    const list = app.layout("id:chat-list")!;
    expect(list.y + list.height).toBeLessThanOrEqual(app.layout("id:chat-input")!.y);
    expect(app.shows("id:chat-to-bottom")).toBe(false);
  };
  await up();
  await jump();
  await atEnd();
  await up();
  await app.press("id:wt-shell-sh-1");
  await app.waitFor("id:task-terminal");
  await jump();
  await atEnd();
});

test("opening a long conversation lands on the very bottom and stays there while pages and markdown are still laying out", async () => {
  const long = (i: number) =>
    Array.from({ length: 6 }, (_, k) => `第 ${i}-${k} 段：**说明**\n\n- 甲\n- 乙\n\n\`\`\`ts\nconst a = ${k}\n\`\`\``).join("\n\n");
  const total = 1300;
  const msgs = Array.from({ length: total }, (_, i) =>
    i % 10
      ? { type: "assistant", message: { content: [{ type: "text", text: i === total - 1 ? "最后一条回复" : i % 3 ? `回复 ${i}` : long(i) }] } }
      : { type: "user", message: { content: `消息 ${i}` } },
  );
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/tasks/t1`]: {
        body: { ...detail, terminal: { alive: true }, transcriptTotal: total },
      },
      [`GET ${B}/tasks/t1/transcript*`]: (r: { url?: string }) => {
        const offset = Number(new URL(String(r.url)).searchParams.get("offset") ?? 0);
        return {
          body: {
            total,
            entries: msgs.slice(offset, offset + 500).map((message, i) => ({ seq: offset + i, at: "2026-11-26T10:00:00.000Z", message })),
          },
        };
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("text:最后一条回复");
  await app.wait(1500);
  expect(app.layout("text:最后一条回复")?.clipped).toBeFalsy();
  expect(app.shows("id:chat-to-bottom")).toBe(false);
  // 自己翻上去就不再拽回来；点「滚到底部」能回到底
  await app.press("id:chat-to-top");
  await app.waitFor("id:chat-to-bottom");
  await app.waitUntil(() => !app.layout("text:消息 0")?.clipped);
  await app.wait(500);
  expect(app.layout("text:消息 0")?.clipped).toBeFalsy();
  await app.press("id:chat-to-bottom");
  await app.waitUntil(() => !app.layout("text:最后一条回复")?.clipped);
  await app.waitUntil(() => !app.shows("id:chat-to-bottom"));
}, 60000);

test("a long conversation only renders rows near the viewport, and what you expanded stays expanded after scrolling away", async () => {
  const total = 600;
  const msgs = Array.from({ length: total }, (_, i) =>
    i === 1 || i === 301
      ? { type: "assistant", message: { content: [{ type: "tool_use", id: `u${i}`, name: "Bash", input: { command: `echo ${i}` } }] } }
      : i % 2
        ? { type: "assistant", message: { content: [{ type: "text", text: `回复 ${i}` }] } }
        : { type: "user", message: { content: `消息 ${i}` } },
  );
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/tasks/t1`]: { body: { ...detail, terminal: { alive: true }, transcriptTotal: total } },
      [`GET ${B}/tasks/t1/transcript*`]: {
        body: { total, entries: msgs.map((message, seq) => ({ seq, at: "2026-11-26T10:00:00.000Z", message })) },
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor(`text:回复 ${total - 1}`);
  // 六百条只画眼前那一屏附近的
  expect(app.texts().filter((t) => /^(消息|回复) \d+$/.test(t)).length).toBeLessThan(100);
  await app.press("id:chat-to-top");
  await app.waitFor("id:tools-1-0");
  await app.wait(500);
  await app.press("id:tools-1-0");
  await app.waitFor("id:tool-u1");
  await app.press("id:chat-to-bottom");
  await app.waitFor(`text:回复 ${total - 1}`);
  await app.waitUntil(() => app.count("id:tools-1-0") === 0);
  await app.press("id:chat-to-top");
  await app.waitFor("id:tools-1-0");
  // 还开着；行被回收给别的消息用过，也没把展开带给别人
  await app.waitFor("id:tool-u1");
  expect(app.count("id:tool-u301")).toBe(0);
});

test("scrolled past your question, a bar on top shows it and jumps back to it", async () => {
  const long = Array.from({ length: 40 }, (_, i) => `第 ${i} 段说明`).join("\n\n");
  const msgs = [
    { type: "user", message: { content: "第一个问题" } },
    { type: "assistant", message: { content: [{ type: "text", text: long }] } },
    { type: "user", message: { content: "第二个问题：筛选项要占一整行" } },
    { type: "assistant", message: { content: [{ type: "text", text: long }] } },
  ];
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/tasks/t1`]: {
        body: { ...detail, terminal: { alive: true }, transcriptTotal: msgs.length },
      },
      [`GET ${B}/tasks/t1/transcript*`]: {
        body: {
          total: msgs.length,
          entries: msgs.map((message, seq) => ({ seq, at: "2026-11-26T10:00:00.000Z", message })),
        },
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-asked");
  await app.waitFor("id:chat-asked >> text:第二个问题：筛选项要占一整行");
  await app.press("id:chat-asked");
  await app.waitUntil(() => !app.layout("text:第二个问题：筛选项要占一整行")?.clipped);
  await app.wait(500);
  // 跳回去之后那条就在眼前，顶上换成更早的那条
  await app.waitFor("id:chat-asked >> text:第一个问题");
  await app.press("id:chat-to-top");
  await app.waitUntil(() => !app.shows("id:chat-asked"));
});

test("a closed terminal replays its output read-only", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(withTerminalDialog(true)),
    width: 1200,
    height: 800,
  });
  await openT1Terminal(app);
  await terminalLive(app);
  await app.keyboard.press("ctrl+t");
  await app.waitFor("text:终端已关闭：下面是留下的输出");
  expect(app.shows("id:terminal-close")).toBe(false);
  expect(termText(app)).toContain("正在看导出字段的来源");
});

test("a closed claude terminal can be reopened on the same session through agentd", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminalDialog(false),
      [`POST ${B}/tasks/t1/terminal/open`]: {
        body: { ok: true, result: "reopened" },
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1Terminal(app);
  await app.keyboard.press("ctrl+t");
  await app.waitFor("text:终端已关闭：下面是留下的输出");
  await app.press("id:terminal-reopen");
  await app.waitUntil(() =>
    app
      .requests()
      .some(
        (r) => r.method === "POST" && r.url === `${B}/tasks/t1/terminal/open`,
      ),
  );
});

test("a dialog without numbered options opens the claude screen right in the chat, and it folds away", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(withTerminalDialog(true)),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-dialog");
  expect(app.shows("id:tab-overview")).toBe(false);
  // 会话就是会话：对话里没有终端子页签
  expect(app.shows("id:tab-terminal")).toBe(false);
  await app.waitFor("id:chat-screen");
  await app.waitFor("id:task-terminal");
  await app.press("id:chat-screen-close");
  await app.waitUntil(() => !app.shows("id:chat-screen"));
  // 收起后还在对话页
  expect(app.shows("id:chat-input")).toBe(true);
});

test("＋ asks for a conversation or a terminal; a terminal opens as its own tab in the task directory, and its ✕ removes it", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/terminals?task=t1`]: { body: [] },
      [`POST ${B}/terminals`]: { status: 201, body: shellT1 },
      [`DELETE ${B}/terminals/sh-1`]: { body: { ok: true } },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-input");
  expect(app.shows("id:tab-terminal")).toBe(false);
  // 光标原来在对话输入框里：新终端要把它抢过来
  await app.type("id:chat-input", "半句话");
  // 不挂 worktree 的任务开不了新对话，菜单里只有终端
  await app.press("id:wt-tab-new");
  expect(app.menu()!.map((m) => m.label)).toEqual(["新终端"]);
  await app.chooseMenuItem("新终端");
  await app.waitFor("id:wt-shell-sh-1");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/terminals`);
  expect(JSON.parse(String(post?.body))).toEqual({ taskId: "t1" });
  await terminalLive(app);
  // 新开的一出来就有焦点：不点终端直接敲键就进去
  for (const k of ["p", "w", "d"]) await app.keyboard.press(k);
  await app.waitUntil(() => /pwd/.test(termText(app)));
  await app.press("id:wt-shell-close-sh-1");
  await app.waitUntil(() => !app.shows("id:wt-shell-sh-1"));
  // 关掉正在看的终端，回到对话
  await app.waitFor("id:chat-input");
});

test("a worktree's terminals stay on the strip whichever conversation you look at, even one opened from a removed conversation", async () => {
  const p = "/w/fe-wt/feat-t";
  const ws = { path: p, repo: "fe", repoPath: "/w/fe", branch: "feat/t", exists: true };
  const a = { ...task, id: "wa", prompt: "甲对话", status: "done", cwd: p, workspace: ws };
  const b = { ...a, id: "wb", prompt: "乙对话" };
  const old = { ...shellT1, id: "sh-old", taskId: "gone", cwd: p };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?sidebar=1`]: { body: [a, b] },
      [`GET ${B}/tasks/wa`]: { body: { ...detail, task: a } },
      [`GET ${B}/tasks/wb`]: { body: { ...detail, task: b } },
      [`GET ${B}/terminals?task=wa`]: { body: [] },
      [`GET ${B}/terminals?task=wb`]: { body: [] },
      [`GET ${B}/terminals?cwd=${encodeURIComponent(p)}`]: { body: [old] },
      [`POST ${B}/terminals`]: { status: 201, body: { ...old, id: "sh-new", taskId: "wa" } },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:side-repo-fe");
  if (!app.shows(`id:side-group-${p}`)) await app.press("id:side-repo-fe");
  await app.press(`id:side-group-${p}`);
  await app.press("id:wt-tab-wa");
  await app.waitFor("id:wt-shell-sh-old");
  await app.press("id:wt-tab-new");
  expect(app.menu()!.map((m) => m.label)).toEqual(["新对话", "新终端"]);
  await app.chooseMenuItem("新终端");
  await app.waitFor("id:wt-shell-sh-new");
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/terminals`);
  expect(JSON.parse(String(post?.body))).toEqual({ taskId: "wa", cwd: p });
  await app.waitFor("id:task-terminal");
  await app.press("id:wt-tab-wb");
  await app.waitFor("id:chat-input");
  expect(app.shows("id:wt-shell-sh-old")).toBe(true);
  await app.press("id:wt-shell-sh-new");
  await app.waitFor("id:task-terminal");
  // 看着终端时在侧边栏点这个 worktree：回到对话
  await app.press(`id:side-group-${p}`);
  await app.waitFor("id:chat-input");
  expect(app.shows("id:task-terminal")).toBe(false);
});

test("a worktree without conversations can open terminals too, and they follow into its first conversation", async () => {
  const p = "/w/fe-wt/idle";
  const ws = { path: p, repo: "fe", repoPath: "/w/fe", branch: "feat/idle", exists: true };
  const first = { ...task, id: "wf", prompt: "第一句", status: "done", cwd: p, workspace: ws };
  const sh = { ...shellT1, id: "sh-idle", taskId: null, cwd: p, title: "idle" };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?sidebar=1`]: { body: [] },
      [`GET ${B}/branches`]: {
        body: [
          { ...ws, isMain: false, mr: null, base: null, ahead: null, behind: null, dirty: 0, lastCommitAt: "2026-11-20T10:00:00.000Z", lastSubject: null },
        ],
      },
      [`GET ${B}/terminals`]: { body: [] },
      [`GET ${B}/terminals?cwd=${encodeURIComponent(p)}`]: { body: [] },
      [`GET ${B}/terminals?task=wf`]: { body: [] },
      [`POST ${B}/terminals`]: { status: 201, body: sh },
      [`DELETE ${B}/terminals/sh-idle`]: { body: { ok: true } },
      [`POST ${B}/tasks`]: { status: 201, body: first },
      [`GET ${B}/tasks/wf`]: { body: { ...detail, task: first } },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await app.waitFor(`id:side-group-${p}`);
  await app.press(`id:side-group-${p}`);
  await app.waitFor("id:new-chat-input");
  await app.type("id:new-chat-input", "第一句");
  await app.press("id:wt-tab-new");
  await app.chooseMenuItem("新终端");
  await app.waitFor("id:wt-shell-sh-idle");
  await app.waitFor("id:task-terminal");
  const post = app.requests().find((r) => r.method === "POST" && r.url === `${B}/terminals`);
  expect(JSON.parse(String(post?.body))).toEqual({ cwd: p });
  expect(app.shows("id:new-chat-input")).toBe(false);
  // 它归这个 worktree，不混进全局终端页
  await app.press("id:nav-terminal");
  await app.waitFor("id:term-add");
  expect(app.shows("id:term-tab-sh-idle")).toBe(false);
  await app.press(`id:side-group-${p}`);
  await app.waitFor("id:new-chat-input");
  await app.press("id:wt-shell-sh-idle");
  await app.waitFor("id:task-terminal");
  // 切回新对话，敲的字还在；发出去后终端跟到这条对话的页签栏上
  await app.press("id:wt-tab-draft");
  await app.waitFor("id:new-chat-input");
  await app.press("id:new-chat-send");
  await app.waitFor("id:wt-tab-wf");
  await app.press("id:wt-shell-sh-idle");
  await app.waitFor("id:task-terminal");
  await app.press("id:wt-shell-close-sh-idle");
  await app.waitFor("id:chat-input");
});

test("failed rows in 待你处理 can be deleted one by one or in a batch", async () => {
  const today = new Date().toISOString();
  const item = (id: number, taskId: string | null, text: string) => ({
    id,
    at: today,
    kind: "task_failed",
    taskId,
    source: "adhoc",
    text,
    link: null,
  });
  const items = [
    item(203, "tc", "第三个失败"),
    item(202, "tb", "第二个失败"),
    item(201, "ta", "第一个失败"),
  ];
  const asked: number[][] = [];
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/activity*`]: { body: items },
      [`POST ${B}/activity/dismiss`]: (r) => {
        const { ids } = JSON.parse(String(r.body)) as { ids: number[] };
        asked.push(ids);
        return {
          body: items
            .filter((a) => ids.includes(a.id))
            .map((a) => ({ ...a, dismissed: true })),
        };
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("text:第三个失败");
  await app.press("id:today-attention-delete-203");
  await app.waitFor("text:第三个失败", { state: "gone" });
  expect(asked).toEqual([[203]]);
  expect(app.shows("id:today-attention-delete-picked")).toBe(false);
  await app.press("id:today-attention-check-202");
  await app.waitFor("text:已选 1 条");
  await app.press("id:today-attention-check-all");
  await app.waitFor("text:删除所选 2");
  await app.press("id:today-attention-delete-picked");
  await app.waitFor("text:今天没有要你处理的事。");
  expect(asked[1].sort()).toEqual([201, 202]);
});

test("failed rows in 待你处理 can be rerun one by one or in a batch, and leave the list once queued", async () => {
  const today = new Date().toISOString();
  const item = (id: number, taskId: string, text: string) => ({
    id,
    at: today,
    kind: "task_failed",
    taskId,
    source: "slack",
    text,
    link: null,
  });
  const items = [
    item(303, "rc", "第三个卡住"),
    item(302, "rb", "第二个卡住"),
    item(301, "ra", "第一个卡住"),
  ];
  const failed = (id: string) => ({
    ...task,
    id,
    prompt: `任务 ${id}`,
    status: "failed",
    error: "卡住",
  });
  const retried: string[] = [];
  const retryRoute = (id: string) => () => {
    retried.push(id);
    return { body: { ...failed(id), status: "queued", error: null } };
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/activity*`]: { body: items },
      ...Object.fromEntries(
        ["ra", "rb", "rc"].flatMap((id) => [
          [
            `GET ${B}/tasks/${id}`,
            { body: { task: failed(id), actions: [], transcriptTotal: 0 } },
          ],
          [`POST ${B}/tasks/${id}/retry`, retryRoute(id)],
        ]),
      ),
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:today-attention-retry-303");
  await app.press("id:today-attention-retry-303");
  await app.waitFor("id:today-attention-303", { state: "gone" });
  expect(retried).toEqual(["rc"]);
  await app.press("id:today-attention-check-all");
  await app.waitFor("text:重新运行所选 2");
  await app.press("id:today-attention-retry-picked");
  await app.waitUntil(
    () =>
      !app.shows("id:today-attention-301") &&
      !app.shows("id:today-attention-302"),
  );
  expect(retried.slice(1).sort()).toEqual(["ra", "rb"]);
});

test("a task with a claude terminal opens on the chat: transcript as bubbles, sending goes to agentd", async () => {
  const msgs = [
    { type: "user", message: { content: "把导出字段改成中文" } },
    {
      type: "user",
      isMeta: true,
      message: { content: "<system-reminder>x</system-reminder>" },
    },
    {
      type: "assistant",
      message: {
        content: [
          { type: "text", text: "先看一下字段定义。" },
          {
            type: "tool_use",
            name: "Bash",
            input: { command: "git grep anti_social" },
          },
        ],
      },
    },
    {
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            name: "Read",
            input: { file_path: "/w/fe/a.ts" },
          },
        ],
      },
    },
    {
      type: "user",
      message: { content: [{ type: "tool_result", content: "ok" }] },
    },
    {
      type: "assistant",
      message: { content: [{ type: "text", text: "改好了，**两处**。" }] },
    },
  ];
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/tasks/t1/transcript*`]: {
        body: {
          total: msgs.length,
          entries: msgs.map((message, seq) => ({
            seq,
            at: "2026-11-26T10:00:00.000Z",
            message,
          })),
        },
      },
      [`POST ${B}/tasks/t1/message`]: { body: { ok: true, result: "sent" } },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-input");
  await app.waitFor("text:把导出字段改成中文");
  await app.waitFor("text:用了 2 次工具：Bash、Read");
  expect(app.texts().some((t) => t.includes("system-reminder"))).toBe(false);
  expect(app.texts().some((t) => t === "ok")).toBe(false);
  await app.type("id:chat-input", "再加个单测");
  await app.press("id:chat-send");
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => r.method === "POST" && r.url === `${B}/tasks/t1/message`),
  );
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/tasks/t1/message`);
  expect(JSON.parse(String(post?.body))).toEqual({ text: "再加个单测" });
});

test("links in the chat are clickable: MR numbers whose URL came up, bare URLs, in replies and in what you said", async () => {
  const mr = "https://gitlab.example/fe/web/-/merge_requests/1915";
  const msgs = [
    { type: "user", message: { content: "看 https://example.com/wiki?a=1 还有没迁移的吗" } },
    { type: "assistant", message: { content: [{ type: "text", text: `建好了：${mr}` }] } },
    { type: "assistant", message: { content: [{ type: "text", text: "- review 并合入 MR !1915，合入后发 canary3" }] } },
  ];
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/tasks/t1/transcript*`]: {
        body: {
          total: msgs.length,
          entries: msgs.map((message, seq) => ({ seq, at: "2026-11-26T10:00:00.000Z", message })),
        },
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("text:MR !1915");
  await app.press("text:MR !1915");
  await app.press("text:https://example.com/wiki?a=1");
  await app.waitUntil(() => app.openedUrls().length === 2);
  expect(app.openedUrls()).toEqual([mr, "https://example.com/wiki?a=1"]);
});

test("a decision waiting on this task shows as a card in its chat and can be answered there", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`POST ${B}/decisions/d1`]: { body: { id: "d1", status: "answered" } },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-input");
  await app.keyboard.press("ctrl+6");
  await app.waitFor("id:chat-decision-d1");
  await app.waitFor("text:等你决定：要不要答应周五上线？");
  await app.keyboard.press("ctrl+0");
  await app.waitFor("id:chat-decision-d2");
  await app.press("id:decision-instruct-d1");
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => r.method === "POST" && r.url === `${B}/decisions/d1`),
  );
  await app.waitUntil(() => !app.shows("id:chat-decision-d1"));
});

test("a card already closed (you replied in Slack yourself) stays in the chat with how it closed and the suggested reply", async () => {
  const closed = {
    id: "dc1",
    taskId: "t1",
    source: "slack",
    question: "代码模式没生效，算 bug 还是按设计？",
    context: "Cathy 回归时说代码模式没生效",
    suggestion: "代码模式是手写 HTML，缩进请写 &nbsp;",
    replyTarget: null,
    workspace: null,
    openQuestions: [],
    status: "answered",
    from: "Cathy",
    answer: { action: "replied", text: "代码模式不是这么加空格的" },
    createdAt: "2026-12-15T06:14:35.020Z",
    answeredAt: "2026-12-15T06:14:40.287Z",
  };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/decisions*`]: (r: { url?: string }) => ({
        body: String(r.url).includes("task=t1") ? [closed] : [],
      }),
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-closed-decision-dc1");
  await app.waitFor("text:卡片：代码模式没生效，算 bug 还是按设计？");
  await app.waitFor(
    "text:你已在 Slack 亲自回复：「代码模式不是这么加空格的」，卡片自动收起",
  );
  expect(app.shows("id:chat-closed-decision-dc1-suggestion")).toBe(false);
  await app.press("id:chat-closed-decision-dc1-toggle");
  await app.waitFor("id:chat-closed-decision-dc1-suggestion");
  await app.waitFor("id:chat-closed-decision-dc1-suggestion-copy");
});

test("a command in a reply can be copied with one press on its code block", async () => {
  const cmd = "~/bin/nsh run tests/demo/TypingDemoApp.tsx --port 7445";
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/tasks/t1/transcript*`]: {
        body: {
          total: 1,
          entries: [
            {
              seq: 0,
              at: "2026-12-15T10:00:00.000Z",
              message: {
                type: "assistant",
                message: { content: [{ type: "text", text: `重新启动：\n\n\`\`\`bash\n${cmd}\n\`\`\`` }] },
              },
            },
          ],
        },
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-msg-0-0");
  await app.press("label:复制代码");
  await app.waitUntil(() => app.clipboard()?.trimEnd() === cmd);
});

test("a closed card sits where it came up in the conversation, not stuck under the latest message, and is marked handled", async () => {
  const closed = {
    id: "dc2",
    taskId: "t1",
    source: "slack",
    question: "要不要补掉那 15 条？",
    context: "",
    suggestion: null,
    replyTarget: null,
    workspace: null,
    openQuestions: [],
    status: "answered",
    from: null,
    answer: { action: "instruct", text: "补掉" },
    createdAt: "2026-12-15T10:05:00.000Z",
    answeredAt: "2026-12-15T10:06:00.000Z",
  };
  const msgs = [
    { at: "2026-12-15T10:00:00.000Z", type: "assistant", text: "先查一下" },
    { at: "2026-12-15T10:10:00.000Z", type: "assistant", text: "补完了，已推送" },
  ];
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/decisions*`]: (r: { url?: string }) => ({
        body: String(r.url).includes("task=t1") ? [closed] : [],
      }),
      [`GET ${B}/tasks/t1/transcript*`]: {
        body: {
          total: msgs.length,
          entries: msgs.map((m, seq) => ({
            seq,
            at: m.at,
            message: { type: m.type, message: { content: [{ type: "text", text: m.text }] } },
          })),
        },
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-closed-decision-dc2");
  await app.waitFor("id:chat-closed-decision-dc2-badge");
  await app.waitFor("text:补完了，已推送");
  const y = (s: string) => app.layout(s)!.y;
  expect(y("id:chat-msg-0-0")).toBeLessThan(y("id:chat-closed-decision-dc2"));
  expect(y("id:chat-closed-decision-dc2")).toBeLessThan(y("id:chat-msg-1-0"));
});

test("a dialog waiting in the terminal shows as a confirm card in chat; allowing answers it through agentd", async () => {
  const pending = {
    tool: "mcp__plugin_slack_slack__slack_send_message",
    toolUseId: "u1",
    reason:
      "要用你的身份在 Slack 发消息（不是 reply_slack 回当前会话），确认后才会发出",
    detail: "channel_id: U123\nmessage: 你好，想要一下技术文档",
    at: "2026-11-26T10:05:00.000Z",
  };
  const waiting = { ...task, status: "running", pendingConfirm: pending };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks/t1`]: {
        body: { ...detail, task: waiting, terminal: { alive: true } },
      },
      [`GET ${B}/tasks/t1/transcript*`]: { body: { total: 0, entries: [] } },
      [`POST ${B}/tasks/t1/confirm`]: {
        body: { ok: true, task: { ...waiting, pendingConfirm: null } },
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-confirm");
  await app.waitFor("text:等你确认：slack_send_message");
  expect(app.texts().some((t) => t.includes("你好，想要一下技术文档"))).toBe(
    true,
  );
  await app.press("id:chat-confirm-allow");
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => r.method === "POST" && r.url === `${B}/tasks/t1/confirm`),
  );
  const post = app.requests().find((r) => r.url === `${B}/tasks/t1/confirm`);
  expect(JSON.parse(String(post?.body))).toEqual({ allow: true });
});

test("an MCP form is filled in and answered right in the chat, without going to the terminal", async () => {
  const pending = {
    tool: "opsdesk",
    toolUseId: "form-1",
    reason: "MCP「opsdesk」要你确认后才会继续",
    detail: "即将修改菜单组 crm 的节点，写入线上环境：HK prod。",
    form: {
      from: "opsdesk",
      fields: [
        { name: "confirm", label: "今天就是发布日，确认写入线上", description: null, required: true, type: "boolean", default: null },
        { name: "count", label: "数量", description: null, required: false, type: "integer", default: null },
      ],
    },
    at: "2026-12-21T10:07:37.000Z",
  };
  const waiting = { ...task, status: "running", pendingConfirm: pending };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/tasks/t1`]: { body: { ...detail, transcriptTotal: 0, task: waiting, terminal: { alive: true } } },
      [`GET ${B}/tasks/t1/transcript*`]: { body: { total: 0, entries: [] } },
      [`POST ${B}/tasks/t1/confirm`]: { body: { ok: true, task: { ...waiting, pendingConfirm: null } } },
    }),
    width: 1200,
    height: 800,
  });
  const posts = () => app.requests().filter((r) => r.method === "POST" && r.url === `${B}/tasks/t1/confirm`);
  await openT1(app);
  await app.waitFor("id:chat-form");
  expect(app.shows("id:chat-confirm")).toBe(false);
  expect(app.shows("text:Claude 正在干活…")).toBe(false);
  expect(app.texts().some((t) => t.includes("写入线上环境：HK prod"))).toBe(true);
  // 必填没选：同意按不动
  expect(app.enabled("id:chat-form-accept")).toBe(false);
  await app.press("id:chat-form-confirm-true");
  await app.type("id:chat-form-count", "3");
  await app.press("id:chat-form-accept");
  await app.waitUntil(() => posts().length === 1);
  expect(JSON.parse(String(posts()[0].body))).toEqual({
    allow: true,
    form: { id: "form-1", values: { confirm: true, count: 3 } },
  });
});

test("a form an MCP server left in the terminal shows above the chat input; cancel presses Esc in the terminal", async () => {
  const dialog = {
    from: "opsdesk",
    text: "即将修改菜单组 crm 的节点 ops_task，写入线上环境：HK prod。\n❯ 今天就是发布日，确认写入线上 *: not set\nAccept",
    at: "2026-12-16T06:38:53.317Z",
  };
  // 这一轮已经说完了，表单是之后留在终端里的
  const waiting = { ...task, status: "waiting_you", terminalDialog: dialog };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/tasks/t1`]: {
        body: { ...detail, task: waiting, terminal: { alive: true } },
      },
      [`GET ${B}/tasks/t1/transcript*`]: { body: { total: 0, entries: [] } },
      [`POST ${B}/tasks/t1/message`]: { body: { ok: true, result: "sent" } },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-dialog");
  await app.waitFor("text:MCP「opsdesk」弹了个表单在等你填");
  await app.press("id:chat-dialog-screen");
  await app.waitFor("id:chat-dialog-text");
  expect(app.texts().some((t) => t.includes("写入线上环境：HK prod"))).toBe(true);
  // 提示条在输入框上面
  expect(app.layout("id:chat-dialog")!.y).toBeLessThan(app.layout("id:chat-input")!.y);
  await app.press("id:chat-dialog-cancel");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url === `${B}/tasks/t1/message`),
  );
  const post = app.requests().find((r) => r.url === `${B}/tasks/t1/message`);
  expect(JSON.parse(String(post?.body))).toEqual({ keys: "\x1b" });
});

/** t1 的对话内容：按会话日志的样子给 */
const withMsgs = (msgs: unknown[]) => ({
  [`GET ${B}/tasks/t1/transcript*`]: {
    body: { total: msgs.length, entries: msgs.map((message, seq) => ({ seq, at: "2026-11-26T10:00:00.000Z", message })) },
  },
});
const use = (id: string, name: string, input: unknown) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, content: unknown, o: { is_error?: boolean; toolUseResult?: unknown } = {}) => ({
  type: "user",
  toolUseResult: o.toolUseResult,
  message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error: o.is_error }] },
});

test("numbered options of a claude dialog are buttons in the chat, answered against that very dialog", async () => {
  const dialog = { from: null, text: "要覆盖吗？\n❯ 1. 覆盖\n2. 换个名字\n3. 不要", at: "2026-12-16T06:38:53.317Z" };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/tasks/t1`]: { body: { ...detail, task: { ...task, status: "running", terminalDialog: dialog }, terminal: { alive: true } } },
      [`POST ${B}/tasks/t1/message`]: { body: { ok: true, result: "sent" } },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-dialog-option-3");
  // 有按钮可点就不展开画面
  expect(app.shows("id:chat-screen")).toBe(false);
  await app.press("id:chat-dialog-option-2");
  const posts = () => app.requests().filter((r) => r.method === "POST" && r.url === `${B}/tasks/t1/message`);
  await app.waitUntil(() => posts().length === 1);
  expect(JSON.parse(String(posts()[0].body))).toEqual({ keys: "2", dialog: dialog.at });
});

test("a run that could not start shows the reason and the undelivered message in the chat, with retry right there", async () => {
  const failed = { ...task, status: "failed", error: "启动 claude 失败：agentd 的安装目录不在了（/old）", resumePrompt: "继续" };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(false),
      ...withMsgs([{ type: "assistant", message: { content: [{ type: "text", text: "上一轮的回答" }] } }]),
      [`GET ${B}/tasks/t1`]: { body: { ...detail, task: failed, terminal: { alive: false } } },
      [`POST ${B}/tasks/t1/retry`]: { body: { ...failed, status: "queued", error: null } },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-failed");
  expect(app.texts().some((t) => t.includes("agentd 的安装目录不在了"))).toBe(true);
  expect(app.shows("id:chat-undelivered")).toBe(true);
  expect(app.shows("text:没跑起来，刚才的话还没送到")).toBe(true);
  expect(app.shows("id:chat-failed-screen")).toBe(false);
  await app.press("id:chat-failed-retry");
  await app.waitUntil(() => app.requests().some((r) => r.method === "POST" && r.url === `${B}/tasks/t1/retry`));
  await app.waitUntil(() => !app.shows("id:chat-failed"));
});

test("tool calls in the chat open to their command output, errors and file diffs", async () => {
  const long = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n");
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      ...withMsgs([
        use("a", "Bash", { command: "npm test" }),
        result("a", `\x1b[32m${long}\x1b[39m`),
        use("b", "Bash", { command: "false" }),
        result("b", "Exit code 1\nboom", { is_error: true }),
        use("c", "Edit", { file_path: "/w/fe/a.ts" }),
        result("c", "The file has been updated", { toolUseResult: { filePath: "/w/fe/a.ts", structuredPatch: [{ lines: [" x", "-old", "+new"] }] } }),
      ]),
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("text:用了 3 次工具：Bash、Edit");
  expect(app.shows("text:1 次出错")).toBe(true);
  await app.press("id:tools-0-0");
  await app.waitFor("id:tool-a-output");
  const has = (s: string) => app.texts().some((t) => t.includes(s));
  expect(has("line 4")).toBe(true);
  expect(has("line 5")).toBe(false);
  expect(has("boom")).toBe(true);
  expect(has("+new") && has("-old")).toBe(true);
  expect(has("The file has been updated")).toBe(false);
  await app.press("id:tool-a-more");
  await app.waitUntil(() => has("line 10"));
  expect(has("\x1b")).toBe(false);
});

test("the chat says which step is running, and shows what the terminal would: retries, command output, background results", async () => {
  const running = { ...task, status: "running" };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/tasks/t1`]: { body: { ...detail, task: running, terminal: { alive: true } } },
      ...withMsgs([
        { type: "system", subtype: "api_error", error: { formatted: "Connection dropped" }, retryAttempt: 1, maxRetries: 10 },
        { type: "system", subtype: "api_error", error: { formatted: "Connection dropped" }, retryAttempt: 2, maxRetries: 10 },
        { type: "user", message: { content: "<local-command-stdout>Total cost: $1.20</local-command-stdout>" } },
        { type: "user", message: { content: "<task-notification>\n<summary>Agent 查完了</summary>\n<result>没有遗漏</result>\n</task-notification>" } },
        use("z", "Bash", { command: "npm run build" }),
      ]),
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("text:正在跑 Bash：npm run build");
  const has = (s: string) => app.texts().some((t) => t.includes(s));
  expect(has("第 2 次")).toBe(true);
  expect(has("第 1 次")).toBe(false);
  expect(has("Total cost: $1.20")).toBe(true);
  expect(has("task-notification")).toBe(false);
  await app.press("id:chat-folded-3-0");
  await app.waitUntil(() => has("没有遗漏"));
});

test("a card raised mid-turn shows as waiting for you, not as still working, even before the turn ends", async () => {
  const card = {
    id: "dp1",
    taskId: "t1",
    source: "slack",
    question: "要不要新开 worktree 开发？",
    context: "",
    suggestion: null,
    replyTarget: null,
    workspace: null,
    openQuestions: [],
    status: "pending",
    from: null,
    answer: null,
    createdAt: "2026-12-16T02:49:43.247Z",
    answeredAt: null,
  };
  // 卡片发出来了，但这一轮还没收尾：任务仍是 running
  const running = { ...task, status: "running", cwd: "/w/fe-wt/feat-a" };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/tasks/t1`]: {
        body: { ...detail, task: running, terminal: { alive: true } },
      },
      [`GET ${B}/decisions*`]: (r: { url?: string }) => ({
        body: String(r.url).includes("status=pending") ? [card] : [],
      }),
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("text:它在等你回答上面的问题");
  expect(app.shows("text:Claude 正在干活…")).toBe(false);
  expect(app.shows("id:wt-tab-status-t1-spin")).toBe(false);
});

test("a Slack message waiting for confirmation can be edited on the card; the edited text goes to agentd", async () => {
  const pending = {
    tool: "mcp__plugin_slack_slack__slack_send_message",
    toolUseId: "u1",
    reason:
      "要用你的身份在 Slack 发消息（不是 reply_slack 回当前会话），确认后才会发出",
    detail: "channel_id: U123\nmessage: 小夏你好，我是后台前端",
    edit: {
      field: "message",
      value: "小夏你好，我是后台前端",
      rest: "channel_id: U123",
    },
    at: "2026-11-26T10:05:00.000Z",
  };
  const waiting = { ...task, status: "running", pendingConfirm: pending };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks/t1`]: {
        body: { ...detail, task: waiting, terminal: { alive: true } },
      },
      // 空会话会让对话页一直翻页拉取，跑久了撑爆测试宿主的内存：给它一条
      [`GET ${B}/tasks/t1/transcript*`]: {
        body: {
          total: 1,
          entries: [
            {
              seq: 0,
              at: "2026-11-26T10:00:00.000Z",
              message: {
                type: "assistant",
                message: { content: [{ type: "text", text: "我去问问小夏" }] },
              },
            },
          ],
        },
      },
      [`POST ${B}/tasks/t1/confirm`]: {
        body: { ok: true, task: { ...waiting, pendingConfirm: null } },
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-confirm-edit");
  await app.waitFor("text:允许");
  // 这页的 app.clear 会把测试宿主撑爆内存，改成在原文后面接着打字
  await app.type("id:chat-confirm-edit", "？");
  await app.waitFor("text:按改后的发");
  await app.waitFor("id:chat-confirm-reset");
  await app.press("id:chat-confirm-allow");
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => r.method === "POST" && r.url === `${B}/tasks/t1/confirm`),
  );
  const post = app.requests().find((r) => r.url === `${B}/tasks/t1/confirm`);
  expect(JSON.parse(String(post?.body))).toEqual({
    allow: true,
    edited: "小夏你好，我是后台前端？",
  });
});

test("switching worktree tabs swaps the whole task view: chat, title and status", async () => {
  const ws = {
    path: "/w/fe-wt/feat-a",
    repo: "fe",
    repoPath: "/w/fe",
    branch: "feat/a",
    exists: true,
  };
  const a1 = {
    ...task,
    id: "a1",
    prompt: "第一条任务",
    status: "done",
    workspace: ws,
    createdAt: "2026-11-26T09:00:00.000Z",
  };
  const a2 = {
    ...task,
    id: "a2",
    prompt: "第二条任务",
    status: "done",
    workspace: ws,
    createdAt: "2026-11-26T11:00:00.000Z",
  };
  const say = (text: string) => ({
    total: 1,
    entries: [
      {
        seq: 0,
        at: "2026-11-26T10:00:00.000Z",
        message: {
          type: "assistant",
          message: { content: [{ type: "text", text }] },
        },
      },
    ],
  });
  const term = { taskId: "x", alive: false };
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?sidebar=1`]: { body: [a1, a2] },
      [`GET ${B}/tasks/a1`]: {
        body: {
          task: a1,
          actions: [],
          transcriptTotal: 1,
          terminal: { ...term, taskId: "a1" },
        },
      },
      [`GET ${B}/tasks/a2`]: {
        body: {
          task: a2,
          actions: [],
          transcriptTotal: 1,
          terminal: { ...term, taskId: "a2" },
        },
      },
      [`GET ${B}/tasks/a1/transcript*`]: { body: say("一号的回答") },
      [`GET ${B}/tasks/a2/transcript*`]: { body: say("二号的回答") },
    }),
    width: 1200,
    height: 800,
  });
  await app.press("id:side-group-/w/fe-wt/feat-a");
  await app.waitFor("text:二号的回答");
  await app.press("id:wt-tab-a1");
  await app.waitFor("text:一号的回答");
  expect(app.shows("text:二号的回答")).toBe(false);
  await app.press("id:wt-tab-a2");
  await app.waitFor("text:二号的回答");
  expect(app.shows("text:一号的回答")).toBe(false);
});

test('pressing "N 个改动" in the sidebar expands the git panel; a file opens its diff as a main-area tab', async () => {
  const ws = {
    path: "/w/fe-wt/feat-a",
    repo: "fe",
    repoPath: "/w/fe",
    branch: "feat/a",
    exists: true,
  };
  const side = [
    { ...task, id: "a1", prompt: "修导出字段", status: "done", workspace: ws },
    { ...task, id: "a2", prompt: "再看看导入", status: "done", workspace: ws },
  ];
  let listing: unknown[] = [];
  const changes = [
    {
      file: "src/views/Detail.tsx",
      oldFile: null,
      status: "M",
      staged: false,
      additions: 12,
      deletions: 3,
    },
    {
      file: "src/views/New.tsx",
      oldFile: null,
      status: "U",
      staged: false,
      additions: 40,
      deletions: 0,
    },
    {
      file: "README.md",
      oldFile: null,
      status: "D",
      staged: false,
      additions: 0,
      deletions: 5,
    },
  ];
  listing = changes;
  const patch = (f: string) =>
    `diff --git a/${f} b/${f}\n--- a/${f}\n+++ b/${f}\n@@ -1,2 +1,2 @@\n-const a = 1\n+const a = 2\n keep\n`;
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?sidebar=1`]: { body: side },
      [`GET ${B}/tasks/a1`]: {
        body: { ...detail, task: side[0], actions: [], transcriptTotal: 0 },
      },
      [`GET ${B}/tasks/a1/transcript*`]: { body: { total: 0, entries: [] } },
      [`GET ${B}/tasks/a2`]: {
        body: { ...detail, task: side[1], actions: [], transcriptTotal: 0 },
      },
      [`GET ${B}/tasks/a2/transcript*`]: { body: { total: 0, entries: [] } },
      [`GET ${B}/branches`]: {
        body: [
          {
            path: ws.path,
            exists: true,
            branch: "feat/a",
            upstream: null,
            ahead: null,
            behind: null,
            dirty: 3,
            lastCommitAt: null,
            lastSubject: null,
          },
        ],
      },
      [`GET ${B}/changes?path=${encodeURIComponent(ws.path)}`]: () => ({
        body: listing,
      }),
      [`GET ${B}/changes/committed*`]: {
        body: {
          base: "origin/master",
          mergeBase: "abc1234",
          commits: 2,
          files: [
            {
              file: "src/views/Detail.tsx",
              oldFile: null,
              status: "M",
              staged: true,
              additions: 7,
              deletions: 1,
            },
            {
              file: "src/importer.tsx",
              oldFile: null,
              status: "A",
              staged: true,
              additions: 100,
              deletions: 0,
            },
          ],
        },
      },
      [`GET ${B}/changes/diff*`]: (r: { url?: string }) => {
        const file = new URL(String(r.url)).searchParams.get("file") ?? "";
        return {
          body: { file, diff: patch(file), binary: false, truncated: false },
        };
      },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await app.press("id:side-group-/w/fe-wt/feat-a");
  await app.waitFor("id:changes-view");
  // 收起：整栏没了，主工具栏右边留入口；侧边栏点「N 个改动」又展开，对话一直在
  await app.press("id:git-panel-close");
  await app.waitUntil(() => !app.shows("id:changes-view"));
  expect(app.shows("id:git-panel-open")).toBe(true);
  await app.hover("id:side-group-/w/fe-wt/feat-a");
  await app.waitFor("id:side-changes-/w/fe-wt/feat-a");
  await app.press("id:side-changes-/w/fe-wt/feat-a");
  await app.waitFor("id:changes-view");
  expect(app.shows("id:git-panel-open")).toBe(false);
  expect(app.shows("id:chat-input")).toBe(true);
  expect(app.shows("id:diff-pane")).toBe(false);
  expect(app.shows("text:feat/a")).toBe(true);
  // 目录在前且单链目录并成一行，文件按名排
  await app.waitFor("id:change-src/views/");
  expect(app.shows("id:change-src/views/Detail.tsx")).toBe(true);
  expect(app.shows("text:+12")).toBe(true);
  // 点文件：主区域换成它的 diff，多一个页签，右栏还在
  await app.press("id:change-README.md");
  await app.waitFor("id:diff-view");
  expect(app.texts("id:diff-file")).toEqual(["README.md"]);
  expect(app.shows("id:wt-tab-diff")).toBe(true);
  expect(app.shows("id:chat-input")).toBe(false);
  expect(app.shows("id:changes-view")).toBe(true);
  // 已提交的更改（MR 对比）单独一组：同名文件也能分开选，diff 带 merge-base
  expect(app.shows("text:对比 origin/master · 2 个提交")).toBe(true);
  expect(app.shows("id:change-committed:src/importer.tsx")).toBe(true);
  await app.press("id:change-committed:src/views/Detail.tsx");
  await app.waitFor("text:已提交 · origin/master");
  expect(
    app
      .requests()
      .some(
        (r) =>
          r.url.includes(
            `file=${encodeURIComponent("src/views/Detail.tsx")}`,
          ) && r.url.includes("since=abc1234"),
      ),
  ).toBe(true);
  // 折叠一组、折叠目录
  await app.press("id:changes-section-committed");
  await app.waitUntil(() => !app.shows("id:change-committed:src/importer.tsx"));
  await app.press("id:change-README.md");
  await app.waitFor("text:未提交");
  await app.press("id:change-src/views/");
  await app.waitUntil(() => !app.shows("id:change-src/views/New.tsx"));
  // 对话和 diff 来回切：不重拉清单
  const listed = () =>
    app.requests().filter((r) => r.url.startsWith(`${B}/changes?`)).length;
  const before = listed();
  await app.press("id:wt-tab-a1");
  await app.waitFor("id:chat-input");
  expect(app.shows("id:diff-pane")).toBe(false);
  await app.press("id:wt-tab-diff");
  await app.waitFor("id:diff-view");
  expect(app.texts("id:diff-file")).toEqual(["README.md"]);
  expect(listed()).toBe(before);
  // 换到同一个 worktree 的另一条对话：先看对话；diff 页签、折叠的目录都还在
  await app.press("id:wt-tab-a2");
  await app.waitFor("id:chat-input");
  expect(app.shows("id:diff-pane")).toBe(false);
  expect(app.shows("id:change-src/views/New.tsx")).toBe(false);
  await app.press("id:wt-tab-diff");
  await app.waitFor("id:diff-view");
  // git 状态变了会重拉；正在看的文件没改动了，diff 自己关上，回到对话
  listing = changes.filter((c) => c.file !== "README.md");
  await app.keyboard.press("ctrl+g");
  await app.waitUntil(() => !app.shows("id:change-README.md"));
  await app.waitFor("id:chat-input");
  expect(app.shows("id:wt-tab-diff")).toBe(false);
  // 正在看的文件提交了：接着看已提交的那份
  await app.press("id:change-src/views/");
  await app.press("id:change-src/views/Detail.tsx");
  await app.waitFor("text:未提交");
  listing = [];
  await app.press("id:changes-refresh");
  await app.waitFor("text:已提交 · origin/master");
  // 页签上的 × 关掉 diff
  await app.press("id:wt-tab-diff-close");
  await app.waitFor("id:chat-input");
  expect(app.shows("id:wt-tab-diff")).toBe(false);
  // 左边框拖拽：往左拖变宽，有最窄限制
  const w = () => app.layout("id:changes-view")!.width;
  const w0 = w();
  await app.drag("id:git-panel-resizer", { x: -60 });
  expect(w()).toBe(w0 + 60);
  await app.drag("id:git-panel-resizer", { x: 500 });
  expect(w()).toBe(220);
});

test("a worktree without conversations also has the git panel; its diff closes back to the new-chat page", async () => {
  const path = "/w/fe-wt/feat-a";
  const file = { file: "a.ts", oldFile: null, status: "M", staged: false, additions: 1, deletions: 1 };
  const side = [
    { ...task, id: "a1", prompt: "修导出字段", status: "done", workspace: { path, repo: "fe", repoPath: "/w/fe", branch: "feat/a", exists: true } },
  ];
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks?sidebar=1`]: { body: side },
      [`GET ${B}/tasks/a1`]: { body: { ...detail, task: side[0], actions: [], transcriptTotal: 0 } },
      [`GET ${B}/tasks/a1/transcript*`]: { body: { total: 0, entries: [] } },
      [`POST ${B}/tasks/a1/dismiss`]: { body: { ...side[0], dismissedAt: "2026-11-26T10:00:00.000Z" } },
      [`GET ${B}/branches`]: {
        body: [{ path, exists: true, branch: "feat/a", upstream: null, ahead: null, behind: null, dirty: 1, lastCommitAt: null, lastSubject: null }],
      },
      [`GET ${B}/changes?*`]: { body: [file] },
      [`GET ${B}/changes/committed*`]: { body: { base: null, mergeBase: null, commits: 0, files: [] } },
      [`GET ${B}/changes/diff*`]: { body: { file: "a.ts", diff: "", binary: true, truncated: false } },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await app.press(`id:side-group-${path}`);
  await app.press("id:wt-tab-close-a1");
  await app.waitFor("id:new-chat");
  await app.press("id:change-a.ts");
  await app.waitFor("text:二进制文件，不显示内容");
  expect(app.shows("id:new-chat")).toBe(false);
  await app.press("id:diff-close");
  await app.waitFor("id:new-chat");
  await app.press("id:git-panel-close");
  await app.waitUntil(() => !app.shows("id:changes-view"));
  expect(app.shows("text:1 个改动")).toBe(true);
});

test("bug fix target: one system with a configured repo opens fix/m-<id>; unknown, mixed or unconfigured explain why", async () => {
  const { bugFixTarget } = await import("./views/MeegleView");
  const b = (id: string, system: "new" | "old" | null, repo: string | null) =>
    mi({ id, system, repo }) as never;
  expect(bugFixTarget([b("101", "old", "shop-admin")])).toEqual({
    repo: "shop-admin",
    branch: "fix/m-101",
  });
  expect(
    bugFixTarget([
      b("101", "new", "shop-console-1"),
      b("102", "new", "shop-console-1"),
      b("103", "new", "shop-console-1"),
    ]),
  ).toEqual({
    repo: "shop-console-1",
    branch: "fix/m-101-and-2-more",
  });
  expect(
    bugFixTarget([b("101", "new", "shop-console-1"), b("102", null, null)]),
  ).toContain("认不出新老系统");
  expect(
    bugFixTarget([
      b("101", "new", "shop-console-1"),
      b("102", "old", "shop-admin"),
    ]),
  ).toContain("新老系统混在一起");
  expect(bugFixTarget([b("101", "new", null)])).toContain("meegle.systemRepos");
});

test("剧本读不到时留着的 Slack 消息：说明为什么没开始，不写「马上开始」", async () => {
  const at = new Date(Date.now() - 60_000).toISOString();
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/state`]: {
        body: state(false, {
          slack: { status: "error", detail: "剧本有误：qa.yaml" },
          slackInbox: [
            {
              key: "slack:D9",
              from: "小林",
              channelName: "小林",
              isDm: true,
              text: "这个字段从哪来的",
              count: 1,
              permalink: "",
              receivedAt: at,
              startsAt: at,
              blockedBy: null,
              held: true,
            },
          ],
        }),
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitFor("id:slack-status");
  await app.press("id:today-others");
  await app.waitFor("text:剧本读不到，先留着，恢复后自动处理");
});

test("Slack 消息一收到就进「待你处理」：攒着的显示多久后开始，在跑的显示处理中，不等跑完", async () => {
  const startsAt = new Date(Date.now() + 30_000).toISOString();
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/state`]: {
        body: state(false, {
          slackInbox: [
            {
              key: "slack:D9",
              from: "小林",
              channelName: "小林",
              isDm: true,
              text: "这个字段从哪来的",
              count: 2,
              permalink: "",
              receivedAt: new Date().toISOString(),
              startsAt,
              blockedBy: null,
            },
          ],
        }),
      },
      [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: {
        body: [
          slackTask("s1", "小周", "D1", new Date().toISOString(), {
            status: "running",
            summary: null,
            startedAt: new Date(Date.now() - 125_000).toISOString(),
            prompt:
              "小周 在 私信 给我发了一条 Slack 消息（p）：\n\n导出按钮怎么灰了\n\n线程里之前的内容：\n",
          }),
          slackTask("s2", "小白", "D2", new Date().toISOString(), {
            status: "queued",
            summary: null,
          }),
        ],
      },
    }),
    width: 1200,
    height: 800,
  });
  // 它在处理的 Slack 消息不用你动手：折在「待你处理」下面一行
  await app.waitFor("text:在处理 Slack 消息 3 件");
  await app.press("id:today-others");
  await app.waitFor("text:导出按钮怎么灰了");
  await app.waitFor("text:处理中 · 2 分钟");
  await app.waitFor("id:slack-working-s2");
  await app.waitFor("text:排队中");
  await app.waitFor("text:这个字段从哪来的");
  await app.waitFor("id:slack-inbox-status-slack:D9");
  expect(
    app.shows("text:等对方说完，约 30 秒后开始") ||
      app.shows("text:等对方说完，约 29 秒后开始"),
  ).toBe(true);
});

test("task detail can move the task to another worktree and opens the new task", async () => {
  const MOVED = WORKTREES[1];
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/tasks/t1`]: {
        body: {
          ...detail,
          task: {
            ...task,
            status: "waiting_decision",
            cwd: "/w/fe",
            workspace: { ...WORKTREES[0], exists: true },
          },
        },
      },
      [`POST ${B}/tasks/t1/handoff`]: {
        status: 201,
        body: {
          ...task,
          id: "t2",
          status: "queued",
          cwd: MOVED.path,
          workspace: { ...MOVED, exists: true },
        },
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:task-move-worktree");
  // 选了就换，不用再点确认
  await app.press("id:task-move-worktree");
  await app.press("text:feat/a · 2 个未提交");
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => r.method === "POST" && r.url === `${B}/tasks/t1/handoff`),
  );
  const post = app
    .requests()
    .find((r) => r.method === "POST" && r.url === `${B}/tasks/t1/handoff`)!;
  expect(JSON.parse(post.body as string)).toEqual({
    workspace: { path: MOVED.path },
  });
});

test("typing / in the chat input lists skills; arrows pick one and Tab fills it in", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/skills?task=t1`]: {
        body: [
          { name: "bo-release-sit", description: "发 sit", source: "user" },
          {
            name: "bo-submit-for-testing",
            description: "提测",
            source: "user",
          },
          {
            name: "vercel:deploy",
            description: "Deploy to Vercel",
            source: "plugin",
          },
        ],
      },
      [`POST ${B}/tasks/t1/message`]: { body: { ok: true, result: "sent" } },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-input");
  await app.type("id:chat-input", "/bo");
  await app.waitFor("id:skill-bo-release-sit");
  expect(app.shows("id:skill-bo-submit-for-testing")).toBe(true);
  expect(app.shows("id:skill-vercel:deploy")).toBe(false);
  await app.keyboard.press("down");
  await app.keyboard.press("tab");
  await app.waitUntil(
    () => app.value("id:chat-input") === "/bo-submit-for-testing ",
  );
  // 打了空格就收起
  expect(app.shows("id:chat-skills")).toBe(false);
});

test("新对话页打「/」也弹 skill 清单，按 worktree 路径拉", async () => {
  const path = "/w/fe-wt/idle";
  const st = (path: string, branch: string) => ({
    path,
    repo: "fe",
    exists: true,
    branch,
    upstream: null,
    ahead: null,
    behind: null,
    dirty: 0,
    lastCommitAt: "2026-11-20T10:00:00.000Z",
    lastSubject: null,
  });
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/branches`]: { body: [st(path, "feat/idle")] },
      [`GET ${B}/skills?path=${encodeURIComponent(path)}`]: {
        body: [
          { name: "bo-release-today", description: "当天发布", source: "user" },
          { name: "bo-release-sit", description: "发 sit", source: "user" },
        ],
      },
    }),
    platform: "macos",
    width: 1200,
    height: 800,
  });
  await app.waitFor(`id:side-group-${path}`);
  await app.press(`id:side-group-${path}`);
  await app.waitFor("id:new-chat-input");
  await app.type("id:new-chat-input", "/today");
  await app.waitFor("id:skill-bo-release-today");
  expect(app.shows("id:skill-bo-release-sit")).toBe(false);
  // 回车是选中，不会把半截命令当成新对话发出去
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.value("id:new-chat-input") === "/bo-release-today ");
  expect(app.shows("id:new-chat-skills")).toBe(false);
  expect(app.requests().some((r) => r.method === "POST" && r.url === `${B}/tasks`)).toBe(false);
});

test("对话输入框里 ↑↓ 翻发过的话：翻到斜杠命令不弹清单，翻过最新一条清空，改过就不再翻", async () => {
  const msgs = ["第一句", "/deploy", "第三句\n还有一行"].map((content) => ({ type: "user", message: { content } }));
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/skills?task=t1`]: { body: [{ name: "deploy", description: "", source: "user" }, { name: "deploy-prod", description: "", source: "user" }] },
      [`GET ${B}/tasks/t1/transcript*`]: {
        body: { total: msgs.length, entries: msgs.map((message, seq) => ({ seq, at: "2026-11-26T10:00:00.000Z", message })) },
      },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("text:第一句");
  const value = () => app.value("id:chat-input");
  const key = async (k: string, want: string) => {
    await app.keyboard.press(k);
    await app.waitUntil(() => value() === want);
  };
  await app.type("id:chat-input", "草稿");
  // 光标在字后面：上下键还是挪光标，不动草稿
  await app.keyboard.press("down");
  expect(value()).toBe("草稿");
  await app.clear("id:chat-input");
  await key("up", "第三句\n还有一行");
  await key("up", "/deploy");
  expect(app.shows("id:chat-skills")).toBe(false);
  await key("up", "第一句");
  // 到头了，停住
  await key("up", "第一句");
  await key("down", "/deploy");
  await key("down", "第三句\n还有一行");
  await key("down", "");
  // 光标在末尾，接着打字就是改它；改过的不会被 ↓ 冲掉
  await key("up", "第三句\n还有一行");
  await key("x", "第三句\n还有一行x");
  await app.keyboard.press("down");
  expect(value()).toBe("第三句\n还有一行x");
});

test("/resume picks an existing claude session, imports it and opens the new task", async () => {
  const S1 = "11111111-2222-3333-4444-555555555555";
  const S2 = "66666666-2222-3333-4444-555555555555";
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/skills?task=t1`]: { body: [] },
      [`GET ${B}/claude-sessions`]: {
        body: [
          { id: S1, cwd: "/Users/u/code/shop", title: "购物车改版", firstPrompt: "改购物车", updatedAt: new Date().toISOString() },
          { id: S2, cwd: "/Users/u/code/blog", title: "登录页修复", firstPrompt: "修登录", updatedAt: new Date().toISOString() },
        ],
      },
      [`POST ${B}/claude-sessions/import`]: {
        status: 201,
        body: { ...task, id: "t9", sessionId: S2, status: "done" },
      },
      [`POST ${B}/tasks/t1/message`]: { body: { ok: true, result: "sent" } },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-input");
  // 打全了 /resume 回车也是选它，不会当成一句话打进终端
  await app.type("id:chat-input", "/resume");
  await app.waitFor("id:skill-resume");
  await app.keyboard.press("enter");
  await app.waitFor(`id:session-${S1}`);
  expect(app.value("id:chat-input")).toBe("");
  // 接着打字筛会话
  await app.type("id:chat-input", "登录");
  await app.waitUntil(() => !app.shows(`id:session-${S1}`));
  await app.keyboard.press("enter");
  await app.waitUntil(() =>
    app.requests().some((r) => r.method === "POST" && r.url === `${B}/claude-sessions/import`),
  );
  const post = app.requests().find((r) => r.method === "POST" && r.url === `${B}/claude-sessions/import`)!;
  expect(JSON.parse(post.body as string)).toEqual({ sessionId: S2 });
  expect(app.requests().some((r) => r.url === `${B}/tasks/t1/message`)).toBe(false);
  await app.waitUntil(() => app.requests().some((r) => r.method === "GET" && r.url === `${B}/tasks/t9`));
  await app.waitUntil(() => !app.shows("id:resume-sessions"));
});

test("a fully typed skill name sends on Enter instead of completing", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      ...withTerminal(true),
      [`GET ${B}/skills?task=t1`]: {
        body: [
          { name: "deploy", description: "", source: "user" },
          { name: "deploy-prod", description: "", source: "user" },
        ],
      },
      [`POST ${B}/tasks/t1/message`]: { body: { ok: true, result: "sent" } },
    }),
    width: 1200,
    height: 800,
  });
  await openT1(app);
  await app.waitFor("id:chat-input");
  await app.type("id:chat-input", "/deploy");
  await app.waitFor("id:skill-deploy-prod");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:chat-skills"));
  await app.press("id:chat-send");
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => r.method === "POST" && r.url === `${B}/tasks/t1/message`),
  );
});

test("铃铛列出等你处理的事，点一条直接进它的对话", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes({
      [`GET ${B}/todos?status=open`]: { body: [todo()] },
      [`GET ${B}/tasks?unreviewed=1`]: {
        body: [
          { ...task, id: "t9", prompt: "找一些 UI 设计", summary: "找到了", finishedAt: new Date().toISOString(), reviewedAt: null },
        ],
      },
    }),
    width: 1200,
    height: 800,
  });
  await app.waitUntil(() => app.texts("id:reminder-count")[0] === "2");
  await app.press("id:reminder-bell");
  await app.waitFor("id:reminder-panel");
  await app.waitFor("text:做完了：找到了");
  await app.press("id:reminder-todo:td1");
  await app.waitUntil(() => app.requests().some((r) => r.url === `${B}/tasks/t1`));
  await app.waitFor("id:task-title");
  expect(app.shows("id:reminder-panel")).toBe(false);
});

test("在别的页面时，新来的决定弹卡片：去处理直接进对话；先收起后铃铛里还在；今日页不弹", async () => {
  const start = async () => {
    const app = await open("../AppHarness.tsx", { network: routes(), width: 1200, height: 800 });
    await app.waitFor("text:今天没有要你处理的事。");
    return app;
  };
  const app = await start();
  await app.press("id:nav-history");
  await app.keyboard.press("ctrl+6");
  await app.waitFor("id:reminder-card-d:d1");
  await app.press("id:reminder-go-d:d1");
  await app.waitFor("id:chat-decision-d1");
  expect(app.shows("id:reminder-cards")).toBe(false);

  const later = await start();
  await later.press("id:nav-history");
  await later.keyboard.press("ctrl+6");
  await later.waitFor("id:reminder-card-d:d1");
  await later.press("id:reminder-dismiss-d:d1");
  await later.waitFor("id:reminder-cards", { state: "gone" });
  await later.press("id:reminder-bell");
  await later.waitFor("id:reminder-d:d1");

  const today = await start();
  await today.keyboard.press("ctrl+6");
  await today.waitFor("text:要不要答应周五上线？");
  expect(today.shows("id:reminder-cards")).toBe(false);
  // 在今日页已经看到了，离开后不再补弹
  await today.press("id:nav-history");
  await today.wait(50);
  expect(today.shows("id:reminder-cards")).toBe(false);
});
