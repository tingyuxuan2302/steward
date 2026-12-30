import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import { Ledger } from "../src/ledger/ledger.js";
import {
  anthropicReachable,
  isNetworkError,
  NetworkRetry,
  RETRY_DELAYS_MS,
} from "../src/network-retry.js";
import { ensureDataDir, resolvePaths } from "../src/paths.js";
import { parseAwake } from "../src/power.js";
import {
  STARTUP_BLOCKED_ERROR,
  STUCK_ERROR,
} from "../src/runner/terminal-runner.js";

let ledger: Ledger;
let awake: boolean;
let online: boolean;
let now: number;
let retried: string[];
let nr: NetworkRetry;
beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), "pa-netretry-")));
  await ensureDataDir(p);
  ledger = Ledger.open(p);
  awake = online = true;
  retried = [];
  now = Date.now();
  nr = new NetworkRetry({
    ledger,
    now: () => now,
    awake: async () => awake,
    reachable: async () => online,
    retry: async (id) => {
      retried.push(id);
      ledger.updateTask(id, { status: "queued", error: null });
    },
  });
});
const fail = (id: string, error = STARTUP_BLOCKED_ERROR, at = Date.now()) =>
  ledger.updateTask(id, {
    status: "failed",
    error,
    finishedAt: new Date(at).toISOString(),
  });
const mk = (objectKey?: string) =>
  ledger.createTask({ source: "slack", prompt: "x", cwd: "/", objectKey }).id;

test("只认断网类的错误", () => {
  expect(isNetworkError(STARTUP_BLOCKED_ERROR)).toBe(true);
  expect(
    isNetworkError(
      "API Error: Can't reach the API server — check your internet or DNS (ENOTFOUND)",
    ),
  ).toBe(true);
  for (const e of [
    "Your computer went to sleep mid-response. The response above may be incomplete.",
    "Connection lost mid-response. The response above may be incomplete.",
    "Connection dropped (ECONNRESET). A VPN, firewall, or security software can cause this.",
    "The response stopped arriving. The response above may be incomplete.",
    "Part of the response never arrived and no response was produced. Try again.",
  ])
    expect(isNetworkError(`API Error: ${e}`)).toBe(true);
  for (const e of [null, STUCK_ERROR, "终端已退出（exit 129）", "API Error: 400 bad request"])
    expect(isNetworkError(e)).toBe(false);
});

test("没醒或没网时不动，恢复后重跑", async () => {
  const id = mk();
  fail(id);
  awake = false;
  expect(await nr.tick()).toBe(0);
  awake = true;
  online = false;
  expect(await nr.tick()).toBe(0);
  online = true;
  expect(await nr.tick()).toBe(1);
  expect(retried).toEqual([id]);
});

test("接上又断的隔一阵再试，间隔越来越长，试满次数为止", async () => {
  const id = mk();
  for (const [i, delay] of RETRY_DELAYS_MS.entries()) {
    fail(id, STARTUP_BLOCKED_ERROR, now);
    if (delay) {
      now += delay - 1;
      expect(await nr.tick()).toBe(0);
      now += 1;
    }
    expect(await nr.tick()).toBe(1);
    expect(retried).toHaveLength(i + 1);
  }
  fail(id, STARTUP_BLOCKED_ERROR, now);
  now += 60 * 60_000;
  expect(await nr.tick()).toBe(0);
});

test("做成过一轮就重新计数，再断网马上能重跑", async () => {
  const id = mk();
  fail(id);
  await nr.tick();
  fail(id);
  expect(await nr.tick()).toBe(0);
  ledger.updateTask(id, { status: "done" });
  fail(id);
  expect(await nr.tick()).toBe(1);
});

test("旧版只存了时间的标记算重跑过一次", async () => {
  const id = mk();
  fail(id);
  ledger.setCursor(`network-retry:${id}`, new Date(now).toISOString());
  expect(await nr.tick()).toBe(0);
  now += RETRY_DELAYS_MS[1];
  expect(await nr.tick()).toBe(1);
});

test("太久以前的、移除了的、同一 Slack 会话已有新任务的不重跑", async () => {
  fail(mk(), STARTUP_BLOCKED_ERROR, Date.now() - 4 * 86400_000);
  const gone = mk();
  fail(gone);
  ledger.updateTask(gone, { dismissedAt: new Date().toISOString() });
  const old = mk("slack:C1:1.1");
  fail(old);
  await new Promise((r) => setTimeout(r, 5));
  mk("slack:C1:1.1");
  expect(await nr.tick()).toBe(0);
});

test("到没到 Anthropic 看 request-id，不看状态码", async () => {
  const res = (status: number, headers = {}) =>
    (async () => new Response("{}", { status, headers })) as typeof fetch;
  expect(await anthropicReachable(res(401, { "request-id": "r" }))).toBe(true);
  expect(await anthropicReachable(res(403))).toBe(false);
  expect(
    await anthropicReachable((async () => {
      throw new Error("ENOTFOUND");
    }) as typeof fetch),
  ).toBe(false);
});

test("短暂唤醒没有 Graphics 能力；认不出时当作醒着", () => {
  const s = (c: string) =>
    `Current System Capabilities are: ${c}\nCurrent Power State: 4\n`;
  expect(parseAwake(s("CPU Graphics Audio Network "))).toBe(true);
  expect(parseAwake(s("CPU Network "))).toBe(false);
  expect(parseAwake("")).toBe(true);
});
