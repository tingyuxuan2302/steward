import type { ReleaseWatch, Todo } from "@personal-agent/protocol";
import { expect, test } from "vitest";
import type { ReleaseConfig } from "../src/config.js";
import { ReleaseWatcher, appDirsOf, mrIidsOf, needsUs } from "../src/release/watcher.js";

const CONFIG: ReleaseConfig = {
  gitlabHost: "gitlab.example.com",
  project: "acme/shop-admin",
  assets: { hk: "https://assets.example.com/{app}/index.html", us: "https://assets-us.example.com/{app}/index.html" },
  usPattern: "(?<![A-Za-z])(?:XY)?US(?![A-Za-z])|美国",
};
const MR = (iid: number) =>
  `https://gitlab.example.com/acme/shop-admin/-/merge_requests/${iid}`;

const todo = (o: Partial<Todo> = {}): Todo => ({
  id: "t1",
  taskId: null,
  source: null,
  from: null,
  title: "检查并提交发布日志",
  detail: null,
  link: null,
  due: null,
  replyTarget: null,
  work: {
    taskId: "w1",
    status: "done",
    summary: null,
    result: `release MR：${MR(101)}\nsaas MR：${MR(102)}`,
    error: null,
    finishedAt: null,
  },
  status: "open",
  createdAt: "2026-12-14T00:00:00Z",
  doneAt: null,
  ...o,
});

/** 假 GitLab：mrs 里写每个 MR 的状态，ancestors 写「head 包含哪些提交」 */
const fakeGitlab = (s: {
  mrs: Record<
    number,
    { state: string; target: string; merge?: string; paths?: string[] }
  >;
  ancestors: Record<string, string[]>;
}) => {
  const calls: string[] = [];
  const glab = async (args: string[]) => {
    const path = args[1];
    expect(args.slice(2)).toEqual(["--hostname", "gitlab.example.com"]);
    calls.push(path);
    let m = /merge_requests\/(\d+)\/changes$/.exec(path);
    if (m)
      return JSON.stringify({
        changes: (s.mrs[+m[1]].paths ?? []).map((p) => ({
          new_path: p,
          old_path: p,
        })),
      });
    m = /merge_requests\/(\d+)$/.exec(path);
    if (m) {
      const r = s.mrs[+m[1]];
      return JSON.stringify({
        state: r.state,
        target_branch: r.target,
        web_url: MR(+m[1]),
        merge_commit_sha: r.merge ?? null,
        squash_commit_sha: null,
        sha: "head",
      });
    }
    m = /merge_base\?refs\[\]=(\w+)&refs\[\]=(\w+)/.exec(path);
    if (m)
      return JSON.stringify({
        id: s.ancestors[m[2]]?.includes(m[1]) ? m[1] : "other",
      });
    throw new Error(`unexpected ${path}`);
  };
  return { glab, calls };
};

const harness = (
  t: Todo,
  gl: ReturnType<typeof fakeGitlab>,
  assets: Record<string, string | null>,
) => {
  let cur = t;
  const completed: string[] = [];
  const w = new ReleaseWatcher({
    config: CONFIG,
    listOpenTodos: () => (cur.status === "open" ? [cur] : []),
    setRelease: (_id, watch) => (cur = { ...cur, release: watch }),
    complete: (id) => {
      completed.push(id);
      cur = { ...cur, status: "done" };
    },
    glab: gl.glab,
    deployedSha: async (app, region) =>
      assets[region === "us" ? `us:${app}` : app] ?? null,
    cwd: "/",
    now: () => new Date("2026-12-14T08:00:00Z"),
  });
  return {
    w,
    completed,
    get: () => cur.release as ReleaseWatch | null | undefined,
  };
};

test("picks MR ids from detail and result, and app dirs from changed paths", () => {
  expect(mrIidsOf(todo({ detail: `MR：${MR(101)}` }), CONFIG)).toEqual([
    101, 102,
  ]);
  expect(
    appDirsOf([
      "packages/crm/src/a.ts",
      "packages/share/x.ts",
      "apps/admin-next/b.ts",
      "README.md",
    ]),
  ).toEqual(["crm", "share", "admin-next"]);
});

