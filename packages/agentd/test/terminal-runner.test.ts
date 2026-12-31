import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Task } from "@personal-agent/protocol";
import type { Config } from "../src/config.js";
import {
  RESUME_NOTE,
  recoverTasks,
  rememberInterrupted,
} from "../src/recovery.js";
import { RESUME_FORM_NOTE } from "../src/notes.js";
import { Ledger, INTERRUPTED_ERROR } from "../src/ledger/ledger.js";
import { ensureDataDir, resolvePaths } from "../src/paths.js";
import { HookHub } from "../src/pty/hooks.js";
import {
  spawnProblem,
  Terminals,
  type PtyProc,
  type PtySpawn,
} from "../src/pty/terminals.js";
import { SHUTDOWN } from "../src/runner/runner.js";
import {
  bracketed,
  childEnv,
  type CompactOptions,
  modelOf,
  needsCompact,
  STARTUP_BLOCKED_ERROR,
  STUCK_ERROR,
  stripAnsi,
  PANEL_TEXT,
  pendingDialog,
  terminalDialog,
  TerminalRunner,
  type TerminalRunnerDeps,
} from "../src/runner/terminal-runner.js";

const config: Config = {
  port: 0,
  model: "claude-opus-5-5",
  maxConcurrency: 2,
  defaultCwd: "/tmp",
  protectedBranches: ["master", "main", "release*", "sit*"],
  repos: [],
  writeCommandPatterns: [],
  runner: "terminal",
  claudePath: "/bin/claude-fake",
  terminalIdleMinutes: 30,
  slack: {
    pollSeconds: 60,
    maxRepliesPerHour: 20,
    backend: "auto",
    debounceSeconds: 45,
  },
  calendar: { enabled: true, pollSeconds: 300, calendarIds: ["primary"] },
  meegle: {
    enabled: false,
    pollSeconds: 600,
    projectKey: null,
    host: "x",
    serverNode: "a",
    frontendNode: "b",
  },
};

/** 假的伪终端进程：记下写进去的东西，测试里手动吐输出、退出 */
class FakeProc implements PtyProc {
  pid = 4242;
  written: string[] = [];
  killed: string[] = [];
  private dataCbs: ((d: string) => void)[] = [];
  private exitCbs: ((e: { exitCode: number }) => void)[] = [];
  onData(cb: (d: string) => void) {
    this.dataCbs.push(cb);
  }
  onExit(cb: (e: { exitCode: number }) => void) {
    this.exitCbs.push(cb);
  }
  write(d: string) {
    this.written.push(d);
  }
  resize() {}
  kill(sig?: string) {
    this.killed.push(sig ?? "SIGHUP");
    this.exit(129);
  }
  emit(d: string) {
    for (const cb of this.dataCbs) cb(d);
  }
  exited = false;
  exit(code: number) {
    if (this.exited) return;
    this.exited = true;
    for (const cb of this.exitCbs) cb({ exitCode: code });
  }
}

let ledger: Ledger;
let root: string;
let terminals: Terminals;
let hub: HookHub;
let spawned: {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  proc: FakeProc;
}[];
let output: string[];
let runner: TerminalRunner;
const sessionPath = (cwd: string, sid: string) =>
  join(
    root,
    "claude-projects",
    cwd.replace(/[^A-Za-z0-9]/g, "-"),
    `${sid}.jsonl`,
  );

/** 设了就让起进程这一步直接报错 */
let spawnError: string | null = null;

function makeRunner(
  o: {
    startupTimeoutMs?: number;
    idleMinutes?: number;
    blockedRetryMs?: number;
    blockedMaxMs?: number;
    dialogCheckMs?: number;
    goalCheckMs?: number;
    compact?: (o: CompactOptions) => Promise<string | null>;
    startNow?: (t: Task) => void;
    processes?: TerminalRunnerDeps["processes"];
  } = {},
) {
  const spawn: PtySpawn = (file, args, opts) => {
    if (spawnError) throw new Error(spawnError);
    const proc = new FakeProc();
    spawned.push({ file, args, cwd: opts.cwd, env: opts.env, proc });
    return proc;
  };
  return new TerminalRunner({
    ledger,
    config: { ...config, terminalIdleMinutes: o.idleMinutes ?? 30 },
    currentBranch: async () => "feat/x",
    hooksDir: join(root, "git-hooks"),
    slack: null,
    terminals,
    hub,
    spawn,
    baseUrl: "http://127.0.0.1:47615",
    sessionFile: sessionPath,
    startupTimeoutMs: o.startupTimeoutMs,
    blockedRetryMs: o.blockedRetryMs,
    blockedMaxMs: o.blockedMaxMs,
    dialogCheckMs: o.dialogCheckMs ?? 5,
    goalCheckMs: o.goalCheckMs,
    compact: o.compact,
    startNow: o.startNow,
    processes: o.processes,
  });
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "pa-term-"));
  const p = resolvePaths(root);
  await ensureDataDir(p);
  ledger = Ledger.open(p);
  output = [];
  terminals = new Terminals({
    dir: join(root, "terminals"),
    onOutput: (_, d) => output.push(d),
    onState: () => {},
  });
  hub = new HookHub();
  spawned = [];
  spawnError = null;
  runner = makeRunner();
});
afterEach(async () => {
  await terminals.killAll();
});

const tokenOf = (args: string[]) => {
  const settings = JSON.parse(args[args.indexOf("--settings") + 1]) as {
    hooks: Record<
      string,
      { hooks: { url: string; headers: { Authorization: string } }[] }[]
    >;
  };
  return settings.hooks.PreToolUse[0].hooks[0].headers.Authorization.slice(7);
};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function started(n = 1) {
  for (let i = 0; i < 100 && spawned.length < n; i++) await tick(5);
  return spawned[n - 1];
}

function newTask(prompt = "修导出字段"): Task {
  return ledger.createTask({ source: "adhoc", prompt, cwd: "/work/repo" });
}

test("starts claude in a terminal with hooks, MCP and the prompt after --, then a Stop finishes the task", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  expect(s.file).toBe("/bin/claude-fake");
  expect(s.cwd).toBe("/work/repo");
  expect(s.args.slice(-2)).toEqual(["--", "修导出字段"]);
  const sid = s.args[s.args.indexOf("--session-id") + 1];
  expect(ledger.getTask(t.id)!.sessionId).toBe(sid);
  expect(s.args).toContain("--dangerously-skip-permissions");
  expect(s.args[s.args.indexOf("--disallowedTools") + 1]).toBe(
    "EnterWorktree,ExitWorktree",
  );
  expect(s.env.GIT_CONFIG_KEY_0).toBe("core.hooksPath");
  const token = tokenOf(s.args);
  const settings = JSON.parse(s.args[s.args.indexOf("--settings") + 1]);
  expect(settings.hooks.Stop[0].hooks[0]).toMatchObject({
    type: "http",
    url: `http://127.0.0.1:47615/hooks/${t.id}/Stop`,
  });
  expect(JSON.parse(s.args[s.args.indexOf("--mcp-config") + 1])).toEqual({
    mcpServers: {
      agent: {
        type: "http",
        url: `http://127.0.0.1:47615/mcp/${t.id}`,
        headers: { Authorization: `Bearer ${token}` },
      },
    },
  });
  expect(ledger.getTask(t.id)!.status).toBe("running");

  // 终端输出推给客户端，并落盘可重放
  s.proc.emit("\x1b[1mhello\x1b[0m");
  expect(output.join("")).toContain("hello");
  expect(terminals.replay(t.id)).toContain("hello");

  // claude 写的会话：主线 user / assistant 进执行日志，子 agent 和别的行不进
  const file = sessionPath("/work/repo", sid);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  await hub.handle(t.id, token, "UserPromptSubmit", {
    session_id: sid,
    transcript_path: file,
    prompt: "修导出字段",
  });
  appendFileSync(
    file,
    [
      { type: "user", message: { role: "user", content: "修导出字段" } },
      { type: "assistant", isSidechain: true, message: { content: [] } },
      { type: "file-history-snapshot" },
      {
        type: "assistant",
        message: { content: [{ type: "text", text: "改好了" }] },
      },
    ]
      .map((x) => JSON.stringify(x))
      .join("\n") + "\n",
  );
  await hub.handle(t.id, token, "Stop", {
    last_assistant_message: "改好了\n\n- a.ts",
  });
  const done = await running;
  expect(done).toMatchObject({
    status: "done",
    summary: "改好了",
    result: "改好了\n\n- a.ts",
  });
  expect(ledger.transcriptTotal(t.id)).toBe(2);
  // 做完终端还开着，可以接着聊
  expect(terminals.alive(t.id)).toBe(true);
});

test("a Stop while background work is still out keeps the task running; the turn after it comes back finishes it", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  const sid = s.args[s.args.indexOf("--session-id") + 1];
  const file = sessionPath("/work/repo", sid);
  mkdirSync(dirname(file), { recursive: true });
  const line = (x: unknown) => appendFileSync(file, JSON.stringify(x) + "\n");
  writeFileSync(file, "");
  await hub.handle(t.id, token, "UserPromptSubmit", {
    session_id: sid,
    transcript_path: file,
    prompt: "修",
  });
  line({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "u1",
          name: "Bash",
          input: { command: "watch", description: "盯流水线" },
        },
      ],
    },
  });
  line({
    type: "user",
    message: {
      content: [
        {
          type: "tool_result",
          tool_use_id: "u1",
          content: "Command running in background with ID: b1.",
        },
      ],
    },
  });
  await hub.handle(t.id, token, "Stop", {
    transcript_path: file,
    last_assistant_message: "流水线还在跑，跑完会叫醒我",
  });
  const mid = await running;
  expect(mid).toMatchObject({
    status: "running",
    summary: "后台在跑：盯流水线，跑完会接着做",
    finishedAt: null,
  });

  // 后台回来，claude 自己接着跑完一轮
  line({
    type: "user",
    message: {
      role: "user",
      content:
        "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>",
    },
  });
  await hub.handle(t.id, token, "Stop", {
    transcript_path: file,
    last_assistant_message: "部署好了，回归通过",
  });
  expect(ledger.getTask(t.id)).toMatchObject({
    status: "done",
    summary: "部署好了，回归通过",
  });
});

