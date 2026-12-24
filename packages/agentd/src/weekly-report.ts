// 周报：每周固定时间（默认周五 18:00）自动派一个任务，按 weekly-report skill 写进 OKR 系统；
// 遇到节假日可以在客户端提前手动触发。同一周只自动派一次：这周已经有周报任务（手动的也算）就不再自动派。
import { homedir } from "node:os";
import type { Task, WeeklyReportState } from "@personal-agent/protocol";
import type { Ledger } from "./ledger/ledger.js";

export interface WeeklyReportConfig {
  enabled: boolean;
  /** 星期几自动写：1 = 周一 … 7 = 周日 */
  weekday: number;
  /** 几点写，本机时间 HH:MM */
  time: string;
}

const pad = (n: number) => String(n).padStart(2, "0");
const ymd = (d: Date) =>
  `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** 本周周一 00:00（本机时间） */
export function weekStart(now: Date): Date {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

/** 周报任务挂在这一周的周一上，同一周的任务都在这个键下 */
export const weeklyReportKey = (now: Date) =>
  `weekly-report:${ymd(weekStart(now))}`;

/** 本周自动写的时间点 */
export function autoAt(now: Date, c: WeeklyReportConfig): Date {
  const d = weekStart(now);
  const [h, m] = c.time.split(":").map(Number);
  d.setDate(d.getDate() + c.weekday - 1);
  d.setHours(h, m, 0, 0);
  return d;
}

export function weeklyReportPrompt(
  now: Date,
  manual: boolean,
  instruction: string | null,
): string {
  const mon = weekStart(now);
  const fri = new Date(mon);
  fri.setDate(fri.getDate() + 4);
  const lines = [
    "/weekly-report",
    "",
    `写本周（${ymd(mon)} ~ ${ymd(fri)}）的周报，今天是 ${ymd(now)}。${manual ? "这是我手动提前触发的（多半是周五放假），时间窗口照样取到周五。" : "这是每周定时自动派的。"}`,
    "按 skill 走完：每个 KR 写一条周报，同时同步季度 OKR 的 desc，直接写进 OKR 系统，不用逐条问我。",
    "拿不准、要我拍板的（比如某个需求归哪个 KR、进度口径冲突）用 request_decision 一次问完，不要猜。",
    "总结里按 KR 列出写了什么、哪些 desc 改了，附 OKR 系统里的链接。",
  ];
  if (instruction?.trim()) lines.push("", `我的补充：${instruction.trim()}`);
  return lines.join("\n");
}

export interface WeeklyReportDeps {
  ledger: Pick<Ledger, "createTask" | "latestTaskFor" | "activeTaskFor">;
  queue: { enqueue: (t: Task) => void };
  config: () => WeeklyReportConfig;
  now?: () => Date;
  log?: (m: string) => void;
}

export class WeeklyReport {
  constructor(private deps: WeeklyReportDeps) {}

  private now() {
    return this.deps.now?.() ?? new Date();
  }

  status(): WeeklyReportState {
    const now = this.now();
    const c = this.deps.config();
    const t = this.deps.ledger.latestTaskFor(weeklyReportKey(now));
    return {
      enabled: c.enabled,
      week: ymd(weekStart(now)),
      autoAt: autoAt(now, c).toISOString(),
      task: t ? { id: t.id, status: t.status } : null,
    };
  }

  /** 定时看一眼：到点了、这周还没有周报任务就派一个。agentd 停机错过了，同一周内启动后补上 */
  tick(): Task | null {
    const now = this.now();
    const c = this.deps.config();
    if (!c.enabled || now < autoAt(now, c)) return null;
    if (this.deps.ledger.latestTaskFor(weeklyReportKey(now))) return null;
    this.deps.log?.("[agentd] 到点写周报");
    return this.create(now, false, null);
  }

  /** 手动触发：节假日提前写、或者写完了要重写；正在写时不重复派 */
  start(instruction: string | null): Task {
    const now = this.now();
    const active = this.deps.ledger.activeTaskFor(weeklyReportKey(now));
    if (active)
      throw new Error(
        active.status === "waiting_decision"
          ? "本周周报在等你决定，先去处理"
          : "本周周报正在写",
      );
    return this.create(now, true, instruction);
  }

  private create(now: Date, manual: boolean, instruction: string | null): Task {
    const task = this.deps.ledger.createTask({
      source: "adhoc",
      objectKey: weeklyReportKey(now),
      prompt: weeklyReportPrompt(now, manual, instruction),
      cwd: homedir(),
    });
    this.deps.queue.enqueue(task);
    return task;
  }
}
