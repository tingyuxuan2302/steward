// 因为网络断了而失败的任务：网络恢复后自动重跑一次。agentd 重启过也照样补上（从 ledger 里找）。
// 自动重跑后又因为网络失败的不再管，等你手动「重新运行」；中间做成过一轮就重新给一次机会。
import type { Task } from "@personal-agent/protocol";
import type { Ledger } from "./ledger/ledger.js";

/** 失败超过这么久的不再自动重跑：事情多半已经过去了（留够一个周末） */
export const NETWORK_RETRY_WITHIN_MS = 3 * 24 * 60 * 60 * 1000;

const NETWORK_ERRORS = [
  /拉不到组织配置/,
  /couldn't load your organization's settings: the reply came from a network proxy/i,
  /API Error: (Can't reach the API server|Request blocked before it reached|Connection error|Unable to connect)/i,
  /API Error\b.*\b(ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETDOWN|ENETUNREACH)\b/i,
];

export function isNetworkError(error: string | null): boolean {
  return !!error && NETWORK_ERRORS.some((r) => r.test(error));
}

/** 能不能连到 Anthropic：没带凭证会回 401，但有 request-id 就说明真到了；被代理或地区限制拦下的没有 */
export async function anthropicReachable(
  f: typeof fetch = fetch,
): Promise<boolean> {
  try {
    const r = await f("https://api.anthropic.com/v1/models", {
      signal: AbortSignal.timeout(10_000),
    });
    await r.body?.cancel();
    return r.headers.has("request-id");
  } catch {
    return false;
  }
}

export interface NetworkRetryDeps {
  ledger: Ledger;
  awake: () => Promise<boolean>;
  reachable: () => Promise<boolean>;
  retry: (id: string) => Promise<unknown>;
  log?: (m: string) => void;
  now?: () => number;
}

const markKey = (id: string) => `network-retry:${id}`;

export class NetworkRetry {
  private busy = false;

  constructor(private deps: NetworkRetryDeps) {
    // 做成过一轮：下次再断网还能自动重跑
    deps.ledger.onChange((m) => {
      if (m.type !== "task") return;
      const { id, status } = m.task;
      if (status !== "done" && !status.startsWith("waiting_")) return;
      if (deps.ledger.getCursor(markKey(id)))
        deps.ledger.setCursor(markKey(id), "");
    });
  }

  private due(): Task[] {
    const { ledger } = this.deps;
    const now = (this.deps.now ?? Date.now)();
    return ledger.listTasks({ status: ["failed"] }).filter((t) => {
      if (!isNetworkError(t.error) || t.dismissedAt) return false;
      if (now - Date.parse(t.finishedAt ?? t.createdAt) > NETWORK_RETRY_WITHIN_MS)
        return false;
      if (ledger.getCursor(markKey(t.id))) return false;
      // 同一个 Slack 会话后来又起了新任务：那边已经接手，别重复处理
      return !(
        t.objectKey?.startsWith("slack:") &&
        ledger.latestTaskFor(t.objectKey)?.id !== t.id
      );
    });
  }

  /** 返回重跑了几个 */
  async tick(): Promise<number> {
    if (this.busy) return 0;
    this.busy = true;
    try {
      if (!this.due().length) return 0;
      if (!(await this.deps.awake()) || !(await this.deps.reachable()))
        return 0;
      let n = 0;
      // 探测期间你可能已经手动重跑或移除了，重新取一遍
      for (const t of this.due()) {
        this.deps.ledger.setCursor(markKey(t.id), new Date().toISOString());
        try {
          await this.deps.retry(t.id);
          n++;
          this.deps.log?.(`[agentd] 网络恢复，自动重跑任务 ${t.id}`);
        } catch (e) {
          this.deps.log?.(
            `[agentd] 任务 ${t.id} 没能自动重跑：${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      return n;
    } finally {
      this.busy = false;
    }
  }
}
