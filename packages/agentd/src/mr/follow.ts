// agent 提了 MR 后登记（watch_mr），这里盯它到部署完：MR 流水线 → 合入 → 合入后的流水线 → 各环境部署。
// 有进展或出问题就接着那个任务的会话叫它：部署好了去 Meegle 推进状态、写评论，失败了去看原因。
//
// 「合入」不等于「部署」：部署由环境分支或标签的流水线完成，常常是别人隔一阵才发。
// 判据是：某条流水线的提交包含这次合入，且里面对应环境、应用、地区的部署 job 成功了。
// 看 job 不看流水线状态——部署 job 可能是手动的或 allow_failure，没部署、部署挂了流水线都会显示成功。
import type { Task } from "@personal-agent/protocol";
import { glabExec, type GlabExec } from "../branches.js";
import type { Ledger, MrWait } from "../ledger/ledger.js";

export interface MrRef {
  url: string;
  host: string;
  project: string;
  iid: number;
}

export function parseMrUrl(text: string): MrRef | null {
  const m =
    /^https:\/\/([A-Za-z0-9.-]+)\/([\w.-]+(?:\/[\w.-]+)+)\/-\/merge_requests\/(\d+)/.exec(
      text.trim(),
    );
  return m && { url: m[0], host: m[1], project: m[2], iid: Number(m[3]) };
}

type Deploy = MrWait["deploys"][number];
export const deployText = (d: Deploy) =>
  `${d.env}（${d.regions.map((r) => r.toUpperCase()).join(" + ")}）`;

const REGIONS = ["hk", "us", "sg", "jp"];
const kindOf = (env: string) => env.replace(/\d+$/, "");
const isProd = (env: string) => ["release", "saas", "tor"].includes(kindOf(env));

interface Job {
  name: string;
  stage: string;
  status: string;
  web_url: string;
}
interface Pipeline {
  id: number;
  ref: string;
  sha: string;
  status: string;
  web_url: string;
}

/** 这条流水线可能是发这个环境的：分支 / 标签以环境名开头；生产也有用版本号标签（web-v1.2.3）发的 */
export function refFits(ref: string, env: string): boolean {
  return (
    ref === env ||
    ref.startsWith(`${env}-`) ||
    (env === "release" && /^(?:[a-z]+-)?v\d+\.\d+/.test(ref))
  );
}

/** job 名按冒号分段认环境、应用、地区；没写地区的是香港 */
export function jobFits(
  name: string,
  env: string,
  app: string | null,
  region: string,
): boolean {
  const parts = name.split(":").slice(1);
  return (
    parts.includes(kindOf(env)) &&
    (app === null || parts.includes(app)) &&
    (parts.find((p) => REGIONS.includes(p)) ?? "hk") === region
  );
}

/** 任务这一轮在跑、排队或等你拍板：先不打扰，下一轮再看 */
const BUSY = new Set<Task["status"]>(["queued", "running", "waiting_decision"]);
/** 登记这么久还没走完：说一声，不再盯 */
const GIVE_UP_MS = 14 * 24 * 3600_000;
/** 刚合入时流水线可能还没建出来 */
const PIPELINE_GRACE_MS = 5 * 60_000;
/** 每页 100 条、按更新时间倒序；两分钟查一次，几页足够接上停机期间漏掉的 */
const MAX_PAGES = 3;

/** 一个 MR 这一轮查出来的新消息 */
interface News {
  wait: MrWait;
  mr: MrRef;
  deployed: Deploy[];
  problems: string[];
  /** 不部署的 MR 合入了 */
  merged: boolean;
  /** 走完了，不再盯 */
  over: boolean;
  /** 告诉它之后记下，不重复说 */
  marks: string[];
}

export interface MrFollowerDeps {
  ledger: Ledger;
  /** Meegle 上的生产发布节点名 */
  releaseNode: string;
  cwd: string;
  enqueue: (t: Task) => void;
  glab?: GlabExec;
  now?: () => number;
  log?: (msg: string) => void;
}

