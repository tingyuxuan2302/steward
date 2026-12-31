import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@personal-agent/protocol";
import { beforeEach, expect, test } from "vitest";
import { watchMr, type AgentToolContext } from "../src/agent/tools.js";
import { Ledger } from "../src/ledger/ledger.js";
import { MrFollower, jobFits, parseMrUrl, refFits } from "../src/mr/follow.js";
import { ensureDataDir, resolvePaths } from "../src/paths.js";

const MR = (iid: number, project = "acme/shop") =>
  `https://gitlab.example.com/${project}/-/merge_requests/${iid}`;
type P = { id: number; ref: string; sha: string; status?: string; jobs?: [name: string, status: string][] };

let ledger: Ledger;
let task: Task;
let clock: number;
let offline: boolean;
/** 可变的 GitLab：测试里改它模拟合入、部署推进 */
let mrs: Record<number, { state: string; target: string; head?: string }>;
let pipelines: P[];
let follower: MrFollower;

beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), "pa-mr-")));
  await ensureDataDir(p);
  ledger = Ledger.open(p);
  const t = ledger.createTask({ source: "adhoc", prompt: "提 mr", cwd: "/", objectKey: "meegle:1234567" });
  task = ledger.updateTask(t.id, { status: "running", sessionId: "s1" });
  clock = Date.now();
  offline = false;
  mrs = { 1: { state: "opened", target: "main" } };
  pipelines = [];
  const raw = (x: P) => ({ id: x.id, ref: x.ref, sha: x.sha, status: x.status ?? "success", web_url: `https://p/${x.id}` });
  follower = new MrFollower({
    ledger,
    releaseNode: "FE Release",
    cwd: "/",
    enqueue: () => {},
    now: () => clock,
    glab: async ([, path, flag, host]) => {
      if (offline) throw new Error("offline");
      expect([flag, host]).toEqual(["--hostname", "gitlab.example.com"]);
      let m = /merge_requests\/(\d+)$/.exec(path);
      if (m) {
        const r = mrs[+m[1]];
        return JSON.stringify({
          state: r.state,
          target_branch: r.target,
          merged_at: new Date(clock - 3600_000).toISOString(),
          merge_commit_sha: `m${m[1]}`,
          squash_commit_sha: null,
          sha: "head",
          head_pipeline: r.head ? { status: r.head, web_url: "https://p/head" } : null,
        });
      }
      // 提交 has-m1 包含 m1，别的都不包含
      m = /merge_base\?refs\[\]=(\w+)&refs\[\]=([\w-]+)/.exec(path);
      if (m) return JSON.stringify({ id: m[2] === `has-${m[1]}` ? m[1] : "other" });
      m = /pipelines\/(\d+)\/jobs/.exec(path);
      if (m)
        return JSON.stringify(
          (pipelines.find((x) => x.id === +m![1])!.jobs ?? []).map(([name, status], i) => ({
            name,
            status,
            stage: name.startsWith("web-publish") ? "web-deploy" : name.split(":")[0],
            web_url: `https://job/${m![1]}/${i}`,
          })),
        );
      m = /pipelines\?sha=(\w+)/.exec(path);
      if (m) return JSON.stringify(pipelines.filter((x) => x.sha === m![1]).map(raw));
      if (path.includes("pipelines?order_by")) return JSON.stringify(pipelines.map(raw));
      throw new Error(`unexpected ${path}`);
    },
  });
});

const watch = (o: Partial<Parameters<typeof watchMr>[1]> = {}) =>
  watchMr({ task, ledger } as unknown as AgentToolContext, {
    url: MR(1),
    deploys: [{ env: "release", regions: ["us"] }],
    apps: ["shop"],
    ...o,
  });
const idle = () => ledger.updateTask(task.id, { status: "waiting_you" });
const prompt = () => ledger.getTask(task.id)!.resumePrompt!;
const step = async () => {
  idle();
  return follower.tick();
};

test("matches env refs and colon-separated deploy jobs of every repo style", () => {
  expect(refFits("release-shop-20260101", "release")).toBe(true);
  expect(refFits("web-v1.2.3", "release")).toBe(true);
  expect(refFits("canary2-x-shop-next", "canary")).toBe(false);
  expect(refFits("canary", "canary")).toBe(true);
  expect(jobFits("deploy:us:shop:release", "release", "shop", "us")).toBe(true);
  expect(jobFits("deploy:shop:release", "release", "shop", "us")).toBe(false);
  expect(jobFits("deploy:shop:release", "release", "shop", "hk")).toBe(true);
  expect(jobFits("deploy:shop-next:release", "release", "shop", "hk")).toBe(false);
  expect(jobFits("deploy:admin:hk:canary", "canary3", "admin", "hk")).toBe(true);
  expect(jobFits("web-publish:canary:jp", "canary", null, "jp")).toBe(true);
  expect(parseMrUrl(`${MR(5, "a/b/c")}/diffs`)).toMatchObject({ project: "a/b/c", iid: 5, url: MR(5, "a/b/c") });
  expect(parseMrUrl("https://github.com/a/b/pull/1")).toBeNull();
});