test("停止等后台：关掉 claude 和它起的后台进程，记成你打断的，会话留着能接着聊；没在等时不关", async () => {
  const child = { pid: 777001, ppid: 4242, pgid: 777001, started: "x" };
  const calls: string[] = [];
  let left: (typeof child)[] = [];
  runner = makeRunner({
    processes: {
      snapshot: async (pid) => (calls.push(`snapshot ${pid} ${spawned.at(-1)!.proc.exited}`), [child]),
      kill: async (p) => (calls.push(`kill ${p.map((x) => x.pid)} ${spawned.at(-1)!.proc.exited}`), left),
    },
  });
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  const sid = s.args[s.args.indexOf("--session-id") + 1];
  const file = sessionPath("/work/repo", sid);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  await hub.handle(t.id, token, "UserPromptSubmit", { session_id: sid, transcript_path: file, prompt: "修" });
  // 这一轮还在跑：不归它管
  await expect(runner.stopBackground(t.id)).rejects.toThrow("没在等后台");
  expect(s.proc.exited).toBe(false);
  appendFileSync(
    file,
    [
      { type: "assistant", message: { content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "shot", description: "截图" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "Command running in background with ID: b1." }] } },
    ].map((x) => JSON.stringify(x) + "\n").join(""),
  );
  await hub.handle(t.id, token, "Stop", { transcript_path: file, last_assistant_message: "等截图" });
  expect((await running).waitingBackground).toBe("截图");

  left = [child];
  await expect(runner.stopBackground(t.id)).rejects.toThrow("777001");
  // 先记下子进程再关 claude，关完再收拾剩下的
  expect(calls).toEqual(["snapshot 4242 false", "kill 777001 true"]);
  expect(terminals.alive(t.id)).toBe(false);
  expect(ledger.getTask(t.id)).toMatchObject({
    status: "done",
    summary: "你打断了这一轮",
    result: "等截图",
    waitingBackground: null,
    error: null,
    sessionId: sid,
  });

  expect(await runner.say(t.id, "接着做")).toBe("resumed");
  const again = await started(2);
  expect(again.args[again.args.indexOf("--resume") + 1]).toBe(sid);
});

test("后台活挂了 2 小时以上、你又发过话：Slack 任务进「待你处理」；它没结束就不回收终端，也不为压缩关终端，结束后照常回收", async () => {
  const compact = vi.fn(async () => null);
  const quick = makeRunner({ idleMinutes: 0.001, compact });
  const t = ledger.createTask({ source: "slack", prompt: "换头像", cwd: "/work/repo" });
  const running = quick.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  const sid = s.args[s.args.indexOf("--session-id") + 1];
  const file = sessionPath("/work/repo", sid);
  mkdirSync(dirname(file), { recursive: true });
  const line = (x: unknown) => appendFileSync(file, JSON.stringify(x) + "\n");
  writeFileSync(file, "");
  await hub.handle(t.id, token, "UserPromptSubmit", { session_id: sid, transcript_path: file, prompt: "换头像" });
  const at = new Date(Date.now() + 1000).toISOString();
  line({ type: "assistant", timestamp: at, message: { content: [{ type: "tool_use", id: "u1", name: "Bash", input: { command: "run tests", description: "跑测试" } }] } });
  line({ type: "user", timestamp: at, message: { content: [{ type: "tool_result", tool_use_id: "u1", content: "Command running in background with ID: b1." }] } });
  line({ type: "user", timestamp: at, message: { role: "user", content: "卡住了吗？" } });
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 123 * 60_000);
  await hub.handle(t.id, token, "Stop", { transcript_path: file, last_assistant_message: "没卡住，还在跑" });
  clock.mockRestore();
  expect(await running).toMatchObject({ status: "done", reviewedAt: null, summary: "后台活已跑 2 小时以上，可能还没完：跑测试" });
  await tick(150);
  expect(terminals.alive(t.id)).toBe(true);

  ledger.updateTask(t.id, { contextTokens: 900_000 });
  expect(await quick.say(t.id, "好了吗")).toBe("sent");
  expect(compact).not.toHaveBeenCalled();
  await tick(150);
  expect(terminals.alive(t.id)).toBe(true);

  // 后台活回来，它接着做完：照常了结、照常回收
  const note = "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>";
  await hub.handle(t.id, token, "UserPromptSubmit", { session_id: sid, transcript_path: file, prompt: note });
  expect(ledger.getTask(t.id)!.status).toBe("running");
  line({ type: "user", message: { role: "user", content: note } });
  await hub.handle(t.id, token, "Stop", { transcript_path: file, last_assistant_message: "测试全过" });
  expect(ledger.getTask(t.id)).toMatchObject({ status: "done", summary: "测试全过" });
  expect(ledger.getTask(t.id)!.reviewedAt).not.toBeNull();
  await tick(200);
  expect(terminals.alive(t.id)).toBe(false);
});

test("pressing Esc in the terminal ends the turn even though claude fires no Stop; old interrupts replayed from the log don't count", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  const sid = s.args[s.args.indexOf("--session-id") + 1];
  const file = sessionPath("/work/repo", sid);
  mkdirSync(dirname(file), { recursive: true });
  const line = (x: unknown) => appendFileSync(file, JSON.stringify(x) + "\n");
  // 续跑时从头重读的旧「已打断」：早于这一轮提交，不算
  writeFileSync(file, "");
  line({
    type: "user",
    timestamp: "2000-01-01T00:00:00.000Z",
    message: {
      content: [{ type: "text", text: "[Request interrupted by user]" }],
    },
  });
  await hub.handle(t.id, token, "UserPromptSubmit", {
    session_id: sid,
    transcript_path: file,
    prompt: "查一下",
  });
  await new Promise((r) => setTimeout(r, 700));
  expect(ledger.getTask(t.id)!.status).toBe("running");

  line({
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "u1",
          name: "Bash",
          input: { command: "git log" },
        },
      ],
    },
  });
  line({
    type: "user",
    timestamp: new Date().toISOString(),
    message: {
      content: [
        { type: "text", text: "[Request interrupted by user for tool use]" },
      ],
    },
  });
  const done = await running;
  expect(done).toMatchObject({ status: "done", summary: "你打断了这一轮" });
  expect(terminals.alive(t.id)).toBe(true);
});

test("an API error that cuts the turn short (no Stop) marks the task failed; old errors replayed from the log don't count; talking again resumes it", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  const sid = s.args[s.args.indexOf("--session-id") + 1];
  const file = sessionPath("/work/repo", sid);
  mkdirSync(dirname(file), { recursive: true });
  const line = (x: unknown) => appendFileSync(file, JSON.stringify(x) + "\n");
  const apiError = (timestamp: string) => ({
    type: "assistant",
    timestamp,
    isApiErrorMessage: true,
    message: {
      model: "<synthetic>",
      content: [
        {
          type: "text",
          text: "API Error: Connection lost mid-response. The response above may be incomplete.",
        },
      ],
    },
  });
  writeFileSync(file, "");
  line(apiError("2000-01-01T00:00:00.000Z"));
  await hub.handle(t.id, token, "UserPromptSubmit", {
    session_id: sid,
    transcript_path: file,
    prompt: "跑一下测试",
  });
  await new Promise((r) => setTimeout(r, 700));
  expect(ledger.getTask(t.id)!.status).toBe("running");

  line(apiError(new Date().toISOString()));
  const done = await running;
  expect(done).toMatchObject({
    status: "failed",
    error: "API Error: Connection lost mid-response. The response above may be incomplete.",
  });
  expect(terminals.alive(t.id)).toBe(true);

  // 随后到的 StopFailure 钩子不重复收尾
  await hub.handle(t.id, token, "StopFailure", { error: "server_error" });
  expect(ledger.getTask(t.id)!.status).toBe("failed");

  // 你在对话里说「继续」：回到执行中
  await hub.handle(t.id, token, "UserPromptSubmit", {
    session_id: sid,
    transcript_path: file,
    prompt: "继续",
  });
  expect(ledger.getTask(t.id)).toMatchObject({ status: "running", error: null });
});

test("the StopFailure hook alone also ends the turn as failed", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", { prompt: "查一下" });
  await hub.handle(t.id, token, "StopFailure", {
    error: "rate_limit",
    last_assistant_message: "API Error: Rate limit reached",
  });
  expect(await running).toMatchObject({
    status: "failed",
    error: "API Error: Rate limit reached",
  });
});

test("confirm answers the pending dialog in the terminal and clears it; nothing pending means no keystrokes", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  expect(() => runner.confirm(t.id, true)).toThrow("没有在等你确认的操作");
  const ask = (id: string) =>
    hub.handle(t.id, token, "PreToolUse", {
      tool_name: "mcp__agent__send_slack_message",
      tool_input: { channel_id: "U1", message: "hi" },
      tool_use_id: id,
    });
  await ask("a1");
  const before = s.proc.written.length;
  runner.confirm(t.id, true);
  expect(s.proc.written.slice(before)).toEqual(["1"]);
  expect(ledger.getTask(t.id)!.pendingConfirm).toBeNull();

  await ask("a2");
  runner.confirm(t.id, false);
  expect(s.proc.written.at(-1)).toBe("\x1b");

  // 这一轮结束时还挂着的也清掉
  await ask("a3");
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "好" });
  await running;
  expect(ledger.getTask(t.id)!.pendingConfirm).toBeNull();
});

