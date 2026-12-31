import { expect, test } from "vitest";
import { pendingBackground } from "../src/runner/background.js";

const j = (...xs: unknown[]) => xs.map((x) => JSON.stringify(x)).join("\n") + "\n";
const launch = (toolId: string, input: unknown, text: string) => [
  { type: "assistant", message: { content: [{ type: "tool_use", id: toolId, name: "Bash", input }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolId, content: text }] } },
];
const notify = (id: string, status: string) => ({
  type: "user",
  message: { role: "user", content: `<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>` },
});

test("后台命令发起了没回来算在跑；回来（成功、失败、被杀）就不算", () => {
  const lines = [
    ...launch("t1", { command: "watch pipeline", description: "盯 canary1 流水线" }, "Command running in background with ID: bt4cm1zmj. Output is being written to: /tmp/x"),
    ...launch("t2", { command: "yarn install" }, "Command did not complete within its 120s timeout and was moved to the background (ID: bsyzt0gte). Output…"),
    ...launch("t3", { description: "翻译文案", prompt: "把下面…" }, [{ type: "text", text: "Async agent launched successfully.\nagentId: a72c7a9b85ad1e1f4 (internal ID)" }] as unknown as string),
  ];
  expect(pendingBackground(j(...lines))).toEqual([
    { id: "bt4cm1zmj", label: "盯 canary1 流水线" },
    { id: "bsyzt0gte", label: null },
    { id: "a72c7a9b85ad1e1f4", label: "翻译文案" },
  ]);
  // 跑完的通知：空闲时是一条 user 消息，轮中是排队的附件
  const back = j(
    ...lines,
    notify("bt4cm1zmj", "completed"),
    { type: "attachment", attachment: { type: "queued_command", prompt: "<task-notification>\n<task-id>bsyzt0gte</task-id>\n<status>failed</status>" } },
    notify("a72c7a9b85ad1e1f4", "running"),
  );
  expect(pendingBackground(back).map((b) => b.id)).toEqual(["a72c7a9b85ad1e1f4"]);
});

test("子 agent 自己的后台不算；坏行跳过", () => {
  const side = launch("t1", { command: "x" }, "running in background with ID: bside").map((x) => ({ ...x, isSidechain: true }));
  expect(pendingBackground(j(...side) + "{not json\n")).toEqual([]);
});

test("dev server 这类常驻服务不算在跑", () => {
  const lines = [
    ...launch("t1", { command: "cd apps/admin && PORT=8014 bunx vp dev > dev.log 2>&1", description: "启动 admin dev" }, "Command running in background with ID: bdev1."),
    ...launch("t2", { command: "npm run dev" }, "Command running in background with ID: bdev2."),
    ...launch("t3", { command: "python3 -m http.server 8000" }, "Command running in background with ID: bdev3."),
    ...launch("t4", { command: "vp run build", description: "构建" }, "Command running in background with ID: bbuild."),
    ...launch("t5", { command: "export PATH=~/.demo-app/nsh-v0.10.0/bin:$PATH && nsh run . > run.log 2>&1" }, "Command running in background with ID: bnsh1."),
    ...launch("t6", { command: "nsh run --target android" }, "Command running in background with ID: bnsh2."),
    ...launch("t7", { command: "nsh test --target macos" }, "Command running in background with ID: bnshtest."),
  ];
  expect(pendingBackground(j(...lines)).map((b) => b.id)).toEqual(["bbuild", "bnshtest"]);
});

test("你中途插话，之前发起的监控照样算在跑；挂了 2 小时以上的标成 stale；后台回来的通知不算你发话", () => {
  const before = launch("t1", { command: "watch pipeline" }, "Command running in background with ID: bold.");
  const prompt = { type: "user", message: { role: "user", content: "报表模块改到了吗" } };
  const after = launch("t2", { command: "watch pipeline 2" }, "Command running in background with ID: bnew.");
  expect(pendingBackground(j(...before, prompt, ...after)).map((b) => b.id)).toEqual(["bold", "bnew"]);
  const at = "2026-12-22T07:58:57.000Z";
  const t0 = Date.parse(at);
  const dated = before.map((x) => ({ ...x, timestamp: at }));
  expect(pendingBackground(j(...dated, prompt), t0 + 30 * 60_000).map((b) => b.id)).toEqual(["bold"]);
  expect(pendingBackground(j(...dated, prompt), t0 + 121 * 60_000)).toEqual([{ id: "bold", label: null, stale: true }]);
  expect(pendingBackground(j(...dated, prompt, notify("bold", "completed")), t0 + 121 * 60_000)).toEqual([]);
  // 你没插过话就一直等
  expect(pendingBackground(j(...dated), t0 + 121 * 60_000).map((b) => b.id)).toEqual(["bold"]);
  // 会话压缩的摘要不算你发话
  const compact = { type: "user", isCompactSummary: true, message: { role: "user", content: "This session is being continued from a previous conversation" } };
  expect(pendingBackground(j(...before, compact)).map((b) => b.id)).toEqual(["bold"]);
  // 两个后台活回来一个：通知续跑的那一轮里另一个还算在跑
  const both = [
    ...launch("a", { command: "x" }, "Command running in background with ID: ba."),
    ...launch("b", { command: "y" }, "Command running in background with ID: bb."),
  ];
  expect(pendingBackground(j(...both, notify("ba", "completed"))).map((b) => b.id)).toEqual(["bb"]);
});

test("Monitor 监听算在跑；结束通知或过了期限就不算", () => {
  const at = "2026-12-14T11:10:00.000Z";
  const mon = launch("m1", { command: "tail -f x", description: "等流水线结束" }, "Monitor started (task bwjd2lekl, expires in 15m unless the source ends first; …)").map(
    (x) => ({ ...x, timestamp: at }),
  );
  const t0 = Date.parse(at);
  expect(pendingBackground(j(...mon), t0 + 60_000)).toEqual([{ id: "bwjd2lekl", label: "等流水线结束" }]);
  expect(pendingBackground(j(...mon), t0 + 16 * 60_000)).toEqual([]);
  expect(pendingBackground(j(...mon, notify("bwjd2lekl", "completed")), t0 + 60_000)).toEqual([]);
});

test("claude 进程重启之前发起的、被 TaskStop 停掉的，都不算在跑", () => {
  const at = "2026-12-22T07:58:57.000Z";
  const t0 = Date.parse(at);
  const watch = launch("t1", { command: "watch pipeline" }, "Command running in background with ID: bold.").map((x) => ({ ...x, timestamp: at }));
  expect(pendingBackground(j(...watch), t0 + 60_000, t0 - 1000).map((b) => b.id)).toEqual(["bold"]);
  expect(pendingBackground(j(...watch), t0 + 60_000, t0 + 1000)).toEqual([]);
  const stop = launch("t2", { task_id: "bold" }, '{"message":"Successfully stopped task: bold (watch pipeline)","task_id":"bold"}');
  expect(pendingBackground(j(...watch, ...stop), t0 + 60_000)).toEqual([]);
});
