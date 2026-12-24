// 出错或中断的任务重新跑一遍：claude 会话开起来过就接着那个会话，没开起来（启动就卡住）就从头跑原来的话。
import { existsSync } from "node:fs";
import type { Task } from "@personal-agent/protocol";
import type { Ledger } from "./ledger/ledger.js";
import { RETRY_NOTE, withUndelivered } from "./notes.js";
import { sessionFile } from "./pty/transcript.js";

/** 接着原会话重跑时打进去的话：上一轮可能做了一半 */
export { RETRY_NOTE };

export interface RetryDeps {
  ledger: Ledger;
  enqueue: (t: Task) => void;
  /** 结束任务还开着的终端（卡在启动界面的那个），没有终端模式时不传 */
  closeTerminal?: (taskId: string) => Promise<void>;
  /** claude 会话文件在不在（测试里换掉） */
  hasSession?: (t: Task) => boolean;
}

const defaultHasSession = (t: Task) =>
  !!t.sessionId && existsSync(sessionFile(t.cwd, t.sessionId));

export class RetryError extends Error {}

export async function retryTask(id: string, deps: RetryDeps): Promise<Task> {
  const { ledger } = deps;
  const t = ledger.getTask(id);
  if (!t) throw new RetryError("任务不存在");
  if (t.status !== "failed" && t.status !== "cancelled")
    throw new RetryError("只有出错、中断或取消的任务能重新运行");
  await deps.closeTerminal?.(id);
  const resume = (deps.hasSession ?? defaultHasSession)(t);
  // 任务上还留着 resumePrompt：上一轮要交给它的话（如 Slack 新消息、你的决定）没送到，跟着一起重发
  const fresh = withUndelivered(t.prompt, t.resumePrompt);
  const next = ledger.updateTask(id, {
    status: "queued",
    error: null,
    finishedAt: null,
    waitingFor: null,
    // 会话文件都没有：claude 没真正开始过，--resume 接不上，换个新会话从头跑原来的话
    ...(resume
      ? { resumePrompt: withUndelivered(RETRY_NOTE, t.resumePrompt) }
      : {
          resumePrompt: fresh === t.prompt ? null : fresh,
          sessionId: null,
        }),
  });
  deps.enqueue(next);
  return next;
}