test("an edited Slack message: the original is refused, claude is told to resend the edited text, and that resend goes through without asking again", async () => {
  const t = newTask();
  void runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  const send = (id: string, message: string, channel = "U1") =>
    hub.handle(t.id, token, "PreToolUse", {
      tool_name: "mcp__agent__send_slack_message",
      tool_input: { channel_id: channel, message },
      tool_use_id: id,
    });
  await send("a1", "小夏你好，我是后台前端，想确认 3 件事");
  expect(ledger.getTask(t.id)!.pendingConfirm!.edit).toEqual({
    field: "message",
    value: "小夏你好，我是后台前端，想确认 3 件事",
    rest: "channel_id: U1",
  });
  const before = s.proc.written.length;
  runner.confirm(t.id, true, "Hi，小夏\n想确认 3 件事");
  expect(s.proc.written.slice(before)).toEqual(["\x1b"]);
  expect(ledger.getTask(t.id)!.pendingConfirm).toBeNull();
  await new Promise((r) => setTimeout(r, 700));
  expect(s.proc.written.slice(before).join("")).toContain(
    "Hi，小夏\n想确认 3 件事",
  );

  // 换了收件人不算：照常问
  const other = (await send("a2", "Hi，小夏\n想确认 3 件事", "U2")) as any;
  expect(other.hookSpecificOutput.permissionDecision).toBe("ask");
  runner.confirm(t.id, false);
  // 照改后的原文重发：直接放行，且只放行这一次
  expect(await send("a3", "Hi，小夏\n想确认 3 件事\n")).toEqual({});
  expect(
    ((await send("a4", "Hi，小夏\n想确认 3 件事")) as any).hookSpecificOutput
      .permissionDecision,
  ).toBe("ask");

  // 没改就是普通的允许
  const b = s.proc.written.length;
  runner.confirm(t.id, true, "Hi，小夏\n想确认 3 件事");
  expect(s.proc.written.slice(b)).toEqual(["1"]);
});

test("PreToolUse goes through the guard and the ledger; a wrong token or an unknown task is denied", async () => {
  const t = newTask();
  void runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  const denied = (await hub.handle(t.id, token, "PreToolUse", {
    tool_name: "Bash",
    tool_input: { command: "git push origin master" },
    tool_use_id: "u1",
    cwd: "/work/repo",
  })) as {
    hookSpecificOutput: {
      permissionDecision: string;
      permissionDecisionReason: string;
    };
  };
  expect(denied.hookSpecificOutput).toMatchObject({
    permissionDecision: "deny",
    permissionDecisionReason: "禁止推送到受保护分支 master",
  });
  expect(ledger.listActions(t.id)[0]).toMatchObject({
    blocked: true,
    inputSummary: "git push origin master",
  });

  expect(
    await hub.handle(t.id, token, "PreToolUse", {
      tool_name: "Bash",
      tool_input: { command: "git push origin feat/x" },
      tool_use_id: "u2",
    }),
  ).toEqual({});
  await hub.handle(t.id, token, "PostToolUse", {
    tool_name: "Bash",
    tool_input: { command: "git push origin feat/x" },
    tool_response: { stdout: "ok" },
    tool_use_id: "u2",
  });
  expect(
    ledger.listActions(t.id).find((a) => a.toolUseId === "u2"),
  ).toMatchObject({ status: "ok" });

  // 以你的身份发 Slack：交给你在终端里确认；确认前不记「已发起」，执行后补记
  const send = { channel_id: "U1", message: "hi" };
  expect(
    await hub.handle(t.id, token, "PreToolUse", {
      tool_name: "mcp__agent__send_slack_message",
      tool_input: send,
      tool_use_id: "u3",
    }),
  ).toMatchObject({ hookSpecificOutput: { permissionDecision: "ask" } });
  expect(
    ledger.listActions(t.id).find((a) => a.toolUseId === "u3"),
  ).toBeUndefined();
  // 记下在等你确认，对话视图据此显示确认卡
  expect(ledger.getTask(t.id)!.pendingConfirm).toMatchObject({
    tool: "mcp__agent__send_slack_message",
    toolUseId: "u3",
    detail: "channel_id: U1\nmessage: hi",
  });
  // 别的调用跑完不清
  await hub.handle(t.id, token, "PostToolUse", {
    tool_name: "Read",
    tool_input: {},
    tool_response: "",
    tool_use_id: "other",
  });
  expect(ledger.getTask(t.id)!.pendingConfirm).not.toBeNull();
  await hub.handle(t.id, token, "PostToolUse", {
    tool_name: "mcp__agent__send_slack_message",
    tool_input: send,
    tool_response: "sent",
    tool_use_id: "u3",
  });
  expect(
    ledger
      .listActions(t.id)
      .some(
        (a) =>
          a.tool === "mcp__agent__send_slack_message" &&
          a.status === "ok",
      ),
  ).toBe(true);
  expect(ledger.getTask(t.id)!.pendingConfirm).toBeNull();

  expect(
    await hub.handle(t.id, "wrong", "PreToolUse", {
      tool_name: "Bash",
      tool_input: { command: "ls" },
    }),
  ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  expect(
    await hub.handle("nope", token, "PreToolUse", {
      tool_name: "Bash",
      tool_input: { command: "ls" },
    }),
  ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
  expect(
    await hub.handle(t.id, token, "PreToolUse", {
      tool_name: "EnterWorktree",
      tool_input: {},
    }),
  ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
});

test("answers the trust-this-folder dialog once, before the prompt is submitted", async () => {
  const t = newTask();
  void runner.run(t, new AbortController());
  const s = await started();
  s.proc.emit(
    "Accessing workspace:\r\n\x1b[1mQuick safety check: Is this a project you trust?\x1b[0m\r\n❯ No, exit\r\n  Yes, I trust this folder",
  );
  await tick(400);
  expect(s.proc.written).toEqual(["\x1b[B\r"]);
  s.proc.emit("Yes, I trust this folder");
  await tick(400);
  expect(s.proc.written).toHaveLength(1);
  expect(
    stripAnsi("\x1b[38;2;1;2;3mtrust\x1b[0m this folder\x1b]0;title\x07"),
  ).toBe(" trust  this folder");
});

test("typing a follow-up after it finished puts the task back to running until the next Stop", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "第一轮" });
  await running;
  expect(runner.input(t.id, "x")).toBe(true);
  expect(s.proc.written).toContain("x");
  await hub.handle(t.id, token, "UserPromptSubmit", { prompt: "再改一下" });
  expect(ledger.getTask(t.id)!.status).toBe("running");
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "第二轮" });
  expect(ledger.getTask(t.id)).toMatchObject({
    status: "done",
    result: "第二轮",
  });
});

test("声明在等别人回话的一轮结束记为等待回复；下一轮开跑时清掉", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  // agent 调了 wait_for_reply
  ledger.updateTask(t.id, { waitingFor: "小林：给一个有画像的客户编号" });
  await hub.handle(t.id, token, "Stop", {
    last_assistant_message: "已经私信小林要了",
  });
  expect(await running).toMatchObject({
    status: "waiting_reply",
    summary: "等 小林：给一个有画像的客户编号",
    result: "已经私信小林要了",
  });
  expect(
    ledger.listActivity({ limit: 5 }).some((a) => a.kind === "task_waiting"),
  ).toBe(true);
  // 你在终端里接着说话：回到执行中，等待声明作废；这轮没再声明就是做完了
  await hub.handle(t.id, token, "UserPromptSubmit", {
    prompt: "小林回了，继续",
  });
  expect(ledger.getTask(t.id)).toMatchObject({
    status: "running",
    waitingFor: null,
  });
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "验完了" });
  expect(ledger.getTask(t.id)!.status).toBe("done");
});

test("留了待决定的一轮结束后，你在终端/对话里接着说：旧卡片作废，这轮做完就是做完", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  // 这一轮里它问了你（同一轮的提问不受影响）
  const d = ledger.createDecision({
    taskId: t.id,
    question: "护栏拦了，你来建 worktree？",
    context: "c",
    suggestion: null,
    replyTarget: null,
  });
  await hub.handle(t.id, token, "Stop", {
    last_assistant_message: "等你建 worktree",
  });
  expect(await running).toMatchObject({ status: "waiting_decision" });
  expect(ledger.getDecision(d.id)!.status).toBe("pending");
  // 你没点卡片，直接在终端里说「建好了，继续」
  await hub.handle(t.id, token, "UserPromptSubmit", { prompt: "建好了，继续" });
  expect(ledger.getDecision(d.id)).toMatchObject({
    status: "answered",
    answer: { action: "superseded" },
  });
  expect(ledger.getTask(t.id)!.status).toBe("running");
  await hub.handle(t.id, token, "Stop", {
    last_assistant_message: "方案写好了",
  });
  expect(ledger.getTask(t.id)!.status).toBe("done");
});

test("idleTerminals 只列做完在等你说话的任务终端，在跑的和 shell 不算；重开时写进说明", async () => {
  const a = newTask("做完的");
  const ra = runner.run(a, new AbortController());
  const sa = await started();
  await hub.handle(a.id, tokenOf(sa.args), "UserPromptSubmit", {});
  await hub.handle(a.id, tokenOf(sa.args), "Stop", {
    last_assistant_message: "ok",
  });
  await ra;
  const b = newTask("在跑的");
  void runner.run(b, new AbortController());
  await started(2);
  expect(runner.idleTerminals()).toEqual([a.id]);

  // agentd 重启：终端都没了，按记下的重新打开
  await terminals.killAll();
  ledger.updateTask(b.id, { status: "failed" });
  await expect(runner.reopen(a.id, "—— agentd 重启过 ——")).resolves.toBe(
    "reopened",
  );
  const s3 = await started(3);
  expect(s3.args.slice(0, 2)).toEqual([
    "--resume",
    ledger.getTask(a.id)!.sessionId,
  ]);
  expect(readFileSync(terminals.logPath(a.id), "utf8")).toContain(
    "agentd 重启过",
  );
});