export class MrFollower {
  private busy = false;
  /** 「流水线提交包含某次合入」不会变，记下来少查 */
  private ancestry = new Map<string, boolean>();

  constructor(private deps: MrFollowerDeps) {}

  private api<T>(mr: MrRef, path: string): Promise<T> {
    // agentd 不在仓库目录里跑：不指明域名，glab 会去查 gitlab.com
    return (this.deps.glab ?? glabExec)(
      [
        "api",
        `projects/${encodeURIComponent(mr.project)}/${path}`,
        "--hostname",
        mr.host,
      ],
      this.deps.cwd,
    ).then((out) => JSON.parse(out) as T);
  }

  private async contains(mr: MrRef, head: string, sha: string): Promise<boolean> {
    if (head === sha) return true;
    const key = `${head}:${sha}`;
    const hit = this.ancestry.get(key);
    if (hit !== undefined) return hit;
    const r = await this.api<{ id: string }>(
      mr,
      `repository/merge_base?refs[]=${sha}&refs[]=${head}`,
    );
    this.ancestry.set(key, r.id === sha);
    return r.id === sha;
  }

  async tick(): Promise<number> {
    if (this.busy) return 0;
    this.busy = true;
    try {
      const byTask = new Map<string, MrWait[]>();
      for (const w of this.deps.ledger.listMrWaits())
        byTask.set(w.taskId, [...(byTask.get(w.taskId) ?? []), w]);
      let n = 0;
      for (const [taskId, waits] of byTask)
        if (await this.follow(taskId, waits)) n++;
      return n;
    } finally {
      this.busy = false;
    }
  }