test("merged is not deployed: waits for the right region's deploy job, then resumes once", async () => {
  await watch();
  expect(await step()).toBe(0);
  mrs[1].state = "merged";
  pipelines = [
    { id: 1, ref: "release-shop-20260101", sha: "has-m1", jobs: [["build:us:shop:release", "success"], ["deploy:shop:release", "success"], ["deploy:us:shop:release", "manual"]] },
    { id: 2, ref: "release-shop-20260102", sha: "without", jobs: [["deploy:us:shop:release", "success"]] },
  ];
  expect(await step()).toBe(0);
  pipelines[0].jobs![2][1] = "success";
  expect(await step()).toBe(1);
  expect(ledger.getTask(task.id)).toMatchObject({ status: "queued", sessionId: "s1" });
  for (const s of ["1234567", "release（US）", "「FE Release」节点在进行中就 confirm", MR(1)]) expect(prompt()).toContain(s);
  expect(await step()).toBe(0);
  expect(ledger.listMrWaits()).toEqual([]);
});

test("main branch MR: each environment is announced as it lands; sit never pushes the release node", async () => {
  await watch({ deploys: [{ env: "sit", regions: ["hk"] }, { env: "release", regions: ["hk"] }], apps: ["admin"] });
  mrs[1].state = "merged";
  pipelines = [{ id: 1, ref: "sit-admin-hk", sha: "has-m1", jobs: [["deploy:admin:hk:sit", "success"]] }];
  expect(await step()).toBe(1);
  expect(prompt()).toContain("sit（HK）");
  expect(prompt()).not.toContain("FE Release");
  expect(await step()).toBe(0);
  pipelines.push({ id: 2, ref: "release-admin-hk-20260101", sha: "has-m1", jobs: [["deploy:admin:hk:release", "success"]] });
  expect(await step()).toBe(1);
  expect(prompt()).toContain("FE Release");
  expect(prompt()).not.toContain("sit（HK）");
  expect(ledger.listMrWaits()).toEqual([]);
});

test("release node waits until the story's other production MR is deployed too", async () => {
  mrs = { 1: { state: "merged", target: "release" }, 2: { state: "opened", target: "saas" } };
  await watch();
  await watch({ url: MR(2), deploys: [{ env: "saas", regions: ["hk"] }] });
  pipelines = [{ id: 1, ref: "release-shop-1", sha: "has-m1", jobs: [["deploy:us:shop:release", "success"]] }];
  expect(await step()).toBe(1);
  expect(prompt()).toContain("节点先不推");
  mrs[2].state = "merged";
  pipelines.push({ id: 2, ref: "saas-shop-1", sha: "has-m2", jobs: [["deploy:shop:saas", "success"]] });
  expect(await step()).toBe(1);
  expect(prompt()).toContain("「FE Release」节点在进行中就 confirm");
});

test("all apps must deploy; failures are reported once and a later success still lands", async () => {
  await watch({ deploys: [{ env: "sit", regions: ["hk"] }], apps: ["admin", "shop"] });
  mrs[1].state = "merged";
  pipelines = [
    { id: 1, ref: "sit-admin-hk", sha: "has-m1", jobs: [["deploy:admin:hk:sit", "success"]] },
    { id: 2, ref: "sit-shop-hk", sha: "has-m1", status: "failed", jobs: [["build:shop:hk:sit", "failed"], ["deploy:shop:hk:sit", "skipped"]] },
  ];
  expect(await step()).toBe(1);
  expect(prompt()).toContain("https://job/2/0");
  expect(prompt()).not.toContain("我已经授权");
  expect(await step()).toBe(0);
  pipelines.push({ id: 3, ref: "sit-shop-hk", sha: "has-m1", jobs: [["deploy:shop:hk:sit", "success"]] });
  expect(await step()).toBe(1);
  expect(prompt()).toContain("已部署到 sit（HK）");
});

test("failed MR pipeline, red target branch and closed MR are reported without claiming a deployment", async () => {
  await watch();
  mrs[1].head = "failed";
  expect(await step()).toBe(1);
  expect(prompt()).toContain("MR 流水线失败");
  expect(await step()).toBe(0);
  mrs[1].state = "merged";
  pipelines = [{ id: 9, ref: "main", sha: "m1", status: "failed" }];
  expect(await step()).toBe(1);
  expect(prompt()).toContain("main 的流水线失败：https://p/9");
  mrs[1].state = "closed";
  expect(await step()).toBe(1);
  expect(prompt()).toContain("被关闭");
  expect(prompt()).not.toContain("我已经授权");
  expect(ledger.listMrWaits()).toEqual([]);
});

test("an MR with nothing to deploy ends at merge, after the target pipeline settles", async () => {
  await watch({ deploys: [], apps: [] });
  mrs[1].state = "merged";
  pipelines = [{ id: 1, ref: "main", sha: "m1", status: "running" }];
  expect(await step()).toBe(0);
  pipelines[0].status = "success";
  expect(await step()).toBe(1);
  expect(prompt()).toContain("不用推 Meegle 状态");
  expect(ledger.listMrWaits()).toEqual([]);
});

test("busy sessions and network errors keep the watch; two silent weeks end it; bad links are refused", async () => {
  await watch();
  mrs[1].state = "closed";
  expect(await follower.tick()).toBe(0);
  offline = true;
  expect(await step()).toBe(0);
  expect(ledger.listMrWaits()).toHaveLength(1);
  offline = false;
  mrs[1].state = "opened";
  clock += 15 * 24 * 3600_000;
  expect(await step()).toBe(1);
  expect(prompt()).toContain("两周还没合入");
  expect(ledger.listMrWaits()).toEqual([]);
  await expect(watch({ url: "https://github.com/a/b/pull/1" })).rejects.toThrow("MR 链接");
});