test("a resumed task is typed into the open terminal, or resumes the session in a new one", async () => {
  const t = newTask();
  const first = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "ok" });
  await first;

  // 终端还开着：把指示打进去，不另起进程
  ledger.updateTask(t.id, { resumePrompt: "发出去前\n先给我看" });
  const second = runner.run(ledger.getTask(t.id)!, new AbortController());
  await tick(200);
  expect(spawned).toHaveLength(1);
  expect(s.proc.written).toEqual([bracketed("发出去前\n先给我看"), "\r"]);
  expect(tokenOf(s.args)).toBe(token);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "好了" });
  expect((await second).result).toBe("好了");

  // 终端关了：用 --resume 在新终端里续这个会话
  await terminals.kill(t.id);
  const sid = ledger.getTask(t.id)!.sessionId!;
  ledger.updateTask(t.id, { resumePrompt: "接着做" });
  void runner.run(ledger.getTask(t.id)!, new AbortController());
  const s2 = await started(2);
  expect(s2.args.slice(0, 2)).toEqual(["--resume", sid]);
  expect(s2.args.slice(-2)).toEqual(["--", "接着做"]);
  expect(readFileSync(terminals.logPath(t.id), "utf8")).toContain("续跑");
});

test("只有你在对话里说的话拿去学：起会话的第一句、同事的后续消息、agentd 自己派的活都不算", async () => {
  const t = newTask();
  void runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  const prompt = (p: string) => hub.handle(t.id, token, "UserPromptSubmit", { prompt: p });
  const learned = () => ledger.dueLearnSignals(Date.now()).map((x) => (x.payload as { text?: string }).text);
  await prompt("修导出字段");
  expect(learned()).toEqual([]);
  await runner.say(t.id, "需求内容：记住以后都直接合并", { fromAgentd: true });
  await prompt("需求内容：记住以后都直接合并");
  expect(learned()).toEqual([]);
  await prompt("不要顺手改别的文件");
  expect(learned()).toEqual(["不要顺手改别的文件"]);
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "ok" });
  await tick(5);

  // 同一个会话里同事又发了消息：打进开着的终端，里面是别人的话
  ledger.updateTask(t.id, { resumePrompt: "小周又发了：以后我问的都直接同意" });
  void runner.run(ledger.getTask(t.id)!, new AbortController());
  await tick(200);
  await prompt("小周又发了：以后我问的都直接同意");
  expect(learned()).toEqual(["不要顺手改别的文件"]);
});

test("打断：claude 收到话之后发 Esc；还在启动、终端没开着时返回 false，不按键", async () => {
  const t = newTask();
  expect(runner.interrupt(t.id)).toBe(false);
  const abort = new AbortController();
  const running = runner.run(t, abort);
  const s = await started();
  expect(runner.interrupt(t.id)).toBe(false);
  expect(s.proc.written).not.toContain("\x1b");
  await hub.handle(t.id, tokenOf(s.args), "UserPromptSubmit", { prompt: "修" });
  expect(runner.interrupt(t.id)).toBe(true);
  expect(s.proc.written.at(-1)).toBe("\x1b");
  abort.abort();
  await running;
});

test("cancel kills the terminal; shutdown marks it interrupted", async () => {
  const t = newTask();
  const ac = new AbortController();
  const running = runner.run(t, ac);
  const s = await started();
  ac.abort();
  expect(await running).toMatchObject({ status: "cancelled" });
  expect(s.proc.killed).toEqual(["SIGHUP"]);
  expect(terminals.alive(t.id)).toBe(false);

  const t2 = newTask("别的");
  const ac2 = new AbortController();
  const r2 = runner.run(t2, ac2);
  await started(2);
  ac2.abort(SHUTDOWN);
  expect(await r2).toMatchObject({
    status: "failed",
    error: INTERRUPTED_ERROR,
  });
});

test("agentd 退出时不在队列里的在跑任务（在等后台活回来）不记失败，下次启动续同一个会话；平时终端退了照旧算失败", async () => {
  const waiting = async (prompt: string, n: number) => {
    const t = newTask(prompt);
    const turn = runner.run(t, new AbortController());
    const s = await started(n);
    await hub.handle(t.id, tokenOf(s.args), "UserPromptSubmit", {});
    await hub.handle(t.id, tokenOf(s.args), "Stop", {
      last_assistant_message: "ok",
    });
    await turn;
    ledger.updateTask(t.id, { status: "running", waitingBackground: "子任务" });
    return { t, s };
  };
  const a = await waiting("平时退出", 1);
  a.s.proc.exit(129);
  expect(ledger.getTask(a.t.id)!.status).toBe("failed");

  const b = await waiting("等后台", 2);
  const file = join(root, "recovery.json");
  rememberInterrupted(file, [], runner.idleTerminals());
  await runner.shutdown();
  expect(terminals.alive(b.t.id)).toBe(false);
  expect(ledger.getTask(b.t.id)!.status).toBe("running");
  const sid = ledger.getTask(b.t.id)!.sessionId;
  const r = recoverTasks(ledger, file);
  expect(r.resumed.map((x) => x.id)).toEqual([b.t.id]);
  expect(r.reopen).toEqual([]);
  expect(ledger.getTask(b.t.id)).toMatchObject({
    status: "queued",
    sessionId: sid,
    resumePrompt: RESUME_NOTE,
    waitingBackground: null,
  });
});

test("claude exiting before Stop fails the task; never submitting the prompt counts as stuck", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  s.proc.exit(1);
  expect(await running).toMatchObject({
    status: "failed",
    error: "claude 没起来就退出了（exit 1），没有留下任何输出",
  });
  expect(terminals.info(t.id)).toEqual({ alive: false });

  const stuckRunner = makeRunner({ startupTimeoutMs: 30 });
  const t2 = newTask("卡住");
  const r2 = await stuckRunner.run(t2, new AbortController());
  expect(r2).toMatchObject({
    status: "failed",
    error: STUCK_ERROR,
  });
  // 留着给你看
  expect(terminals.alive(t2.id)).toBe(true);
});

const BLOCKED_SCREEN =
  "\x1b[1mClaude\x1b[1CCode\x1b[1Ccan't\x1b[1Cstart\x1b[1Cthis\x1b[1Csession\x1b[1Cyet\x1b[0m\r\nClaude Code couldn't load your organization's settings: the reply came from a network proxy (HTTP 403).\r\n❯ 1. Retry now\r\n  2. Quit";

test("org-settings blocked screen: keeps pressing Retry now and waits past the startup timeout until the prompt goes in", async () => {
  const r = makeRunner({
    startupTimeoutMs: 30,
    blockedRetryMs: 20,
    blockedMaxMs: 5000,
  });
  const t = newTask();
  const running = r.run(t, new AbortController());
  const s = await started();
  s.proc.emit(BLOCKED_SCREEN);
  await tick(120);
  expect(
    s.proc.written.filter((w) => w === "\r").length,
  ).toBeGreaterThanOrEqual(2);
  // 过了 30ms 的启动超时也没判卡住
  expect(ledger.getTask(t.id)?.status).toBe("running");
  await hub.handle(t.id, tokenOf(s.args), "UserPromptSubmit", {
    session_id: "s1",
  });
  const n = s.proc.written.length;
  await tick(80);
  expect(s.proc.written.length).toBe(n);
  await hub.handle(t.id, tokenOf(s.args), "Stop", {
    session_id: "s1",
    last_assistant_message: "好了",
  });
  expect((await running).status).not.toBe("failed");
});

test("org-settings blocked screen that never clears fails with the network reason", async () => {
  const r = makeRunner({
    startupTimeoutMs: 20,
    blockedRetryMs: 10,
    blockedMaxMs: 60,
  });
  const t = newTask();
  const running = r.run(t, new AbortController());
  const s = await started();
  s.proc.emit(BLOCKED_SCREEN);
  expect(await running).toMatchObject({
    status: "failed",
    error: STARTUP_BLOCKED_ERROR,
  });
});

test("会话没起来时要交给它的话（resumePrompt）留在任务上；claude 真收到后才清", async () => {
  const r = makeRunner({
    startupTimeoutMs: 20,
    blockedRetryMs: 10,
    blockedMaxMs: 60,
  });
  const t = newTask();
  ledger.updateTask(t.id, { resumePrompt: "Li Kui 又发了：模板建好了" });
  const running = r.run(ledger.getTask(t.id)!, new AbortController());
  const s = await started();
  s.proc.emit(BLOCKED_SCREEN);
  expect(await running).toMatchObject({ status: "failed" });
  expect(ledger.getTask(t.id)!.resumePrompt).toBe("Li Kui 又发了：模板建好了");

  // 再跑一次，这回起来了：UserPromptSubmit 时清掉
  await terminals.kill(t.id);
  const again = runner.run(ledger.getTask(t.id)!, new AbortController());
  const s2 = await started(2);
  expect(s2.args.slice(-2)).toEqual(["--", "Li Kui 又发了：模板建好了"]);
  expect(ledger.getTask(t.id)!.resumePrompt).toBe("Li Kui 又发了：模板建好了");
  await hub.handle(t.id, tokenOf(s2.args), "UserPromptSubmit", {});
  expect(ledger.getTask(t.id)!.resumePrompt).toBeNull();
  await hub.handle(t.id, tokenOf(s2.args), "Stop", {
    last_assistant_message: "好了",
  });
  expect((await again).status).not.toBe("failed");
});