  private async follow(taskId: string, waits: MrWait[]): Promise<boolean> {
    const { ledger } = this.deps;
    const task = ledger.getTask(taskId);
    if (task && BUSY.has(task.status)) return false;
    if (!task || task.status === "cancelled" || !task.sessionId) {
      ledger.clearMrWaits(taskId);
      return false;
    }
    const news: News[] = [];
    for (const w of waits) {
      try {
        const n = await this.check(w);
        if (n.deployed.length || n.problems.length || n.merged) news.push(n);
      } catch (e) {
        // 网络 / glab 失败：登记还在，下一轮再查
        this.deps.log?.(
          `[agentd] 盯 MR 失败（${w.url}）：${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
    if (!news.length) return false;
    // 查的这几秒里它可能又跑起来了：登记不动，下一轮再说
    const cur = ledger.getTask(taskId);
    if (!cur || BUSY.has(cur.status)) return false;
    for (const n of news) {
      if (n.over) ledger.clearMrWaits(taskId, n.wait.url);
      else
        ledger.setMrReported(taskId, n.wait.url, [
          ...n.wait.reported,
          ...n.marks,
        ]);
    }
    this.deps.enqueue(
      ledger.requeueWithPrompt(
        taskId,
        followPrompt(news, ledger.listMrWaits(), this.deps.releaseNode),
        news.some((n) => n.deployed.length)
          ? "MR 已部署，去 Meegle 推进状态、写评论"
          : news.some((n) => n.problems.length)
            ? "MR 出了问题，看看卡在哪"
            : "MR 已合入",
      ),
    );
    return true;
  }

  private async check(wait: MrWait): Promise<News> {
    const mr = parseMrUrl(wait.url)!;
    const news: News = {
      wait,
      mr,
      deployed: [],
      problems: [],
      merged: false,
      over: false,
      marks: [],
    };
    const problem = (mark: string, text: string) => {
      if (wait.reported.includes(mark) || news.marks.includes(mark)) return;
      news.marks.push(mark);
      news.problems.push(text);
    };
    const now = (this.deps.now ?? Date.now)();
    const info = await this.api<{
      state: string;
      target_branch: string;
      merged_at: string | null;
      merge_commit_sha: string | null;
      squash_commit_sha: string | null;
      sha: string;
      head_pipeline: Pipeline | null;
    }>(mr, `merge_requests/${mr.iid}`);

    if (info.state === "closed") {
      problem("closed", "没合入就被关闭了，已停止盯");
      news.over = true;
      return news;
    }
    if (info.state !== "merged") {
      const p = info.head_pipeline;
      if (p?.status === "failed")
        problem(p.web_url, `MR 流水线失败：${p.web_url}`);
    } else {
      const merged =
        info.merge_commit_sha ?? info.squash_commit_sha ?? info.sha;
      const after = (
        await this.api<Pipeline[]>(mr, `pipelines?sha=${merged}&per_page=20`)
      ).find((p) => p.ref === info.target_branch);
      if (after?.status === "failed")
        problem(
          after.web_url,
          `已合入，但 ${info.target_branch} 的流水线失败：${after.web_url}`,
        );
      if (!wait.deploys.length) {
        const settled = after
          ? ["success", "failed", "canceled", "skipped", "manual"].includes(
              after.status,
            )
          : now - Date.parse(info.merged_at ?? "") > PIPELINE_GRACE_MS;
        news.merged = news.over = settled;
        return news;
      }
      const left = wait.deploys.filter(
        (d) => !wait.reported.includes(`env:${d.env}`),
      );
      const pipelines = await this.pipelines(mr, info.merged_at);
      for (const d of left) {
        const failed = await this.deployState(mr, wait, d, merged, pipelines);
        if (failed === "done") {
          news.deployed.push(d);
          news.marks.push(`env:${d.env}`);
        } else
          for (const url of failed)
            problem(url, `已合入，但 ${d.env} 的构建或部署失败：${url}`);
      }
      news.over = news.deployed.length === left.length;
    }
    if (!news.over && now - Date.parse(wait.at) > GIVE_UP_MS) {
      problem(
        "stale",
        info.state === "merged"
          ? "合入了，但登记两周还没等到全部环境部署，已停止盯"
          : "登记两周还没合入，已停止盯",
      );
      news.over = true;
    }
    return news;
  }

  /** 合入之后动过的流水线，新的在前 */
  private async pipelines(
    mr: MrRef,
    since: string | null,
  ): Promise<Pipeline[]> {
    const out: Pipeline[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const got = await this.api<Pipeline[]>(
        mr,
        `pipelines?order_by=updated_at&sort=desc&per_page=100&page=${page}${since ? `&updated_after=${encodeURIComponent(since)}` : ""}`,
      );
      out.push(...got);
      if (got.length < 100) break;
    }
    return out.sort((a, b) => b.id - a.id);
  }

  /** 这个环境要的应用 × 地区全部署了返回 done；否则返回失败 job 的链接（每个目标只看最近一次） */
  private async deployState(
    mr: MrRef,
    wait: MrWait,
    d: Deploy,
    merged: string,
    pipelines: Pipeline[],
  ): Promise<"done" | string[]> {
    const targets = (wait.apps.length ? wait.apps : [null]).flatMap((app) =>
      d.regions.map((region) => ({ app, region, ok: false, failed: null as string[] | null })),
    );
    for (const p of pipelines) {
      if (targets.every((t) => t.ok)) break;
      if (!refFits(p.ref, d.env) || !(await this.contains(mr, p.sha, merged)))
        continue;
      const jobs = await this.api<Job[]>(
        mr,
        `pipelines/${p.id}/jobs?per_page=100`,
      );
      for (const t of targets) {
        const mine = jobs.filter(
          (j) =>
            /build|deploy/.test(j.stage) && jobFits(j.name, d.env, t.app, t.region),
        );
        if (!mine.length) continue;
        t.ok ||= mine.some(
          (j) => j.stage.includes("deploy") && j.status === "success",
        );
        t.failed ??= mine
          .filter((j) => j.status === "failed")
          .map((j) => j.web_url);
      }
    }
    return targets.every((t) => t.ok)
      ? "done"
      : targets.flatMap((t) => (t.ok ? [] : (t.failed ?? [])));
  }
}

/** pending：告诉它之后还在盯的全部 MR，用来判断同一个需求的生产是不是都发完了 */
export function followPrompt(
  news: Pick<News, "wait" | "mr" | "deployed" | "problems" | "merged">[],
  pending: MrWait[],
  releaseNode: string,
): string {
  const lines = ["你提的 MR 有新进展（agentd 查的 GitLab）："];
  for (const n of news) {
    const items = n.wait.itemIds.length
      ? `，工作项 ${n.wait.itemIds.join("、")}`
      : "";
    lines.push(`- !${n.mr.iid}${items}：${n.wait.url}`);
    if (n.deployed.length)
      lines.push(
        `  · 已合入，已部署到 ${n.deployed.map(deployText).join("、")}${n.wait.apps.length ? `，应用 ${n.wait.apps.join("、")}` : ""}`,
      );
    for (const p of n.problems) lines.push(`  · ${p}`);
    if (n.merged) lines.push("  · 已合入；登记时说它不触发部署，到此为止");
  }

  const live = news.filter((n) => n.deployed.length);
  if (live.length) {
    const envs = live.flatMap((n) => n.deployed.map((d) => d.env));
    const ids = new Set(live.flatMap((n) => n.wait.itemIds));
    const more = pending.filter(
      (w) =>
        w.itemIds.some((id) => ids.has(id)) &&
        w.deploys.some(
          (d) => isProd(d.env) && !w.reported.includes(`env:${d.env}`),
        ),
    );
    lines.push(
      "",
      "部署成功的去 Meegle 收尾，我已经授权，不用再问我：",
      "1. 推进状态。先读工作项当前的节点 / 状态和必填项，推完读回确认：",
    );
    if (envs.some(isProd))
      lines.push(
        more.length
          ? `   - 需求：同一个需求还有生产环境没部署完（${more.map((w) => w.url).join(" ")}），「${releaseNode}」节点先不推，这次只写评论。`
          : `   - 需求：「${releaseNode}」节点在进行中就 confirm，已完成就跳过。`,
      );
    if (envs.some((e) => !isProd(e)))
      lines.push(
        "   - 需求发到测试环境：流程里有和这个环境对应的节点才推；没有就只写评论。开发节点的完成是提测，走提测流程，不在这里推。",
      );
    lines.push(
      "   - 缺陷：还没到测试中的，按 bo-meegle-bug-fix 的规则推到测试中；已经在测试中或更后面的不动，不要替测试关闭。",
      "   - 没轮到、没权限、缺必填项就不推，写清卡在哪；不替别人推节点，不编必填内容。",
      "2. 写评论：先看评论区有没有同一个 MR、同一个环境的发布评论，没有才发。写「<环境> 已发布（<地区>）」加 MR 链接，换行隔开；生产写「生产环境」，saas、sit、canary 写环境名。状态没推成也要写。",
      "3. 你之前留给我的待办里，因此做完的用 complete_todo 勾掉，没做完的只留剩下的。",
      "没有工作项号的，从 MR 标题或分支里认；认不出就不写 Meegle，在回复里说明。",
    );
  }
  if (news.some((n) => n.problems.length))
    lines.push(
      "",
      "出问题的：用 glab 读失败 job 的日志尾部找原因。MR 还没合入、而且是这次改动引起的，就在原分支修好再推；其余情况（合入后变红、部署失败、环境问题、被关闭）用大白话告诉我卡在哪、要谁做什么。不要自己重跑部署、打标签、重新提 MR；没成功的环境不要推状态、不要写已发布。没停止盯的 MR 之后有进展会再叫你。",
    );
  if (!live.length && !news.some((n) => n.problems.length))
    lines.push("", "没有部署，不用推 Meegle 状态、不用写发布评论；一句话告诉我合入了，相关待办做完的勾掉。");
  return lines.join("\n");
}
