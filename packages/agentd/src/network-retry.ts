// 因为断网、电脑睡眠而失败的任务：网络恢复后自动接着跑。agentd 重启过也照样补上（从 ledger 里找）。
// 刚醒来时网络、VPN 常常还没稳，接上又断的隔一阵再试，间隔越来越长；连着试满次数才等你手动「重新运行」。
// 中间做成过一轮就重新计数。
import type { Task } from "@personal-agent/protocol";
import type { Ledger } from "./ledger/ledger.js";

/** 失败超过这么久的不再自动重跑：事情多半已经过去了（留够一个周末） */
export const NETWORK_RETRY_WITHIN_MS = 3 * 24 * 60 * 60 * 1000;

/** 连着第 n 次重跑前至少隔多久（从上一次重跑算起）；用完就不再自动重跑 */
export const RETRY_DELAYS_MS = [0, 1, 5, 15, 30, 30, 30, 30].map(
  (m) => m * 60_000,
);

const NETWORK_ERRORS = [
  /拉不到组织配置/,
  /couldn't load your organization's settings: the reply came from a network proxy/i,
  /API Error: (Can't reach the API server|Request blocked before it reached|Connection (?:error|lost|dropped|closed)|Unable to connect|Request timed out)/i,
  // 回复收到一半断了：电脑睡着了，或者连接断了、不再有数据
  /API Error: (Your computer went to sleep|The response (?:stalled|stopped arriving)|Part of the response never arrived)/i,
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

/** 连着自动重跑了几次、最近一次什么时候；存成「次数|时间」，旧版只存了时间，算一次 */
function parseMark(v: string | null | undefined): { n: number; at: number } {
  if (!v) return { n: 0, at: 0 };
  const [a, b] = v.split("|");
  return b ? { n: Number(a), at: Date.parse(b) } : { n: 1, at: Date.parse(a) };
}

export class NetworkRetry {
  private busy = false;

  constructor(private deps: NetworkRetryDeps) {
    // 做成过一轮：次数清零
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
      const { n, at } = parseMark(ledger.getCursor(markKey(t.id)));
      if (n >= RETRY_DELAYS_MS.length || now - at < RETRY_DELAYS_MS[n])
        return false;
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
      let count = 0;
      // 探测期间你可能已经手动重跑或移除了，重新取一遍
      for (const t of this.due()) {
        const key = markKey(t.id);
        const n = parseMark(this.deps.ledger.getCursor(key)).n + 1;
        const at = new Date((this.deps.now ?? Date.now)()).toISOString();
        this.deps.ledger.setCursor(key, `${n}|${at}`);
        try {
          await this.deps.retry(t.id);
          count++;
          this.deps.log?.(`[agentd] 网络恢复，自动重跑任务 ${t.id}（第 ${n} 次）`);
        } catch (e) {
          this.deps.log?.(
            `[agentd] 任务 ${t.id} 没能自动重跑：${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
      return count;
    } finally {
      this.busy = false;
    }
  }
}