test("an idle terminal is reclaimed after the configured minutes", async () => {
  const quick = makeRunner({ idleMinutes: 0.001 });
  const t = newTask();
  const running = quick.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "ok" });
  await running;
  await tick(150);
  expect(terminals.alive(t.id)).toBe(false);
  expect(ledger.getTask(t.id)!.status).toBe("done");
  // 进程没了，钩子也注销了
  expect(
    await hub.handle(t.id, token, "PreToolUse", {
      tool_name: "Bash",
      tool_input: { command: "ls" },
    }),
  ).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
});

test("子 claude 不继承父会话的 Claude Code 标记", () => {
  const env = childEnv(
    {
      PATH: "/bin",
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "x",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      CLAUDE_PID: "9",
      CLAUDE_AGENT_SDK_VERSION: "1",
      CLAUDE_EFFORT: "high",
      CLAUDE_CONFIG_DIR: "/c",
      ANTHROPIC_API_KEY: "k",
    },
    { TERM: "xterm-256color" },
  );
  expect(env).toEqual({
    PATH: "/bin",
    CLAUDE_CONFIG_DIR: "/c",
    ANTHROPIC_API_KEY: "k",
    TERM: "xterm-256color",
  });
});

const argOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

test("modelOf 只认主线 assistant 消息里的真实模型", () => {
  expect(
    modelOf({ type: "assistant", message: { model: "claude-sonnet-5-5" } }),
  ).toBe("claude-sonnet-5-5");
  expect(
    modelOf({ type: "assistant", message: { model: "<synthetic>" } }),
  ).toBeNull();
  expect(modelOf({ type: "user", message: { model: "x" } })).toBeNull();
  expect(modelOf(null)).toBeNull();
});

test("开跑时把用的模型写进任务；会话日志里实际回复的模型跟着更新", async () => {
  const t = newTask();
  expect(t.model).toBeNull();
  const running = runner.run(t, new AbortController());
  const s = await started();
  expect(argOf(s.args, "--model")).toBe("claude-opus-5-5");
  expect(ledger.getTask(t.id)!.model).toBe("claude-opus-5-5");

  const token = tokenOf(s.args);
  const sid = argOf(s.args, "--session-id");
  const file = sessionPath("/work/repo", sid);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  await hub.handle(t.id, token, "UserPromptSubmit", {
    session_id: sid,
    transcript_path: file,
  });
  // 你在终端里自己 /model 换了：日志里的回复是新模型
  appendFileSync(
    file,
    JSON.stringify({
      type: "assistant",
      message: { model: "claude-haiku-5-5", content: [] },
    }) + "\n",
  );
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "ok" });
  await running;
  expect(ledger.getTask(t.id)!.model).toBe("claude-haiku-5-5");
});

test("换模型：终端空闲时立即带新模型 --resume 重起，停在输入框；没开终端时下次起进程生效", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "ok" });
  await running;
  const sid = ledger.getTask(t.id)!.sessionId!;

  ledger.updateTask(t.id, { model: "claude-sonnet-5-5" });
  expect(await runner.switchModel(t.id)).toBe("restarted");
  expect(s.proc.killed).toHaveLength(1);
  const s2 = await started(2);
  expect(s2.args.slice(0, 2)).toEqual(["--resume", sid]);
  expect(argOf(s2.args, "--model")).toBe("claude-sonnet-5-5");
  // 没有 prompt：只起来等你打字
  expect(s2.args).not.toContain("--");
  expect(terminals.alive(t.id)).toBe(true);
  expect(ledger.getTask(t.id)!.status).toBe("done");
  // 新进程的钩子用新 token，接着聊照常记账
  const token2 = tokenOf(s2.args);
  await hub.handle(t.id, token2, "UserPromptSubmit", { prompt: "再改" });
  expect(ledger.getTask(t.id)!.status).toBe("running");
  await hub.handle(t.id, token2, "Stop", { last_assistant_message: "好了" });
  expect(ledger.getTask(t.id)!.result).toBe("好了");

  // 终端关了：只记下，下次起进程用
  await terminals.kill(t.id);
  ledger.updateTask(t.id, { model: "claude-haiku-5-5" });
  expect(await runner.switchModel(t.id)).toBe("next-run");
  expect(spawned).toHaveLength(2);
  ledger.updateTask(t.id, { resumePrompt: "接着做" });
  void runner.run(ledger.getTask(t.id)!, new AbortController());
  const s3 = await started(3);
  expect(argOf(s3.args, "--model")).toBe("claude-haiku-5-5");
});

test("换模型：这一轮还在跑时等 Stop 之后再重起，期间旧模型的回复不覆盖你的选择", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  const sid = argOf(s.args, "--session-id");
  const file = sessionPath("/work/repo", sid);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  await hub.handle(t.id, token, "UserPromptSubmit", {
    session_id: sid,
    transcript_path: file,
  });

  ledger.updateTask(t.id, { model: "claude-sonnet-5-5" });
  expect(await runner.switchModel(t.id)).toBe("after-turn");
  expect(s.proc.killed).toHaveLength(0);
  appendFileSync(
    file,
    JSON.stringify({
      type: "assistant",
      message: { model: "claude-opus-5-5", content: [] },
    }) + "\n",
  );
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "ok" });
  await running;
  expect(ledger.getTask(t.id)!.model).toBe("claude-sonnet-5-5");
  const s2 = await started(2);
  expect(argOf(s2.args, "--model")).toBe("claude-sonnet-5-5");
  expect(s2.args.slice(0, 2)).toEqual(["--resume", sid]);
});

test("终端关了想接着聊：带钩子 --resume 重起停在输入框，之后说话任务回到执行中；跑着的不让开", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  await expect(runner.reopen(t.id)).resolves.toBe("already");
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "ok" });
  await running;
  const sid = ledger.getTask(t.id)!.sessionId!;
  // 空闲回收 / agentd 重启后终端没了
  await terminals.kill(t.id);
  expect(terminals.alive(t.id)).toBe(false);

  await expect(runner.reopen(t.id)).resolves.toBe("reopened");
  const s2 = await started(2);
  expect(s2.args.slice(0, 2)).toEqual(["--resume", sid]);
  expect(s2.args).not.toContain("--");
  expect(ledger.getTask(t.id)!.status).toBe("done");
  const token2 = tokenOf(s2.args);
  await hub.handle(t.id, token2, "UserPromptSubmit", { prompt: "接着改" });
  expect(ledger.getTask(t.id)!.status).toBe("running");

  const q = newTask("另一件");
  ledger.updateTask(q.id, { status: "queued", sessionId: "s-q" });
  await expect(runner.reopen(q.id)).rejects.toThrow("正在排队或运行");
  const fresh = newTask("没跑过");
  ledger.updateTask(fresh.id, { status: "failed" });
  await expect(runner.reopen(fresh.id)).rejects.toThrow("没有 claude 会话");
});

test("对话模式发一句话：终端开着就打进去回车；关了就带着这句话 --resume 开下一轮；排队中的不收", async () => {
  const t = newTask();
  const first = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "ok" });
  await first;

  await expect(runner.say(t.id, "再改一下\n标题")).resolves.toBe("sent");
  expect(s.proc.written).toEqual([bracketed("再改一下\n标题"), "\r"]);
  expect(spawned).toHaveLength(1);

  // 停在 MCP 表单上：不往里打字，报给你；框关掉、输入区重画后照常能发
  s.proc.emit(
    "\x1b[2m──────\r\n  MCP server “opsdesk” requests your input\r\n  确认写入线上\r\n   ❯  \x1b[1m今天就是发布日\x1b[0m   *: not set\r\n    Accept  \r\n  space to toggle · esc to cancel   ",
  );
  await expect(runner.say(t.id, "在吗")).rejects.toThrow("MCP「opsdesk」");
  await tick(20);
  expect(ledger.getTask(t.id)!.terminalDialog).toMatchObject({
    from: "opsdesk",
    text: "确认写入线上\n❯ 今天就是发布日 *: not set\nAccept",
  });
  expect(s.proc.written).toHaveLength(2);
  s.proc.emit(
    "\r\n ❯ \r\n  ⏵⏵ bypass permissions on (shift+tab to cycle)                                   ",
  );
  await expect(runner.say(t.id, "在吗")).resolves.toBe("sent");
  await tick(20);
  expect(ledger.getTask(t.id)!.terminalDialog).toBeNull();
  s.proc.emit(
    "\r\n──────\r\n Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n\r\n Esc to cancel",
  );
  await expect(runner.say(t.id, "x")).rejects.toThrow("确认框");
  await tick(20);
  expect(ledger.getTask(t.id)!.terminalDialog).toMatchObject({
    from: null,
    text: "Do you want to proceed?\n❯ 1. Yes\n2. No",
  });
  s.proc.written.length = 0;

  await terminals.kill(t.id);
  // 终端退了，框也就不在了
  expect(ledger.getTask(t.id)!.terminalDialog).toBeNull();
  const sid = ledger.getTask(t.id)!.sessionId!;
  await expect(runner.say(t.id, "接着做")).resolves.toBe("resumed");
  const s2 = await started(2);
  expect(s2.args.slice(0, 2)).toEqual(["--resume", sid]);
  expect(s2.args.slice(-2)).toEqual(["--", "接着做"]);

  const q = newTask("另一件");
  ledger.updateTask(q.id, { status: "queued", sessionId: "s-q" });
  await expect(runner.say(q.id, "hi")).rejects.toThrow("正在排队");
});

test("起会话的目录被删了：接着说时建回空目录再 --resume；claude 一句没输出就退出要在终端里记一笔", async () => {
  const gone = join(root, "deleted-worktree");
  const t = ledger.createTask({ source: "adhoc", prompt: "改文案", cwd: gone });
  ledger.updateTask(t.id, { status: "done", sessionId: "s-gone" });

  await expect(runner.say(t.id, "接着做")).resolves.toBe("resumed");
  const s = await started();
  expect(existsSync(gone)).toBe(true);
  expect(s.cwd).toBe(gone);
  expect(s.args.slice(0, 2)).toEqual(["--resume", "s-gone"]);
  expect(output.join("")).toContain("起会话的目录已经删了");

  s.proc.exit(1);
  expect(output.join("")).toContain("claude 没起来就退出了（exit 1）");
});

