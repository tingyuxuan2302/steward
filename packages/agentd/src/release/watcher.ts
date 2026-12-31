// 盯待办里提到的 release MR：合入了没有、生产上线了没有，全部上线后自动勾掉待办。
//
// 盯哪个仓库、产物在哪由 config.yaml 的 release 定，不配就不盯。
// 判据以产物为准：产物页里埋着 commit-sha，
// 这次合入的提交是它的祖先才算上线。release 的部署是 release-<app>-* 标签流水线里手动点的，
// 「MR 合了」和「生产有了」之间可能隔半天，所以不能看 MR 状态就算数。
// 香港和美国各有一份产物，两边的部署是分开手动点的。
// 美国一直会查、会显示；但只有待办里提到美国（release.usPattern）时，才要求美国也上线才算完成——
// 代码里看不出某次发布要不要上美国，只发香港的需求不能一直挂着。
import type {
  ReleaseMr,
  ReleaseState,
  ReleaseWatch,
  Todo,
} from "@personal-agent/protocol";
import type { ReleaseConfig } from "../config.js";
import { glabExec, type GlabExec } from "../branches.js";

export type Region = "hk" | "us";
const escapeRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mrRe = (c: ReleaseConfig) =>
  new RegExp(
    `https://${escapeRe(c.gitlabHost)}/${escapeRe(c.project)}/-/merge_requests/(\\d+)`,
    "g",
  );
const SHA_RE = /commit-sha"\s+content="([0-9a-f]{40})"/;

/** 待办说明和执行结果里出现的这个仓库的 MR 号（去重，保持出现顺序） */
export function mrIidsOf(todo: Todo, c: ReleaseConfig): number[] {
  const text = [todo.detail, todo.work?.result].filter(Boolean).join("\n");
  return [...new Set([...text.matchAll(mrRe(c))].map((m) => Number(m[1])))];
}

/** 待办里提到美国（release.usPattern）：要求美国生产也上线才算完成 */
export function needsUs(todo: Todo, c: ReleaseConfig): boolean {
  const text = [todo.title, todo.detail, todo.work?.result]
    .filter(Boolean)
    .join("\n");
  return new RegExp(c.usPattern).test(text);
}

