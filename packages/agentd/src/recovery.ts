// agentd 重启后接着跑被打断的任务：退出时记下打断了哪些，启动时让它们重新排队、续同一个 claude 会话。
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import type { Task } from "@personal-agent/protocol";
import type { Ledger } from "./ledger/ledger.js";

import { RESUME_FORM_NOTE, RESUME_NOTE } from "./notes.js";

/** 续跑时打进会话的话：上一步可能做了一半 */
export { RESUME_NOTE };

/** agentd 连续崩溃（没走正常退出）打断同一个任务这么多次就不再续跑：防止某个任务一跑就把 agentd 弄崩、无限循环 */
export const MAX_RESUMES = 5;

interface State {
  /** 上次正常退出时被打断的任务 */
  interrupted: string[];
  /** 每个任务连续因为崩溃续跑了几次；正常重启、关机，或某次重启时它不在续跑之列就清零 */
  attempts: Record<string, number>;
  /** 上次是正常退出的（重启、关机），不是崩了；启动时清掉 */
  clean?: boolean;
  /** 上次退出时开着、在等你接着说话的任务终端：重启后重新打开 */
  idle: string[];
}

export function readState(file: string): State {
  if (!existsSync(file)) return { interrupted: [], attempts: {}, idle: [] };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<State>;
    return {
      interrupted: Array.isArray(raw.interrupted) ? raw.interrupted : [],
      attempts: raw.attempts ?? {},
      idle: Array.isArray(raw.idle) ? raw.idle : [],
      ...(raw.clean === true ? { clean: true } : {}),
    };
  } catch {
    return { interrupted: [], attempts: {}, idle: [] };
  }
}

function writeState(file: string, s: State): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(s));
  renameSync(tmp, file);
}

/** 启动时调用：返回要重新入队的任务（按创建先后）、记为中断失败的、其中因为续跑次数用完而放弃的，以及要重新打开的空闲终端 */
export function recoverTasks(
  ledger: Ledger,
  file: string,
  max = MAX_RESUMES,
): { resumed: Task[]; failed: Task[]; gaveUp: Task[]; reopen: string[] } {
  const prev = readState(file);
  const gaveUp: Task[] = [];
  const started = new Set<string>();
  const { resumed, failed } = ledger.recoverInterrupted({
    interrupted: prev.interrupted,
    note: (t) => (t.pendingConfirm?.form ? RESUME_FORM_NOTE : RESUME_NOTE),
    resume: (t) => {
      // 还没开跑的排队任务不算被打断，照常排队
      if (t.status === "queued") return true;
      // 正常重启、关机不怪任务，重启多少次都接着跑
      if (prev.clean) return true;
      if ((prev.attempts[t.id] ?? 0) >= max) {
        gaveUp.push(t);
        return false;
      }
      started.add(t.id);
      return true;
    },
  });
  const attempts: Record<string, number> = {};
  for (const id of started) attempts[id] = (prev.attempts[id] ?? 0) + 1;
  // 要续跑的任务自己会起终端，不用另外打开
  const busy = new Set(resumed.map((t) => t.id));
  const reopen = prev.idle.filter((id) => !busy.has(id));
  // 先写下计数再开跑：就算这次又崩了，下次也知道续过几次；空闲终端只重开这一次
  writeState(file, { interrupted: [], attempts, idle: [] });
  return { resumed, failed, gaveUp, reopen };
}

/** 退出时调用：记下这次打断了哪些任务（运行中的和排队的）下次启动接着跑，以及开着的空闲终端下次重新打开 */
export function rememberInterrupted(
  file: string,
  ids: string[],
  idle: string[] = [],
): void {
  writeState(file, { ...readState(file), interrupted: ids, idle, clean: true });
}

/** 重新打开空闲终端时写进终端的说明 */
export const REOPEN_NOTE =
  "—— agentd 重启过，接着这个会话（没提交的输入丢了，重新说一遍）——";