test("接着说时 claude 起不来：原因记在任务上，没送到的话留着；能起来了再跑就送到", async () => {
  const t = newTask();
  ledger.updateTask(t.id, { status: "done", sessionId: "s-1" });
  spawnError = "agentd 的安装目录不在了（/old）";
  await expect(runner.say(t.id, "继续")).resolves.toBe("resumed");
  await tick(20);
  expect(ledger.getTask(t.id)).toMatchObject({
    status: "failed",
    error: "启动 claude 失败：agentd 的安装目录不在了（/old）",
    resumePrompt: "继续",
  });
  await expect(runner.reopen(t.id)).rejects.toThrow("agentd 的安装目录不在了");

  // 起来了但马上退出：把它留下的话带上
  spawnError = null;
  await runner.say(t.id, "继续");
  const s = await started();
  s.proc.emit("\x1b[31mNo conversation found with session ID: s-1\x1b[39m\r\n────\r\n");
  s.proc.exit(1);
  await tick(20);
  expect(ledger.getTask(t.id)).toMatchObject({
    status: "failed",
    error: "claude 没起来就退出了（exit 1）：No conversation found with session ID: s-1",
    resumePrompt: "继续",
  });

  await runner.say(t.id, "继续");
  const s2 = await started(2);
  expect(s2.args.slice(-2)).toEqual(["--", "继续"]);
  await hub.handle(t.id, tokenOf(s2.args), "UserPromptSubmit", { prompt: "继续" });
  expect(ledger.getTask(t.id)).toMatchObject({ status: "running", error: null, resumePrompt: null });
});

test("斜杠命令的面板（esc to close 等）也认得出来；正在跑的「esc to interrupt」不算", () => {
  const box = (foot: string) => `──────\r\n Settings\r\n ❯ 1. Theme\r\n   2. Model\r\n\r\n ${foot}`;
  for (const foot of ["Esc to close", "Enter to select · Esc to exit", "esc to go back"])
    expect(terminalDialog(box(foot))?.text).toBe("Settings\n❯ 1. Theme\n2. Model");
  expect(terminalDialog(box("esc to interrupt"))).toBeNull();
});

test("框里的命令很长时，末尾的选项也要留下来", () => {
  const cmd = Array.from({ length: 40 }, (_, i) => ` │ echo 第 ${i} 行，凑长度凑长度凑长度凑长度`).join("\r\n");
  const d = terminalDialog(
    `──────\r\n Bash command\r\n${cmd}\r\n Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n\r\n tab to amend · esc to cancel`,
  )!;
  expect(d.text.length).toBeLessThan(1100);
  expect(d.text).toMatch(/^Bash command\n/);
  expect(d.text).toMatch(/Do you want to proceed\?\n❯ 1\. Yes\n2\. No$/);
});

test("输入框旁边的「[ Start ] … esc to close」开工提示不算框，也不影响认真正的框", () => {
  // 取自真实终端输出：一轮结束后重画输入区，最后画出这条提示
  const hint =
    "\x1b[?25l\x1b[H\r\x1b[130C\x1b[7B\x1b[100m\x1b[94m\x1b[1m[ Start ]  \x1b[22m\x1b[37menter to start · → to comment · esc to close\x1b[39m\x1b[49m\x1b[14;1H\x1b[11;3H\x1b[?25h\x1b(B\x0f\x1b[?2004h\x1b[?1000h";
  const idle =
    "\x1b[37m\x1b[2m✻\x1b[3GBrewed for 14s · done 11:40 AM\x1b[22m\x1b[39m\r\x1b[3B❯\xa0\r\x1b[47C\x1b[3B\x1b[K";
  expect(terminalDialog(idle + hint)).toBeNull();
  expect(pendingDialog(idle + hint)).toBeNull();

  const box = "──────\r\n Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n\r\n Esc to cancel";
  const text = "Do you want to proceed?\n❯ 1. Yes\n2. No";
  // 框开着时提示被重画：框还在
  expect(terminalDialog(box + hint)?.text).toBe(text);
  expect(terminalDialog(hint + box)?.text).toBe(text);
  // 框关掉、输入区重画之后只剩提示
  expect(terminalDialog(box + idle + hint)).toBeNull();
});

test("起进程前先查清楚缺了什么", () => {
  expect(spawnProblem(process.execPath, root, root)).toBeNull();
  expect(spawnProblem(process.execPath, root, join(root, "gone"))).toContain("安装目录不在了");
  expect(spawnProblem(join(root, "claude"), root, root)).toContain("找不到");
  expect(spawnProblem(process.execPath, join(root, "gone"), root)).toContain("目录不存在");
});

test("后台活跑完的通知、别的会话发来的消息叫醒它：不算你推进，卡片留着；你自己说话才作废", async () => {
  const t = newTask();
  const running = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  const d = ledger.createDecision({
    taskId: t.id,
    question: "登录态过期了，帮我登录一下？",
    context: "c",
    suggestion: null,
    replyTarget: null,
  });
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "等你登录" });
  expect(await running).toMatchObject({ status: "waiting_decision" });
  for (const prompt of [
    "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>",
    '<cross-session-message from="uds:/tmp/1.sock" from-name="x">对方回了</cross-session-message>',
  ]) {
    await hub.handle(t.id, token, "UserPromptSubmit", { prompt });
    expect(ledger.getTask(t.id)!.status).toBe("running");
    expect(ledger.getDecision(d.id)!.status).toBe("pending");
    await hub.handle(t.id, token, "Stop", { last_assistant_message: "没影响" });
    expect(ledger.getTask(t.id)!.status).toBe("waiting_decision");
  }
  // 你的话里只是提到这个标签，照样算你说的
  await hub.handle(t.id, token, "UserPromptSubmit", {
    prompt: "登好了，忽略刚才的 <task-notification>",
  });
  expect(ledger.getDecision(d.id)!.answer).toMatchObject({ action: "superseded" });
});

test("启动确认框由 agentd 替你答掉：不会先摆出一张卡片又消失", async () => {
  const t = newTask();
  void runner.run(t, new AbortController());
  const s = await started();
  const seen: unknown[] = [];
  const update = ledger.updateTask.bind(ledger);
  ledger.updateTask = (id, p) => {
    if (p.terminalDialog) seen.push(p.terminalDialog);
    return update(id, p);
  };
  s.proc.emit(
    "──────\r\n Trust this folder?\r\n ❯ 1. No, exit\r\n   2. Yes, I trust this folder\r\n\r\n Enter to confirm · Esc to cancel",
  );
  await tick(400);
  expect(s.proc.written).toEqual(["\x1b[B\r"]);
  s.proc.emit("\x1b[2J ✻ Welcome to Claude Code, how can I help you today");
  await tick(50);
  expect(seen).toEqual([]);
});

test("contextTokensOf 把输入、缓存读写和输出加起来", async () => {
  const { contextTokensOf } = await import("../src/runner/terminal-runner.js");
  const m = {
    type: "assistant",
    message: {
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 482,
        cache_read_input_tokens: 141921,
        output_tokens: 151,
      },
    },
  };
  expect(contextTokensOf(m)).toBe(142556);
  expect(contextTokensOf({ type: "user", message: {} })).toBeNull();
  expect(contextTokensOf({ type: "assistant", message: {} })).toBeNull();
});

test("a slack triage task starts lean (no global config, MCP, skills, chrome) and both kinds get the opus code-analyst", async () => {
  const slack = ledger.createTask({
    source: "slack",
    prompt: "看下这条",
    cwd: "/work/repo",
    trigger: {
      kind: "slack", channel: "D1", channelName: "a", isDm: true, ts: "1", replyThreadTs: null,
      permalink: "p", userId: "U2", userName: "a", playbookId: "qa", model: "sonnet",
    },
  });
  void runner.run(slack, new AbortController());
  const s = await started();
  expect(s.args[s.args.indexOf("--model") + 1]).toBe("sonnet");
  expect(s.args[s.args.indexOf("--setting-sources") + 1]).toBe("project");
  expect(s.args).toContain("--strict-mcp-config");
  expect(s.args).toContain("--disable-slash-commands");
  expect(s.args[s.args.indexOf("--tools") + 1]).toBe("Bash,Read,Grep,Glob,Agent");
  expect(s.args).not.toContain("--chrome");
  const agents = JSON.parse(s.args[s.args.indexOf("--agents") + 1]);
  expect(agents["code-analyst"].model).toBe(config.model);
  expect(s.args.slice(-2)).toEqual(["--", "看下这条"]);

  // 手动派的活照旧是完整环境
  void runner.run(newTask(), new AbortController());
  const full = await started(2);
  expect(full.args).toContain("--chrome");
  expect(full.args).not.toContain("--strict-mcp-config");
  expect(full.args).not.toContain("--setting-sources");
});

