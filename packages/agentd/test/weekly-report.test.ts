import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import type { Task } from "@personal-agent/protocol";
import { Ledger } from "../src/ledger/ledger.js";
import { ensureDataDir, resolvePaths } from "../src/paths.js";
import {
  WeeklyReport,
  autoAt,
  weekStart,
  weeklyReportKey,
  type WeeklyReportConfig,
} from "../src/weekly-report.js";

let ledger: Ledger;
let enqueued: Task[];
let now: Date;
let cfg: WeeklyReportConfig;
let wr: WeeklyReport;
beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), "pa-weekly-")));
  await ensureDataDir(p);
  ledger = Ledger.open(p);
  enqueued = [];
  cfg = { enabled: true, weekday: 5, time: "18:00" };
  // 2026-12-18 是周五
  now = new Date(2026, 11, 18, 17, 59);
  wr = new WeeklyReport({
    ledger,
    queue: { enqueue: (t) => enqueued.push(t) },
    config: () => cfg,
    now: () => now,
  });
});

test("week starts on Monday, Sunday belongs to the week before", () => {
  expect(weekStart(new Date(2026, 11, 18))).toEqual(new Date(2026, 11, 14));
  expect(weekStart(new Date(2026, 11, 20, 23))).toEqual(new Date(2026, 11, 14));
  expect(weekStart(new Date(2026, 11, 21, 1))).toEqual(new Date(2026, 11, 21));
  expect(weeklyReportKey(new Date(2026, 11, 20))).toBe(
    "weekly-report:2026-12-14",
  );
  expect(autoAt(new Date(2026, 11, 15), cfg)).toEqual(
    new Date(2026, 11, 18, 18, 0),
  );
});

test("nothing before Friday 18:00, one task at 18:00, never twice in the same week", () => {
  expect(wr.tick()).toBeNull();
  now = new Date(2026, 11, 18, 18, 0);
  const t = wr.tick();
  expect(t).toMatchObject({
    objectKey: "weekly-report:2026-12-14",
    status: "queued",
  });
  expect(t!.prompt).toMatch(/^\/weekly-report/);
  expect(t!.prompt).toContain("2026-12-14 ~ 2026-12-18");
  ledger.updateTask(t!.id, { status: "failed", error: "x" });
  now = new Date(2026, 11, 19, 10, 0);
  expect(wr.tick()).toBeNull();
  expect(enqueued).toHaveLength(1);
});

test("missed while agentd was down: catches up later the same week, not the next week", () => {
  now = new Date(2026, 11, 20, 9, 0);
  expect(wr.tick()).not.toBeNull();
  now = new Date(2026, 11, 21, 9, 0);
  expect(wr.tick()).toBeNull();
});

test("a manual run on a holiday counts for the week, so the Friday run is skipped", () => {
  now = new Date(2026, 11, 17, 15, 0);
  const t = wr.start("周五放假");
  expect(t.prompt).toContain("手动提前触发");
  expect(t.prompt).toContain("我的补充：周五放假");
  expect(() => wr.start(null)).toThrow("本周周报正在写");
  ledger.updateTask(t.id, { status: "done" });
  now = new Date(2026, 11, 18, 18, 30);
  expect(wr.tick()).toBeNull();
  expect(wr.status()).toMatchObject({
    week: "2026-12-14",
    task: { id: t.id, status: "done" },
  });
  // 写完了还能重写
  expect(wr.start(null).id).not.toBe(t.id);
});

test("disabled: no auto run, manual still works", () => {
  cfg = { ...cfg, enabled: false };
  now = new Date(2026, 11, 18, 19, 0);
  expect(wr.tick()).toBeNull();
  expect(wr.status().enabled).toBe(false);
  expect(wr.start(null)).toMatchObject({ status: "queued" });
});
