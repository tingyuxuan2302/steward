import { expect, open, test, type App } from "nsh/test";
import { matches } from "./views/GlobalSearch";

/** 截图只有真平台（--target macos）才有 */
async function shot(app: App, path: string): Promise<void> {
  try {
    await app.screenshot(path);
  } catch (e) {
    if (!String((e as Error).message).includes("real platform")) throw e;
  }
}

const B = "http://127.0.0.1:47615/api";

const baseTask = {
  source: "adhoc",
  objectKey: null,
  status: "done",
  error: null,
  result: null,
  sessionId: "s",
  cwd: "/",
  trigger: null,
  replyTarget: null,
  workspace: null,
  costUsd: 0,
  startedAt: null,
  finishedAt: null,
};
const oldTask = {
  ...baseTask,
  id: "old1",
  prompt: "导出客户报表",
  summary: "修好了客户报表导出",
  createdAt: "2020-03-02T02:00:00.000Z",
};
const todo = {
  id: "td1",
  taskId: null,
  source: null,
  from: "小林",
  title: "给小林发客户编号",
  detail: null,
  link: null,
  due: null,
  replyTarget: null,
  work: null,
  status: "open",
  createdAt: "2026-12-01T02:00:00.000Z",
  doneAt: null,
};

function routes(onSearch: (q: string) => unknown[]) {
  return {
    [`GET ${B}/state`]: {
      body: {
        paused: false,
        running: 0,
        queued: 0,
        decisions: 0,
        slack: { status: "off", detail: "" },
        version: "0.1.0",
      },
    },
    [`GET ${B}/activity*`]: { body: [] },
    [`GET ${B}/tasks?status=queued,running,waiting_reply,waiting_you`]: {
      body: [],
    },
    [`GET ${B}/tasks?sidebar=1`]: { body: [] },
    [`GET ${B}/tasks?unreviewed=1`]: { body: [] },
    [`GET ${B}/decisions*`]: { body: [] },
    [`GET ${B}/todos?status=open`]: { body: [todo] },
    [`GET ${B}/todos?status=done`]: { body: [] },
    [`GET ${B}/tasks?status=done`]: { body: [] },
    [`GET ${B}/worktrees`]: { body: [] },
    [`GET ${B}/tasks?limit=*`]: (r: { url?: string }) => ({
      body: onSearch(new URL(String(r.url)).searchParams.get("q") ?? ""),
    }),
    [`GET ${B}/tasks/old1`]: { body: { task: oldTask, actions: [] } },
  };
}

test("matches: every word, any case", () => {
  expect(matches("ab CD", "xxABxx", "cd")).toBe(true);
  expect(matches("ab zz", "ab")).toBe(false);
  expect(matches("小林", null, "给小林发")).toBe(true);
});

test("mod+k opens global search; finds todos locally and old tasks via agentd", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes((q) =>
      q && JSON.stringify(oldTask).includes(q) ? [oldTask] : [],
    ),
    width: 1200,
    height: 800,
  });
  expect(app.shows("id:global-search-command")).toBe(false);
  await app.keyboard.press("mod+k");
  await app.waitFor("id:global-search-command");
  // 空白时给页面入口
  await app.waitFor("text:任务历史");

  await app.type("id:global-search-command", "小林");
  await app.waitFor("text:给小林发客户编号");

  await app.clear("id:global-search-command");
  await app.type("id:global-search-command", "报表");
  await app.waitUntil(() =>
    app
      .requests()
      .some((r) => r.url.includes(`q=${encodeURIComponent("报表")}`)),
  );
  await app.waitFor("text:修好了客户报表导出");
  await app.press("text:修好了客户报表导出");
  await app.waitFor("id:task-title");
  expect(app.shows("id:global-search-command")).toBe(false);
});

test("sidebar search button opens it, escape closes it", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes(() => []),
    width: 1200,
    height: 800,
  });
  await app.press("id:open-search");
  await app.waitFor("id:global-search-command");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("id:global-search-command"));
});

test("最近搜索：任务历史里搜过的，清空后列出来，⌘K 里也有，点了直接搜", async () => {
  const app = await open("../AppHarness.tsx", {
    network: routes((q) =>
      !q || JSON.stringify(oldTask).includes(q) ? [oldTask] : [],
    ),
    width: 1200,
    height: 800,
  });
  await app.press("id:nav-history");
  await app.waitFor("id:history-search");
  expect(app.shows("id:history-recent")).toBe(false);
  await app.type("id:history-search", "报表");
  await app.waitFor("id:history-task-old1");
  await app.press("id:history-task-old1");
  await app.waitFor("id:task-title");
  await app.press("id:task-back");
  await app.waitFor("id:history-recent-报表");
  await shot(app, "../../.superpowers/shot-history-recent.png");
  await app.press("id:history-recent-报表");
  await app.waitFor("id:history-task-old1");
  expect(app.shows("id:history-recent")).toBe(false);

  await app.keyboard.press("mod+k");
  await app.waitFor("text:最近搜索");
  await shot(app, "../../.superpowers/shot-search-recent.png");
  await app.press("text:报表");
  await app.waitFor("text:会话");
  expect(app.shows("id:global-search-command")).toBe(true);
  expect(app.shows("text:最近搜索")).toBe(false);
});