/** 改动路径 → 产物目录名：apps/<x>/ 和 packages/<x>/ 的第二段；共享包（share 等）没有自己的产物，靠探测排除 */
export function appDirsOf(paths: string[]): string[] {
  const dirs = paths
    .map((p) => /^(?:apps|packages)\/([^/]+)\//.exec(p)?.[1])
    .filter((d): d is string => !!d);
  return [...new Set(dirs)];
}

const ORDER: ReleaseState[] = [
  "closed",
  "waiting_merge",
  "unknown",
  "waiting_deploy",
  "deployed",
];
/** 多个 MR 时取最靠前的那一段：有一个没合就是「等合入」，全部上线才算上线 */
const overall = (mrs: ReleaseMr[]): ReleaseState =>
  ORDER.find((s) => mrs.some((m) => m.state === s)) ?? "unknown";

interface MrInfo {
  state: "opened" | "merged" | "closed" | "locked";
  target_branch: string;
  web_url: string;
  merge_commit_sha: string | null;
  squash_commit_sha: string | null;
  sha: string;
}

export interface ReleaseWatcherDeps {
  config: ReleaseConfig;
  listOpenTodos: () => Todo[];
  setRelease: (id: string, watch: ReleaseWatch | null) => void;
  /** 全部上线：勾掉待办 */
  complete: (id: string) => void;
  glab?: GlabExec;
  /** 读生产产物里的 commit-sha；产物不存在（共享包）返回 null */
  deployedSha?: (app: string, region: Region) => Promise<string | null>;
  cwd: string;
  now?: () => Date;
}

const fetchDeployedSha = async (
  c: ReleaseConfig,
  app: string,
  region: Region,
): Promise<string | null> => {
  const r = await fetch(`${c.assets[region].replaceAll("{app}", app)}?t=${Date.now()}`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (r.status === 404 || r.status === 403) return null;
  if (!r.ok) throw new Error(`读 ${app} 产物失败：HTTP ${r.status}`);
  return SHA_RE.exec(await r.text())?.[1] ?? null;
};

export class ReleaseWatcher {
  /** MR 号 → 不是 release MR（向 saas 等合的），不再查 */
  private skip = new Set<number>();
  /** MR 号 → 涉及的产物目录（合入后不会再变，只查一次） */
  private apps = new Map<number, string[]>();
  private running = false;

  private enc: string;

  constructor(private deps: ReleaseWatcherDeps) {
    this.enc = encodeURIComponent(deps.config.project);
  }

  private api<T>(path: string): Promise<T> {
    // agentd 不在仓库目录里跑：不指明域名，glab 会去查 gitlab.com
    return (this.deps.glab ?? glabExec)(
      ["api", path, "--hostname", this.deps.config.gitlabHost],
      this.deps.cwd,
    ).then((out) => JSON.parse(out) as T);
  }

  private async appsOf(iid: number): Promise<string[]> {
    const hit = this.apps.get(iid);
    if (hit) return hit;
    const d = await this.api<{
      changes: { new_path: string; old_path: string }[];
    }>(`projects/${this.enc}/merge_requests/${iid}/changes`);
    const dirs = appDirsOf(d.changes.flatMap((c) => [c.new_path, c.old_path]));
    this.apps.set(iid, dirs);
    return dirs;
  }

  /** sha 是 head 的祖先（或就是它） */
  private async contains(head: string, sha: string): Promise<boolean> {
    if (head === sha) return true;
    const r = await this.api<{ id: string }>(
      `projects/${this.enc}/repository/merge_base?refs[]=${sha}&refs[]=${head}`,
    );
    return r.id === sha;
  }

  /** 查一个 MR；不是 release MR 返回 null */
  private async checkMr(
    iid: number,
    needUs: boolean,
  ): Promise<ReleaseMr | null> {
    const mr = await this.api<MrInfo>(
      `projects/${this.enc}/merge_requests/${iid}`,
    );
    if (!/^release/.test(mr.target_branch)) {
      this.skip.add(iid);
      return null;
    }
    const base = { iid, url: mr.web_url };
    if (mr.state === "closed") return { ...base, state: "closed", apps: [] };
    if (mr.state !== "merged")
      return { ...base, state: "waiting_merge", apps: [] };
    const merged = mr.merge_commit_sha ?? mr.squash_commit_sha ?? mr.sha;
    const read = 
      this.deps.deployedSha ??
      ((app: string, region: Region) =>
        fetchDeployedSha(this.deps.config, app, region));
    const apps: ReleaseMr["apps"] = [];
    for (const app of await this.appsOf(iid)) {
      const sha = await read(app, "hk");
      if (sha === null) continue; // 共享包，没有自己的产物
      const usSha = await read(app, "us");
      apps.push({
        app,
        deployed: await this.contains(sha, merged),
        us: usSha === null ? null : await this.contains(usSha, merged),
      });
    }
    if (apps.length === 0) return { ...base, state: "unknown", apps };
    const done = apps.every(
      (a) => a.deployed && (!needUs || a.us !== false),
    );
    return { ...base, state: done ? "deployed" : "waiting_deploy", apps };
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const todo of this.deps.listOpenTodos()) {
        const iids = mrIidsOf(todo, this.deps.config).filter((i) => !this.skip.has(i));
        if (iids.length === 0) continue;
        // 已经有了最终结论的 MR 不用再查
        const needUs = needsUs(todo, this.deps.config);
        // 要不要美国变了（待办被改写），之前的结论作废
        const prev = new Map(
          todo.release?.needUs === needUs
            ? todo.release.mrs.map((m) => [m.iid, m])
            : [],
        );
        const mrs: ReleaseMr[] = [];
        try {
          for (const iid of iids) {
            const p = prev.get(iid);
            const m =
              p && (p.state === "deployed" || p.state === "closed")
                ? p
                : await this.checkMr(iid, needUs);
            if (m) mrs.push(m);
          }
        } catch (e) {
          // 网络 / glab 失败：沿用上一次的结果，下一轮再查
          console.log(
            `[agentd] 查 release 上线进度失败：${e instanceof Error ? e.message : String(e)}`,
          );
          continue;
        }
        if (mrs.length === 0) continue;
        const state = overall(mrs);
        const same =
          todo.release &&
          todo.release.state === state &&
          todo.release.needUs === needUs &&
          JSON.stringify(todo.release.mrs) === JSON.stringify(mrs);
        if (!same)
          this.deps.setRelease(todo.id, {
            state,
            needUs,
            mrs,
            checkedAt: (this.deps.now?.() ?? new Date()).toISOString(),
          });
        // 它还在做（比如正在填表）时先不勾，做完下一轮再勾
        const busy =
          todo.work?.status === "queued" || todo.work?.status === "running";
        if (state === "deployed" && !busy) this.deps.complete(todo.id);
      }
    } finally {
      this.running = false;
    }
  }
}