test("waits for merge, then for prod assets, then completes the todo", async () => {
  const s = {
    mrs: {
      101: {
        state: "opened",
        target: "release",
        paths: ["packages/crm/a.ts", "packages/share/b.ts"],
      },
      102: { state: "opened", target: "saas" },
    },
    ancestors: {} as Record<string, string[]>,
  };
  const gl = fakeGitlab(s);
  const h = harness(todo(), gl, { crm: "prod1", share: null });

  await h.w.tick();
  // 向 saas 合的不算 release，只盯 101
  expect(h.get()).toMatchObject({
    state: "waiting_merge",
    mrs: [{ iid: 101, state: "waiting_merge" }],
  });

  s.mrs[101] = { ...s.mrs[101], state: "merged", merge: "m1" };
  await h.w.tick();
  // share 没有产物，不算进去
  expect(h.get()).toMatchObject({
    state: "waiting_deploy",
    mrs: [{ apps: [{ app: "crm", deployed: false }] }],
  });
  expect(h.completed).toEqual([]);

  s.ancestors.prod1 = ["m1"];
  await h.w.tick();
  expect(h.get()).toMatchObject({
    state: "deployed",
    mrs: [{ apps: [{ app: "crm", deployed: true }] }],
  });
  expect(h.completed).toEqual(["t1"]);
  // saas MR 只查过一次
  expect(gl.calls.filter((c) => c.endsWith("/102")).length).toBe(1);
});

test("only shared-package changes stay unknown; closed MR is reported, never completes", async () => {
  const gl = fakeGitlab({
    mrs: {
      101: {
        state: "merged",
        target: "release",
        merge: "m1",
        paths: ["packages/share/b.ts"],
      },
      102: { state: "closed", target: "saas" },
    },
    ancestors: {},
  });
  const h = harness(todo(), gl, {});
  await h.w.tick();
  expect(h.get()?.state).toBe("unknown");

  const gl2 = fakeGitlab({
    mrs: {
      101: { state: "closed", target: "release" },
      102: { state: "opened", target: "saas" },
    },
    ancestors: {},
  });
  const h2 = harness(todo(), gl2, {});
  await h2.w.tick();
  expect(h2.get()?.state).toBe("closed");
  expect(h2.completed).toEqual([]);
});

test("does not complete while its work is still running, and keeps the last result on errors", async () => {
  const gl = fakeGitlab({
    mrs: {
      101: {
        state: "merged",
        target: "release",
        merge: "m1",
        paths: ["packages/crm/a.ts"],
      },
      102: { state: "opened", target: "saas" },
    },
    ancestors: { prod1: ["m1"] },
  });
  const running = todo({ work: { ...todo().work!, status: "running" } });
  const h = harness(running, gl, { crm: "prod1" });
  await h.w.tick();
  expect(h.get()?.state).toBe("deployed");
  expect(h.completed).toEqual([]);

  const failing = harness(
    todo({ release: { state: "waiting_merge", mrs: [], checkedAt: "x" } }),
    {
      glab: async () => {
        throw new Error("offline");
      },
      calls: [],
    },
    {},
  );
  await failing.w.tick();
  expect(failing.get()).toEqual({
    state: "waiting_merge",
    mrs: [],
    checkedAt: "x",
  });
});

test("US is shown always, but required only when the todo mentions US / XYUS / 美国", async () => {
  expect(needsUs(todo({ detail: "XYUS 租户要一起上" }), CONFIG)).toBe(true);
  expect(needsUs(todo({ detail: "美国也发" }), CONFIG)).toBe(true);
  expect(needsUs(todo({ detail: "金额 USD，发布 HK" }), CONFIG)).toBe(false);
  expect(needsUs(todo(), CONFIG)).toBe(false);

  const mrs = {
    101: { state: "merged", target: "release", merge: "m1", paths: ["packages/crm/a.ts"] },
    102: { state: "opened", target: "saas" },
  };
  const gl = () => fakeGitlab({ mrs, ancestors: { hk1: ["m1"] } });

  // 没提美国：香港上了就勾，美国进度照样记下来
  const hk = harness(todo(), gl(), { crm: "hk1", "us:crm": "us0" });
  await hk.w.tick();
  expect(hk.get()).toMatchObject({ state: "deployed", needUs: false, mrs: [{ apps: [{ app: "crm", deployed: true, us: false }] }] });
  expect(hk.completed).toEqual(["t1"]);

  // 提了 XYUS：美国没上就继续等，上了才勾
  const s = { mrs, ancestors: { hk1: ["m1"] } as Record<string, string[]> };
  const us = harness(todo({ detail: "发布环境 HK + US（XYUS）" }), fakeGitlab(s), { crm: "hk1", "us:crm": "us1" });
  await us.w.tick();
  expect(us.get()).toMatchObject({ state: "waiting_deploy", needUs: true });
  expect(us.completed).toEqual([]);
  s.ancestors.us1 = ["m1"];
  await us.w.tick();
  expect(us.get()?.state).toBe("deployed");
  expect(us.completed).toEqual(["t1"]);
});