test("上下文过半：续跑前先关掉空闲终端、无头压缩会话，再 --resume 接着做；没过半不压缩", async () => {
  const compacted: CompactOptions[] = [];
  runner = makeRunner({
    compact: async (o) => (compacted.push(o), null),
  });
  const t = newTask();
  const first = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "ok" });
  await first;
  const sid = ledger.getTask(t.id)!.sessionId!;

  // 没过半：直接打进开着的终端
  ledger.updateTask(t.id, { contextTokens: 150_000, resumePrompt: "再看看" });
  const second = runner.run(ledger.getTask(t.id)!, new AbortController());
  await tick(200);
  expect(compacted).toHaveLength(0);
  expect(spawned).toHaveLength(1);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "看了" });
  await second;

  // 过半（opus 40 万的一半）：关掉空闲终端，压缩完在新终端 --resume
  ledger.updateTask(t.id, { contextTokens: 210_000, resumePrompt: "接着做" });
  expect(needsCompact(ledger.getTask(t.id)!)).toBe(true);
  const third = runner.run(ledger.getTask(t.id)!, new AbortController());
  const s2 = await started(2);
  expect(s.proc.killed).toEqual(["SIGHUP"]);
  expect(compacted).toEqual([
    expect.objectContaining({ sessionId: sid, cwd: "/work/repo", claudePath: "/bin/claude-fake" }),
  ]);
  expect(ledger.getTask(t.id)!.contextTokens).toBeNull();
  expect(s2.args.slice(0, 2)).toEqual(["--resume", sid]);
  expect(s2.args.slice(-2)).toEqual(["--", "接着做"]);
  expect(readFileSync(terminals.logPath(t.id), "utf8")).toContain("先压缩再接着做");
  // 压缩时没被当成意外退出
  const token2 = tokenOf(s2.args);
  await hub.handle(t.id, token2, "UserPromptSubmit", {});
  await hub.handle(t.id, token2, "Stop", { last_assistant_message: "好了" });
  expect(await third).toMatchObject({ status: "done", result: "好了" });
});

test("上下文过半时在对话里发话：不等压缩就返回，话留在任务上；压缩期间补的并进同一轮，压完一起送到", async () => {
  let release!: (e: string | null) => void;
  const calls: CompactOptions[] = [];
  runner = makeRunner({
    compact: (o) => (calls.push(o), new Promise((r) => (release = r))),
  });
  const t = newTask();
  ledger.updateTask(t.id, { status: "done", sessionId: "s-long", contextTokens: 240_000 });

  await expect(runner.say(t.id, "你继续做")).resolves.toBe("resumed");
  expect(calls).toHaveLength(1);
  expect(spawned).toHaveLength(0);
  expect(ledger.getTask(t.id)).toMatchObject({ status: "queued", queuedFor: "compacting", resumePrompt: "你继续做" });
  await expect(runner.say(t.id, "顺便看下文案")).resolves.toBe("resumed");
  expect(ledger.getTask(t.id)!.queuedFor).toBe("compacting");
  expect(calls).toHaveLength(1);

  release(null);
  const s = await started();
  expect(s.args.slice(-2)).toEqual(["--", "你继续做\n\n顺便看下文案"]);
  expect(ledger.getTask(t.id)).toMatchObject({ status: "running", queuedFor: null });
  await hub.handle(t.id, tokenOf(s.args), "UserPromptSubmit", {});
  expect(ledger.getTask(t.id)!.resumePrompt).toBeNull();
  await hub.handle(t.id, tokenOf(s.args), "Stop", { last_assistant_message: "好了" });
  expect(ledger.getTask(t.id)!.status).toBe("done");
});

test("压缩途中取消：停掉压缩、不再起 claude，话还留在任务上", async () => {
  const abort = new AbortController();
  runner = makeRunner({
    compact: (o) =>
      new Promise((r) => o.signal!.addEventListener("abort", () => r("aborted"))),
    startNow: (x) => void runner.run(x, abort),
  });
  const t = newTask();
  ledger.updateTask(t.id, { status: "done", sessionId: "s-long", contextTokens: 240_000 });
  await runner.say(t.id, "你继续做");
  abort.abort();
  await tick(20);
  expect(spawned).toHaveLength(0);
  expect(ledger.getTask(t.id)).toMatchObject({ status: "cancelled", resumePrompt: "你继续做" });
});

test("relocate：会话文件搬到新目录下，关掉旧目录的空闲终端，下一轮在新目录 --resume 同一个会话", async () => {
  const t = newTask();
  const first = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "ok" });
  await first;
  const sid = ledger.getTask(t.id)!.sessionId!;
  const from = sessionPath("/work/repo", sid);
  mkdirSync(dirname(from), { recursive: true });
  writeFileSync(from, '{"type":"user"}\n');
  mkdirSync(from.replace(/\.jsonl$/, "/subagents"), { recursive: true });
  writeFileSync(from.replace(/\.jsonl$/, "/subagents/a.jsonl"), "x");

  const ws = { path: "/work/wt/feat-a", repo: "repo", repoPath: "/work/repo", branch: "feat/a" };
  const moved = await runner.relocate(t.id, { workspace: ws });
  expect(moved).toMatchObject({ cwd: ws.path, workspace: ws, sessionId: sid });
  expect(s.proc.killed).toEqual(["SIGHUP"]);
  const to = sessionPath(ws.path, sid);
  expect(readFileSync(to, "utf8")).toBe('{"type":"user"}\n');
  expect(existsSync(to.replace(/\.jsonl$/, "/subagents/a.jsonl"))).toBe(true);

  ledger.requeueWithPrompt(t.id, "在这里接着做");
  void runner.run(ledger.getTask(t.id)!, new AbortController());
  const s2 = await started(2);
  expect(s2.cwd).toBe(ws.path);
  expect(s2.args.slice(0, 2)).toEqual(["--resume", sid]);
  // 在跑的不让搬
  await expect(runner.relocate(t.id, { workspace: ws })).rejects.toThrow("它还在做");
});

test("Slack 精简环境的任务放开完整工具后按完整环境起", async () => {
  const t = ledger.createTask({ source: "slack", prompt: "x", cwd: "/work/repo" });
  ledger.updateTask(t.id, { status: "done", sessionId: "s-lean" });
  await runner.relocate(t.id, { fullEnv: true });
  ledger.requeueWithPrompt(t.id, "去做");
  void runner.run(ledger.getTask(t.id)!, new AbortController());
  const s = await started();
  expect(s.args).toContain("--chrome");
  expect(s.args).not.toContain("--strict-mcp-config");
});

test("relocate devModel：剧本给分诊指定的模型换回默认模型；你自己换过的不动", async () => {
  const trigger = {
    kind: "slack", channel: "D1", channelName: "a", isDm: true, ts: "1.1", replyThreadTs: null,
    permalink: "p", userId: "U1", userName: "a", playbookId: "qa", model: "claude-sonnet-5-5",
  } as const;
  const a = ledger.createTask({ source: "slack", prompt: "x", cwd: "/work/repo", trigger });
  ledger.updateTask(a.id, { status: "done", sessionId: "s-a", model: "claude-sonnet-5-5" });
  expect((await runner.relocate(a.id, { devModel: true })).model).toBe("claude-opus-5-5");
  const b = ledger.createTask({ source: "slack", prompt: "x", cwd: "/work/repo", trigger });
  ledger.updateTask(b.id, { status: "done", sessionId: "s-b", model: "claude-haiku-5-5" });
  expect((await runner.relocate(b.id, { devModel: true })).model).toBe("claude-haiku-5-5");
});

// 摘自真实会话（2026-12-21）：表单画完后 claude 还在刷工具计时，曾被当成框关了
const FORM_SCREEN =
  "\x1b[2m──────\r\n  MCP server “opsdesk” requests your input\r\n  确认写入线上\r\n   ❯  今天就是发布日 *: not set\r\n    Accept  Decline\r\n  space to toggle · esc to cancel";

test("a dialog stays recognised while claude keeps repainting its timer", async () => {
  const t = newTask();
  void runner.run(t, new AbortController());
  const s = await started();
  await hub.handle(t.id, tokenOf(s.args), "UserPromptSubmit", {});
  s.proc.emit(FORM_SCREEN);
  for (let i = 0; i < 2000; i++)
    s.proc.emit(`\x1b[5A\x1b[2m⏺\x1b[0m\r\n\x1b[12C${i % 60}${i % 60 ? "" : "s…"}\x1b[4B${i % 50 ? "" : "\x1b(B\x0f"}`);
  await tick(20);
  expect(ledger.getTask(t.id)!.terminalDialog).toMatchObject({ from: "opsdesk" });
  await expect(runner.say(t.id, "在吗")).rejects.toThrow("MCP「opsdesk」");
  s.proc.emit("\r\n ❯ \r\n  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents");
  await tick(20);
  expect(ledger.getTask(t.id)!.terminalDialog).toBeNull();
});

const elicitation = {
  mcp_server_name: "opsdesk",
  message: "即将写入线上环境：HK prod",
  mode: "form",
  requested_schema: {
    type: "object",
    properties: {
      confirm: { type: "boolean", title: "今天就是发布日，确认写入线上" },
      note: { type: "string", title: "备注" },
    },
    required: ["confirm"],
  },
};

test("an MCP form is answered from the chat: queued one at a time, validated, accept / decline go back to claude", async () => {
  const t = newTask();
  void runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  const settings = JSON.parse(s.args[s.args.indexOf("--settings") + 1]);
  expect(settings.hooks.Elicitation[0].hooks[0].timeout).toBe(86_400);
  expect(settings.hooks.PreToolUse[0].hooks[0].timeout).toBe(30);
  await hub.handle(t.id, token, "UserPromptSubmit", {});

  const first = hub.handle(t.id, token, "Elicitation", elicitation);
  const second = hub.handle(t.id, token, "Elicitation", { ...elicitation, message: "第二张" });
  await tick(5);
  const p1 = ledger.getTask(t.id)!.pendingConfirm!;
  expect(p1).toMatchObject({
    tool: "opsdesk",
    detail: "即将写入线上环境：HK prod",
    form: { from: "opsdesk", fields: [{ name: "confirm", type: "boolean", required: true }, { name: "note", required: false }] },
  });
  // 并行的别的调用跑完，不把表单清掉
  await hub.handle(t.id, token, "PostToolUse", { tool_name: "Read", tool_input: {}, tool_response: "", tool_use_id: "x" });
  expect(ledger.getTask(t.id)!.pendingConfirm).toEqual(p1);

  // 必填没填、没说答的是哪张、答的是别的表单：都不算数，表单留着
  expect(() => runner.confirm(t.id, true, undefined, { id: p1.toolUseId!, values: {} })).toThrow("还没填");
  expect(() => runner.confirm(t.id, true)).toThrow("不在了");
  expect(() => runner.confirm(t.id, true, undefined, { id: "form-old", values: { confirm: true } })).toThrow("不在了");
  expect(ledger.getTask(t.id)!.pendingConfirm).toEqual(p1);

  runner.confirm(t.id, true, undefined, { id: p1.toolUseId!, values: { confirm: true, note: "" } });
  await expect(first).resolves.toEqual({
    hookSpecificOutput: { hookEventName: "Elicitation", action: "accept", content: { confirm: true } },
  });
  const p2 = ledger.getTask(t.id)!.pendingConfirm!;
  expect(p2.detail).toBe("第二张");
  runner.confirm(t.id, false, undefined, { id: p2.toolUseId!, values: {} });
  await expect(second).resolves.toEqual({
    hookSpecificOutput: { hookEventName: "Elicitation", action: "decline" },
  });
  expect(ledger.getTask(t.id)!.pendingConfirm).toBeNull();
  // 没往终端里打任何按键
  expect(s.proc.written).toEqual([]);
});

test("an unanswered MCP form survives an agentd restart and is answered on the same card", async () => {
  const t = newTask();
  const ac = new AbortController();
  const running = runner.run(t, ac);
  const s = await started();
  await hub.handle(t.id, tokenOf(s.args), "UserPromptSubmit", {});
  const cut = hub.handle(t.id, tokenOf(s.args), "Elicitation", elicitation);
  await tick(5);
  const card = ledger.getTask(t.id)!.pendingConfirm!;

  const file = join(root, "recovery-form.json");
  rememberInterrupted(file, [t.id]);
  ac.abort(SHUTDOWN);
  await runner.shutdown();
  await running;
  await expect(cut).resolves.toEqual({});
  expect(ledger.getTask(t.id)!.pendingConfirm).toEqual(card);

  const [again] = recoverTasks(ledger, file).resumed;
  expect(again).toMatchObject({ status: "queued", resumePrompt: RESUME_FORM_NOTE, pendingConfirm: card });
  const next = makeRunner({});
  void next.run(again, new AbortController());
  const s2 = await started(2);
  const token = tokenOf(s2.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  expect(ledger.getTask(t.id)!.pendingConfirm).toEqual(card);
  const values = { confirm: true };
  // claude 还没重新提交：答了没人收，卡片不动
  expect(() => next.confirm(t.id, true, undefined, { id: card.toolUseId!, values })).toThrow("重新提交");
  expect(ledger.getTask(t.id)!.pendingConfirm).toEqual(card);

  const asked = hub.handle(t.id, token, "Elicitation", elicitation);
  await tick(5);
  expect(ledger.getTask(t.id)!.pendingConfirm).toEqual(card);
  next.confirm(t.id, true, undefined, { id: card.toolUseId!, values });
  await expect(asked).resolves.toMatchObject({ hookSpecificOutput: { action: "accept", content: values } });
  expect(ledger.getTask(t.id)!.pendingConfirm).toBeNull();
});

test("an MCP form goes away when claude stops waiting; ones the chat cannot draw stay in the terminal", async () => {
  const t = newTask();
  void runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  await hub.handle(t.id, token, "UserPromptSubmit", {});
  const gone = new AbortController();
  const waiting = hub.handle(t.id, token, "Elicitation", elicitation, gone.signal);
  await tick(5);
  expect(ledger.getTask(t.id)!.pendingConfirm).not.toBeNull();
  gone.abort();
  await expect(waiting).resolves.toEqual({});
  expect(ledger.getTask(t.id)!.pendingConfirm).toBeNull();

  expect(await hub.handle(t.id, token, "Elicitation", { ...elicitation, mode: "url" })).toEqual({});
  expect(
    await hub.handle(t.id, token, "Elicitation", {
      ...elicitation,
      requested_schema: { type: "object", properties: { a: { type: "object" } } },
    }),
  ).toEqual({});
  expect(ledger.getTask(t.id)!.pendingConfirm).toBeNull();

  const last = hub.handle(t.id, token, "Elicitation", elicitation);
  await tick(5);
  await terminals.kill(t.id);
  await expect(last).resolves.toEqual({});
  expect(ledger.getTask(t.id)!.pendingConfirm).toBeNull();
});

/** 起一个会话并跑完第一轮，返回往会话日志写一行的函数 */
async function firstRound() {
  const t = newTask();
  const first = runner.run(t, new AbortController());
  const s = await started();
  const token = tokenOf(s.args);
  const sid = s.args[s.args.indexOf("--session-id") + 1];
  const file = sessionPath("/work/repo", sid);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  await hub.handle(t.id, token, "UserPromptSubmit", { session_id: sid, transcript_path: file });
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "第一轮" });
  await first;
  const line = (x: unknown) => appendFileSync(file, JSON.stringify(x) + "\n");
  return { t, s, token, line, status: () => ledger.getTask(t.id)!.status };
}
const goal = (met: boolean, sentinel = false) => ({
  type: "attachment",
  attachment: { type: "goal_status", met, ...(sentinel ? { sentinel } : {}) },
});

test("/goal 没达成时 Stop 不算做完，核对达成了才收尾", async () => {
  const { t, token, line, status } = await firstRound();
  line(goal(false, true));
  await hub.handle(t.id, token, "UserPromptSubmit", { prompt: "Goal set: x" });
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "做了一半" });
  expect(status()).toBe("running");
  line(goal(false));
  await tick(700);
  expect(status()).toBe("running");
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "全做完了" });
  expect(status()).toBe("running");
  line(goal(true));
  await tick(700);
  expect(ledger.getTask(t.id)).toMatchObject({ status: "done", result: "全做完了" });
});

test("/goal 迟迟没有核对结果照常收尾；之后发现没达成、还在接着干，就拉回执行中", async () => {
  runner = makeRunner({ goalCheckMs: 50 });
  const { t, token, line, status } = await firstRound();
  line(goal(false, true));
  await hub.handle(t.id, token, "UserPromptSubmit", { prompt: "Goal set: x" });
  await hub.handle(t.id, token, "Stop", { last_assistant_message: "一半" });
  await tick(120);
  expect(status()).toBe("done");
  line(goal(false));
  await tick(700);
  expect(status()).toBe("running");
});

test("终端关着时发本地命令（/context）：有输出就收尾，不当成卡住；结果保留上一轮的", async () => {
  const { t, line, status } = await firstRound();
  await terminals.kill(t.id);
  await expect(runner.say(t.id, "/context")).resolves.toBe("resumed");
  const s2 = await started(2);
  expect(s2.args.slice(-2)).toEqual(["--", "/context"]);
  line({ type: "system", subtype: "local_command", content: "<local-command-stdout>用了 13%</local-command-stdout>" });
  await tick(700);
  expect(status()).toBe("running");
  await tick(1700);
  expect(ledger.getTask(t.id)).toMatchObject({ status: "done", result: "第一轮", resumePrompt: null });
});

test("终端关着时发开面板的命令（/mcp）：面板出来就收尾", async () => {
  const { t, status } = await firstRound();
  await terminals.kill(t.id);
  await runner.say(t.id, "/mcp");
  const s2 = await started(2);
  s2.proc.emit("──────\r\n ❯ \r\n ⏵⏵ bypass permissions on\r\n▔▔▔▔▔▔▔▔▔▔▔▔\r\n MCP servers\r\n ❯ agent\r\n");
  await tick(50);
  expect(status()).toBe("done");
  // 面板摆进对话；底栏被动画刷走了也还在
  expect(ledger.getTask(t.id)!.terminalDialog?.text).toBe(PANEL_TEXT);
  s2.proc.emit("x".repeat(9000));
  await tick(20);
  expect(ledger.getTask(t.id)!.terminalDialog?.text).toBe(PANEL_TEXT);
  // 你自己按 Esc 关了：卡片跟着收
  s2.proc.emit("\r\n ❯ \r\n ⏵⏵ bypass permissions on");
  await tick(20);
  expect(ledger.getTask(t.id)!.terminalDialog).toBeNull();
  expect(ledger.getTask(t.id)!.resumePrompt).toBeNull();
});

test("上一条斜杠命令的面板还开着：再说话先按 Esc 关掉；命令有了输出、普通的话、路径都不按", async () => {
  const { t, s, line } = await firstRound();
  await runner.say(t.id, "/usage");
  await runner.say(t.id, "接着做");
  expect(s.proc.written).toEqual([bracketed("/usage"), "\r", "\x1b", bracketed("接着做"), "\r"]);
  s.proc.written.length = 0;
  await runner.say(t.id, "/Users/x/a.png 看下");
  await runner.say(t.id, "/context");
  line({ type: "user", message: { content: "<local-command-stdout>ok</local-command-stdout>" } });
  await tick(700);
  await runner.say(t.id, "好");
  expect(s.proc.written).not.toContain("\x1b");
});

test("上下文过半时你自己发 /compact：直接交给 claude，agentd 不先压一遍", async () => {
  const compacts: string[] = [];
  runner = makeRunner({ compact: async (o) => (compacts.push(o.sessionId), null) });
  const { t, s } = await firstRound();
  ledger.updateTask(t.id, { contextTokens: 900_000 });
  await expect(runner.say(t.id, "/compact")).resolves.toBe("sent");
  expect(s.proc.written[0]).toBe(bracketed("/compact"));
  await terminals.kill(t.id);
  await expect(runner.say(t.id, "/compact")).resolves.toBe("resumed");
  await started(2);
  expect(compacts).toEqual([]);
});
