import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, expect, test } from "vitest";
import type { Task } from "@personal-agent/protocol";
import {
  listWorktreesTool,
  proposeDev,
  ReplyLimiter,
  useWorktree,
  type AgentToolContext,
} from "../src/agent/tools.js";
import { answerDecision, resolveByOwnReplies } from "../src/decisions.js";
import { Ledger } from "../src/ledger/ledger.js";
import { ensureDataDir, resolvePaths } from "../src/paths.js";
import {
  createWorktree,
  filterWorktrees,
  isScratch,
  listWorktrees,
  meegleIdOf,
  meegleIdsInSubjects,
  newWorktreePath,
  parseWorktreeList,
  removeWorktree,
  resolveWorkspace,
} from "../src/worktrees.js";

let ledger: Ledger;
let root: string;
let repo: string;
let wt: string;

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, stdio: "pipe" }).toString();

beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), "pa-wt-")));
  const p = resolvePaths(join(root, "data"));
  await ensureDataDir(p);
  ledger = Ledger.open(p);
  repo = join(root, "fe-app");
  execFileSync("git", ["init", "-q", "-b", "master", repo]);
  git(
    repo,
    "-c",
    "user.email=a@b",
    "-c",
    "user.name=a",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "init",
  );
  wt = join(root, "fe-app-wt", "m-24100015-shop-onboarding");
  git(repo, "worktree", "add", "-q", "-b", "feat/m-24100015-shop-onboarding", wt);
  git(
    repo,
    "worktree",
    "add",
    "-q",
    "-b",
    "worktree-agent-x",
    join(repo, ".claude", "worktrees", "agent-x"),
  );
  await writeFile(join(wt, "draft.ts"), "x");
});

/** 给主仓配一个 origin（本地裸仓），agentd 新开 worktree 要先 fetch 再基于 origin 默认分支建 */
function addOrigin(): string {
  const bare = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "master", bare]);
  git(repo, "remote", "add", "origin", bare);
  git(repo, "push", "-q", "origin", "master");
  git(repo, "remote", "set-head", "origin", "master");
  return bare;
}

function slackTask(): Task {
  return ledger.createTask({
    source: "slack",
    prompt: "p",
    cwd: "/",
    objectKey: "slack:D1",
    trigger: {
      kind: "slack",
      channel: "D1",
      channelName: "qa",
      isDm: true,
      ts: "10.1",
      replyThreadTs: null,
      permalink: "https://x/p1",
      userId: "U2",
      userName: "qa",
      playbookId: "qa",
      model: "sonnet",
    },
  });
}
const ctx = (
  task: Task,
  posted: { channel: string; text: string }[] = [],
): AgentToolContext => ({
  task,
  ledger,
  limiter: new ReplyLimiter(20),
  me: "U1",
  repos: [repo],
  slack: {
    postMessage: async (m) => (
      posted.push(m),
      { channel: m.channel, ts: "9.9" }
    ),
    permalink: async () => null,
  },
});

test("parses porcelain output and pulls the Meegle id out of branch names", () => {
  expect(
    parseWorktreeList(
      "worktree /a\nHEAD 1\nbranch refs/heads/master\n\nworktree /b\nHEAD 2\ndetached\n\nworktree /c\nbare\n",
    ),
  ).toEqual([
    { path: "/a", branch: "master" },
    { path: "/b", branch: null },
  ]);
  expect(meegleIdOf("feat/m-24100015-shop-onboarding")).toBe("24100015");
  expect(meegleIdOf("feat/mig-ticket")).toBeNull();
});

test("需求做在别的分支上：从分支自己的提交说明里认出其他需求号，主分支上的提交不算", async () => {
  const commit = (cwd: string, msg: string) =>
    git(
      cwd,
      "-c",
      "user.email=a@b",
      "-c",
      "user.name=a",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      msg,
    );
  commit(repo, "fix: m-11111111 主分支上的旧提交");
  addOrigin();
  git(wt, "rebase", "-q", "master");
  commit(wt, "feat: m-24100015 本需求");
  commit(wt, "fix: m-24100016 别的需求的修复");
  commit(wt, "fix: m-24100016 又一条");
  commit(wt, "fix: m-24100017 一条");
  const list = await listWorktrees([repo]);
  expect(list[0].relatedMeegleIds).toEqual([]);
  expect(list[1].relatedMeegleIds).toEqual(["24100016", "24100017"]);
  expect(
    meegleIdsInSubjects("chore: xm-12345678 不算\nfix: m-12345678 算", null),
  ).toEqual(["12345678"]);
});

test("lists worktrees of configured repos, skipping Claude scratch worktrees", async () => {
  const list = await listWorktrees([repo]);
  expect(list.map((w) => [w.path, w.branch, w.main, w.meegleId])).toEqual([
    [repo, "master", true, null],
    [wt, "feat/m-24100015-shop-onboarding", false, "24100015"],
  ]);
  expect(list[1].dirty).toBe(1);
  expect(filterWorktrees(list, "24100015").map((w) => w.path)).toEqual([wt]);
  expect(await listWorktrees([join(root, "nope")])).toEqual([]);
  // 仓库不在临时目录时，别的会话开在临时目录里的 worktree 不列；Claude 的临时 worktree 一律不列
  expect(
    isScratch(
      "/private/tmp/claude-501/x/scratchpad/canary1",
      "/Users/u/code/app",
    ),
  ).toBe(true);
  expect(
    isScratch(
      "/Users/u/code/app/.claude/worktrees/agent-1",
      "/Users/u/code/app",
    ),
  ).toBe(true);
  expect(isScratch("/Users/u/code/app-wt/feat-a", "/Users/u/code/app")).toBe(
    false,
  );
  expect(
    isScratch("/private/var/folders/x/app-wt/a", "/private/var/folders/x/app"),
  ).toBe(false);
});

test("use_worktree binds the conversation, and list_worktrees marks it next time", async () => {
  const t = slackTask();
  await expect(
    useWorktree(ctx(t), { path: join(root, "random") }),
  ).rejects.toThrow("不是已知仓库的 worktree");
  await useWorktree(ctx(t), { path: wt });
  expect(ledger.boundWorktree("slack:D1")).toBe(wt);
  const out = await listWorktreesTool(ctx(slackTask()), {
    query: "shop-onboarding",
  });
  expect(out).toContain(`★ 本会话之前用的 ${wt}`);
  expect(out).toContain("Meegle 需求 24100015");
});

test("propose_dev validates the target and creates a pending dev decision", async () => {
  const t = slackTask();
  const plan = {
    question: "在 shop-onboarding 里修？",
    context: "QA 报字段英文",
    plan: "改 locale",
  };
  await expect(proposeDev(ctx(t), { ...plan, worktree: repo })).rejects.toThrow(
    "主仓工作区",
  );
  await expect(proposeDev(ctx(t), { ...plan })).rejects.toThrow("二选一");
  await expect(
    proposeDev(ctx(t), {
      ...plan,
      newWorktree: { repo: "fe-app", branch: "feat/m-24100015-shop-onboarding" },
    }),
  ).rejects.toThrow("已经有 worktree");
  await expect(
    proposeDev(ctx(t), {
      ...plan,
      newWorktree: { repo: "fe-app", branch: "../x" },
    }),
  ).rejects.toThrow("分支名不合法");
  await expect(
    proposeDev(ctx(t), {
      ...plan,
      newWorktree: { repo: "other", branch: "x" },
    }),
  ).rejects.toThrow("不在 config.yaml");
  const posted: { channel: string; text: string }[] = [];
  await proposeDev(ctx(t, posted), { ...plan, worktree: wt });
  const [d] = ledger.listDecisions({ status: "pending" });
  expect(d.workspace).toMatchObject({
    path: wt,
    repo: "fe-app",
    branch: "feat/m-24100015-shop-onboarding",
    exists: true,
  });
  expect(d.suggestion).toBe("改 locale");
  expect(posted[0]).toMatchObject({ channel: "U1" });
});

test("develop starts a task in the worktree, settles the original even when another task runs there", async () => {
  const t = slackTask();
  ledger.updateTask(t.id, { status: "waiting_decision" });
  await proposeDev(ctx(t), {
    worktree: wt,
    question: "q",
    context: "c",
    plan: "p",
    notify: false,
  });
  const [d] = ledger.listDecisions({ status: "pending" });
  // 我在 Slack 回了一句，不算定了在哪开发
  expect(
    resolveByOwnReplies(ledger, [
      { channel: "D1", ts: "11.0", threadTs: null, text: "我看下" },
    ]),
  ).toEqual([]);

  // 同一个 worktree 里别的任务在跑，不挡开发
  ledger.createTask({ source: "adhoc", prompt: "other", cwd: wt });
  const enqueued: Task[] = [];
  const deps = {
    ledger,
    queue: { enqueue: (x: Task) => enqueued.push(x) },
    slack: null,
  };

  const answered = await answerDecision(
    d.id,
    { action: "develop", text: "只改 zh-CN" },
    deps,
  );
  expect(answered.answer).toEqual({
    action: "develop",
    text: "只改 zh-CN",
    devTaskId: enqueued[0].id,
  });
  expect(enqueued).toHaveLength(1);
  // 来源会话跟着带过去：你让它回复时 reply_slack 回到原消息；trigger 也带上，待办里显示是谁找的你
  expect(enqueued[0].trigger).toMatchObject({ channel: "D1" });
  // 剧本给分诊指定的模型不带进开发任务：开发用 config.model
  expect(enqueued[0].trigger!.model).toBeNull();
  expect(enqueued[0]).toMatchObject({
    source: "adhoc",
    cwd: wt,
    replyTarget: { channel: "D1", threadTs: null, permalink: "https://x/p1" },
  });
  expect(enqueued[0].prompt).toContain("用 reply_slack 回到来源消息");
  expect(enqueued[0].prompt).toContain("只改 zh-CN");
  expect(enqueued[0].prompt).toContain("不要 commit、不要 push");
  expect(ledger.getTask(t.id)!.status).toBe("done");
});

test("instruct on a dev card starts no dev task and tells the agent so, instead of letting it claim one started", async () => {
  const t = slackTask();
  ledger.updateTask(t.id, { status: "waiting_decision" });
  await proposeDev(ctx(t), {
    worktree: wt,
    question: "q",
    context: "c",
    plan: "p",
    notify: false,
  });
  const [d] = ledger.listDecisions({ status: "pending" });
  const enqueued: Task[] = [];
  const deps = {
    ledger,
    queue: { enqueue: (x: Task) => enqueued.push(x) },
    slack: null,
  };
  await answerDecision(
    d.id,
    { action: "instruct", text: "用常量开关，改完发 canary1" },
    deps,
  );
  // 只是原任务续跑，没有新开工
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0].id).toBe(t.id);
  expect(enqueued[0].resumePrompt).toContain(
    "用户对「q」的决定：用常量开关，改完发 canary1",
  );
  expect(enqueued[0].resumePrompt).toContain("没有开发任务被创建");
  expect(enqueued[0].resumePrompt).toContain("重新调用 propose_dev");
});

test("open questions must all be answered before develop, and the answers reach the dev task", async () => {
  const t = slackTask();
  ledger.updateTask(t.id, { status: "waiting_decision" });
  const posted: { channel: string; text: string }[] = [];
  await proposeDev(ctx(t, posted), {
    worktree: wt,
    question: "q",
    context: "c",
    plan: "改关闭原因页；跟进表单要不要一起改等你决定",
    openQuestions: [
      {
        question: "跟进表单的拖拽排序要不要一起改？",
        options: ["一起改（推荐）", " ", "只改关闭原因页"],
      },
      "  ",
    ],
  });
  const [d] = ledger.listDecisions({ status: "pending" });
  // 空白的问题丢掉
  expect(d.openQuestions).toEqual([
    {
      question: "跟进表单的拖拽排序要不要一起改？",
      options: ["一起改（推荐）", "只改关闭原因页"],
    },
  ]);
  expect(posted[0].text).toContain(
    "还要你定：跟进表单的拖拽排序要不要一起改？（一起改（推荐） / 只改关闭原因页）",
  );

  const enqueued: Task[] = [];
  const deps = {
    ledger,
    queue: { enqueue: (x: Task) => enqueued.push(x) },
    slack: null,
  };
  await expect(
    answerDecision(d.id, { action: "develop", text: "p" }, deps),
  ).rejects.toThrow("还有 1 个问题没回答");
  await expect(
    answerDecision(
      d.id,
      { action: "develop", text: "p", openAnswers: [" "] },
      deps,
    ),
  ).rejects.toThrow("还有 1 个问题没回答");
  // 没答完：不开工，原任务也不收尾
  expect(enqueued).toHaveLength(0);
  expect(ledger.getTask(t.id)!.status).toBe("waiting_decision");
  expect(ledger.getDecision(d.id)!.status).toBe("pending");

  const answered = await answerDecision(
    d.id,
    { action: "develop", text: "p", openAnswers: [" 一起改 "] },
    deps,
  );
  expect(answered.answer).toEqual({
    action: "develop",
    text: "p",
    openAnswers: ["一起改"],
    devTaskId: enqueued[0].id,
  });
  expect(enqueued[0].prompt).toContain(
    "- 跟进表单的拖拽排序要不要一起改？\n  我的决定：一起改",
  );
  expect(enqueued[0].prompt).toContain("不要再留给我决定");
  expect(ledger.getTask(t.id)!.status).toBe("done");
});

test("a new worktree is created by agentd on confirm, and the agent is only told to work in it", async () => {
  addOrigin();
  const t = slackTask();
  await proposeDev(ctx(t), {
    newWorktree: { repo: "fe-app", branch: "feat/m-9999999-new" },
    question: "q",
    context: "c",
    plan: "p",
    notify: false,
  });
  const [d] = ledger.listDecisions({ status: "pending" });
  // 目录沿用这个仓库已有 worktree 的上级目录和命名习惯（样本 m-24100015-shop-onboarding 去掉了 feat/）
  const path = join(root, "fe-app-wt", "m-9999999-new");
  expect(d.workspace).toMatchObject({
    path,
    branch: "feat/m-9999999-new",
    exists: false,
  });
  expect(existsSync(path)).toBe(false);

  const enqueued: Task[] = [];
  await answerDecision(
    d.id,
    { action: "develop", text: "p" },
    {
      ledger,
      queue: { enqueue: (x: Task) => enqueued.push(x) },
      slack: null,
      repos: [repo],
    },
  );
  expect(existsSync(path)).toBe(true);
  expect(git(path, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(
    "feat/m-9999999-new",
  );
  expect(enqueued[0].cwd).toBe(path);
  expect(enqueued[0].workspace).toMatchObject({
    path,
    repo: "fe-app",
    branch: "feat/m-9999999-new",
    exists: true,
  });
  expect(enqueued[0].prompt).not.toContain("worktree add");
  expect(enqueued[0].prompt).toContain("不要新开 worktree");
});

test("while the worktree is being created the card takes no other answer; a failure unlocks it", async () => {
  addOrigin();
  const t = slackTask();
  ledger.updateTask(t.id, { status: "waiting_decision" });
  await proposeDev(ctx(t), {
    newWorktree: { repo: "fe-app", branch: "feat/m-9999999-new" },
    question: "q",
    context: "c",
    plan: "p",
    notify: false,
  });
  const [d] = ledger.listDecisions({ status: "pending" });
  const enqueued: Task[] = [];
  let fail!: (e: Error) => void;
  const gate = new Promise<string>((_, reject) => (fail = reject));
  const deps = {
    ledger,
    queue: { enqueue: (x: Task) => enqueued.push(x) },
    slack: null,
    repos: [repo],
  };
  const first = answerDecision(d.id, { action: "develop", text: "p" }, {
    ...deps,
    git: () => gate,
  });
  for (const action of ["develop", "instruct", "dismiss"] as const)
    await expect(
      answerDecision(d.id, { action, text: "p" }, deps),
    ).rejects.toThrow("正在处理");
  expect(enqueued).toHaveLength(0);
  expect(ledger.getDecision(d.id)!.status).toBe("pending");

  fail(new Error("git 挂了"));
  await expect(first).rejects.toThrow();
  await answerDecision(d.id, { action: "develop", text: "p" }, deps);
  expect(enqueued).toHaveLength(1);
});

test("on confirm you can move the work to another worktree; the proposed one is left alone", async () => {
  addOrigin();
  const t = slackTask();
  ledger.updateTask(t.id, { status: "waiting_decision" });
  // agent 提议新开一个分支，你改成已有的 worktree
  await proposeDev(ctx(t), {
    newWorktree: { repo: "fe-app", branch: "feat/m-9999999-new" },
    question: "q",
    context: "c",
    plan: "p",
    notify: false,
  });
  const [d] = ledger.listDecisions({ status: "pending" });
  const enqueued: Task[] = [];
  const deps = {
    ledger,
    queue: { enqueue: (x: Task) => enqueued.push(x) },
    slack: null,
    repos: [repo],
    resolveWorkspace: (req: Parameters<typeof resolveWorkspace>[1]) =>
      resolveWorkspace([repo], req),
  };

  // 换去的 worktree 里有别的任务在跑也照样能派（这里先只看不认识的目录被拒）
  ledger.createTask({ source: "adhoc", prompt: "other", cwd: wt });
  // 不认识的目录也不行
  await expect(
    answerDecision(d.id, { action: "develop", text: "p" }, deps, {
      path: join(root, "random"),
    }),
  ).rejects.toThrow("不是 config.yaml");

  await answerDecision(d.id, { action: "develop", text: "p" }, deps, {
    path: wt,
  });
  expect(enqueued[0]).toMatchObject({
    cwd: wt,
    workspace: { path: wt, branch: "feat/m-24100015-shop-onboarding" },
  });
  expect(enqueued[0].prompt).toContain("已有 worktree");
  expect(existsSync(join(root, "fe-app-wt", "m-9999999-new"))).toBe(false);
  expect(ledger.getTask(t.id)!.status).toBe("done");
});

test("on confirm you can rename the branch a new worktree is opened with", async () => {
  addOrigin();
  const t = slackTask();
  await proposeDev(ctx(t), {
    newWorktree: { repo: "fe-app", branch: "feat/m-9999999-new" },
    question: "q",
    context: "c",
    plan: "p",
    notify: false,
  });
  const [d] = ledger.listDecisions({ status: "pending" });
  const enqueued: Task[] = [];
  const deps = {
    ledger,
    queue: { enqueue: (x: Task) => enqueued.push(x) },
    slack: null,
    repos: [repo],
    resolveWorkspace: (req: Parameters<typeof resolveWorkspace>[1]) =>
      resolveWorkspace([repo], req),
  };
  await answerDecision(d.id, { action: "develop", text: "p" }, deps, {
    repo: "fe-app",
    branch: "feat/m-9999999-renamed",
  });
  const path = join(root, "fe-app-wt", "m-9999999-renamed");
  expect(existsSync(path)).toBe(true);
  expect(enqueued[0]).toMatchObject({
    cwd: path,
    workspace: { branch: "feat/m-9999999-renamed" },
  });
  expect(enqueued[0].prompt).toContain("刚为你新开的 worktree");
});

test("resolveWorkspace accepts only known worktrees, and creates new ones itself", async () => {
  await expect(
    resolveWorkspace([repo], { path: join(root, "random") }),
  ).rejects.toThrow("不是 config.yaml 里仓库的 worktree");
  expect(await resolveWorkspace([repo], { path: wt + "/" })).toMatchObject({
    path: wt,
    branch: "feat/m-24100015-shop-onboarding",
    exists: true,
  });

  await expect(
    resolveWorkspace([repo], { repo: "fe-app", branch: "feat/a" }),
  ).rejects.toThrow("origin");
  addOrigin();
  await expect(
    createWorktree([repo], "fe-app", "feat/m-24100015-shop-onboarding"),
  ).rejects.toThrow("已经有 worktree");
  await expect(createWorktree([repo], "fe-app", "-x")).rejects.toThrow(
    "分支名不合法",
  );
  git(repo, "branch", "loose");
  await expect(createWorktree([repo], "fe-app", "loose")).rejects.toThrow(
    "本地已有分支 loose",
  );
  const w = await resolveWorkspace([repo], {
    repo: "fe-app",
    branch: "feat/a",
  });
  expect(w).toEqual({
    path: join(root, "fe-app-wt", "a"),
    repo: "fe-app",
    repoPath: repo,
    branch: "feat/a",
    exists: true,
  });
});

test("a worktree add that fails half way leaves no directory or branch behind, so the same branch can be retried", async () => {
  addOrigin();
  const real = (args: string[], cwd: string) =>
    execFileSync("git", args, { cwd, encoding: "utf8" });
  // 模拟签出到一半被超时杀掉：目录和分支已经建了，命令却报错
  const flaky = async (args: string[], cwd: string) => {
    const out = real(args, cwd);
    if (args[0] === "worktree" && args[1] === "add")
      throw new Error("timed out");
    return out;
  };
  await expect(
    createWorktree([repo], "fe-app", "fix/m-1234567", flaky),
  ).rejects.toThrow("timed out");
  const path = join(root, "fe-app-wt", "m-1234567");
  expect(existsSync(path)).toBe(false);
  expect(real(["branch", "--list", "fix/m-1234567"], repo).trim()).toBe("");
  expect((await createWorktree([repo], "fe-app", "fix/m-1234567")).path).toBe(
    path,
  );
});

test("删 worktree：有改动要 force，分支留着；目录已没了就 prune；主仓和陌生目录不碰", async () => {
  // wt 里有个未跟踪的 draft.ts
  await expect(removeWorktree([repo], wt)).rejects.toThrow("未提交的改动");
  expect(existsSync(wt)).toBe(true);
  await removeWorktree([repo], wt, { force: true });
  expect(existsSync(wt)).toBe(false);
  // 目录是挪开后在后台删的：等它删完，不留残骸
  await expect
    .poll(() =>
      readdirSync(dirname(wt)).filter((n) => n.includes(".removing-")),
    )
    .toEqual([]);
  expect(
    git(repo, "branch", "--list", "feat/m-24100015-shop-onboarding").trim(),
  ).not.toBe("");
  expect(git(repo, "worktree", "list")).not.toContain("m-24100015");

  // 只有被 ignore 的文件（node_modules 之类）不算未提交改动，不带 force 也能删
  const deps = join(root, "fe-app-wt", "deps");
  git(repo, "worktree", "add", "-q", "-b", "fix/deps", deps);
  writeFileSync(join(deps, ".gitignore"), "node_modules\n");
  git(deps, "add", ".gitignore");
  git(
    deps,
    "-c",
    "user.email=a@b",
    "-c",
    "user.name=a",
    "commit",
    "-q",
    "-m",
    "ignore",
  );
  mkdirSync(join(deps, "node_modules", "x"), { recursive: true });
  writeFileSync(join(deps, "node_modules", "x", "i.js"), "1");
  await removeWorktree([repo], deps);
  expect(existsSync(deps)).toBe(false);
  expect(git(repo, "worktree", "list")).not.toContain("deps");

  // 目录被手动删掉了：只剩 git 里的登记
  const gone = join(root, "fe-app-wt", "gone");
  git(repo, "worktree", "add", "-q", "-b", "fix/gone", gone);
  execFileSync("rm", ["-rf", gone]);
  await removeWorktree([repo], gone);
  expect(git(repo, "worktree", "list")).not.toContain("gone");
  // 再删一次：已经干净了，不报错
  await removeWorktree([repo], gone);

  await expect(removeWorktree([repo], repo)).rejects.toThrow("主仓");
  await expect(removeWorktree([repo], root)).rejects.toThrow(
    "不是 config.yaml",
  );
});

test("new worktrees default to <repo>-wt beside the repo when it has none yet", () => {
  expect(newWorktreePath("/c/app", "fix/x", [])).toBe("/c/app-wt/fix-x");
  const side = {
    repo: "app",
    repoPath: "/c/app",
    branch: "b",
    main: false,
    meegleId: null,
    lastCommitAt: null,
    lastSubject: null,
    dirty: 0,
  };
  // 和主仓并排的不算约定目录；多数 worktree 在哪就放哪
  expect(newWorktreePath("/c/app", "y", [{ ...side, path: "/c/app-b" }])).toBe(
    "/c/app-wt/y",
  );
  expect(
    newWorktreePath("/c/app", "y", [
      { ...side, path: "/w/1" },
      { ...side, path: "/w/2" },
      { ...side, path: "/v/1" },
    ]),
  ).toBe("/w/y");
});

test("新 worktree 的目录名跟仓库已有习惯：去掉类型前缀，或斜杠换横杠", () => {
  const side = {
    repo: "app",
    repoPath: "/c/app",
    main: false,
    meegleId: null,
    lastCommitAt: null,
    lastSubject: null,
    dirty: 0,
  };
  // shop-admin：feat/m-1-store → m-1-store
  const stripped = [
    { ...side, branch: "feat/m-1-store", path: "/c/app-wt/m-1-store" },
    { ...side, branch: "fix/app-url", path: "/c/app-wt/fix-app-url" },
    { ...side, branch: "feat/m-2-kyc", path: "/c/app-wt/m-2-kyc" },
  ];
  expect(newWorktreePath("/c/app", "feat/m-3-profile", stripped)).toBe(
    "/c/app-wt/m-3-profile",
  );
  // shop-console：feat/x → feat-x
  const kept = [
    { ...side, branch: "feat/crm-kyc", path: "/c/app-wt/feat-crm-kyc" },
    { ...side, branch: "feat/mig", path: "/c/app-wt/feat-mig" },
  ];
  expect(newWorktreePath("/c/app", "feat/m-3-profile", kept)).toBe(
    "/c/app-wt/feat-m-3-profile",
  );
  // 别的仓库的样本不算
  expect(newWorktreePath("/c/other", "feat/m-3-profile", stripped)).toBe(
    "/c/other-wt/feat-m-3-profile",
  );
});

test("worktreeAt：worktree 里的子目录认得出是哪个 worktree，仓库外和临时 worktree 不认", async () => {
  const { worktreeAt } = await import("../src/worktrees.js");
  execFileSync("mkdir", ["-p", join(wt, "src", "pages")]);
  expect((await worktreeAt([repo], join(wt, "src", "pages")))?.path).toBe(wt);
  expect((await worktreeAt([repo], repo))?.main).toBe(true);
  expect(await worktreeAt([repo], root)).toBeNull();
  expect(
    await worktreeAt([repo], join(repo, ".claude", "worktrees", "agent-x")),
  ).toBeNull();
  expect(await worktreeAt([repo], join(root, "nope"))).toBeNull();
});

test("adoptWorkspace：没挂 worktree 的任务中途进了 worktree 就补挂并推送，已有的不改；删 worktree 时一起移除", async () => {
  const { toWorkspace, worktreeAt } = await import("../src/worktrees.js");
  const pushed: Task[] = [];
  ledger.onChange((m) => {
    if (m.type === "task") pushed.push(m.task);
  });
  const t = slackTask();
  const w = toWorkspace((await worktreeAt([repo], wt))!);
  const adopted = ledger.adoptWorkspace(t.id, w);
  expect(adopted?.workspace?.path).toBe(wt);
  expect(adopted?.cwd).toBe("/");
  expect(pushed.at(-1)?.workspace?.path).toBe(wt);
  expect(ledger.adoptWorkspace(t.id, { ...w, path: repo })).toBeNull();
  expect(ledger.getTask(t.id)?.workspace?.path).toBe(wt);
  ledger.updateTask(t.id, { status: "done" });
  expect(ledger.dismissTasksIn(wt).map((x) => x.id)).toEqual([t.id]);
});

test("shouldMoveWorkspace：主仓 → worktree、任务中途新建的 worktree 改挂；进主仓或别的已有 worktree 不动", async () => {
  const { shouldMoveWorkspace } = await import("../src/worktrees.js");
  const ws = (path: string, repoPath = "/r/main") => ({
    path,
    repo: "main",
    repoPath,
    branch: "b",
    exists: true,
  });
  const info = (path: string, main = false) => ({
    repo: "main",
    repoPath: "/r/main",
    path,
    branch: "x",
    main,
    meegleId: null,
    lastCommitAt: null,
    lastSubject: null,
    dirty: 0,
  });
  const created = "2026-12-10T10:00:00.000Z";
  const before = new Date("2026-12-09T00:00:00Z");
  const after = new Date("2026-12-10T10:05:00Z");
  expect(shouldMoveWorkspace(null, info("/r/wt/a"), created, before)).toBe(
    true,
  );
  expect(
    shouldMoveWorkspace(ws("/r/wt/a"), info("/r/wt/a"), created, after),
  ).toBe(false);
  expect(
    shouldMoveWorkspace(ws("/r/wt/a"), info("/r/main", true), created, after),
  ).toBe(false);
  expect(
    shouldMoveWorkspace(ws("/r/main"), info("/r/wt/a"), created, before),
  ).toBe(true);
  expect(
    shouldMoveWorkspace(ws("/r/wt/a"), info("/r/wt/b"), created, before),
  ).toBe(false);
  expect(
    shouldMoveWorkspace(ws("/r/wt/a"), info("/r/wt/b"), created, after),
  ).toBe(true);
  expect(
    shouldMoveWorkspace(ws("/r/wt/a"), info("/r/wt/b"), created, null),
  ).toBe(false);
});

test("shouldMoveWorkspace：中途补挂的任务按 use_worktree / Meegle 需求 / 停留纠正，带着 worktree 起跑的不受影响", async () => {
  const { shouldMoveWorkspace } = await import("../src/worktrees.js");
  const ws = (path: string, branch: string) => ({
    path,
    repo: "fe",
    repoPath: "/r/main",
    branch,
    exists: true,
  });
  const info = (path: string, branch: string, main = false) => ({
    repo: "fe",
    repoPath: "/r/main",
    path,
    branch,
    main,
    meegleId: null,
    lastCommitAt: null,
    lastSubject: null,
    dirty: 0,
  });
  const created = "2026-12-15T03:05:00.000Z";
  const before = new Date("2026-12-01T00:00:00Z");
  const crs = ws(
    "/r/wt/m-24100018-sg-remove-crs",
    "feat/m-24100018-sg-remove-crs",
  );
  const corp = info(
    "/r/wt/m-24100004-shop-import",
    "feat/m-24100004-shop-import",
  );
  // 2026-12-15 复现：先 cd 进 另一个 的看了一眼被补挂，后来一直在商家导入里干活
  expect(
    shouldMoveWorkspace(crs, corp, created, before, {
      adopted: true,
      stayed: false,
    }),
  ).toBe(false);
  expect(
    shouldMoveWorkspace(crs, corp, created, before, {
      adopted: true,
      stayed: true,
    }),
  ).toBe(true);
  // 带着 worktree 起跑的：停多久都不挪
  expect(
    shouldMoveWorkspace(crs, corp, created, before, {
      adopted: false,
      stayed: true,
    }),
  ).toBe(false);
  // use_worktree 认定过：只认它
  expect(
    shouldMoveWorkspace(crs, corp, created, before, {
      adopted: true,
      pinned: corp.path,
    }),
  ).toBe(true);
  expect(
    shouldMoveWorkspace(
      ws(corp.path, corp.branch),
      info(crs.path, crs.branch),
      created,
      before,
      { adopted: true, pinned: corp.path, stayed: true },
    ),
  ).toBe(false);
  expect(
    shouldMoveWorkspace(null, info(crs.path, crs.branch), created, before, {
      pinned: corp.path,
    }),
  ).toBe(false);
  // 原话指向需求 24100004：第一次 cd 进 另一个 也不挂，进商家导入就挂；挂对了之后去别处停多久都不挪
  expect(
    shouldMoveWorkspace(null, info(crs.path, crs.branch), created, before, {
      meegleId: "24100004",
    }),
  ).toBe(false);
  expect(
    shouldMoveWorkspace(null, corp, created, before, { meegleId: "24100004" }),
  ).toBe(true);
  expect(
    shouldMoveWorkspace(crs, corp, created, before, {
      adopted: true,
      meegleId: "24100004",
    }),
  ).toBe(true);
  expect(
    shouldMoveWorkspace(
      ws(corp.path, corp.branch),
      info(crs.path, crs.branch),
      created,
      before,
      { adopted: true, meegleId: "24100004", stayed: true },
    ),
  ).toBe(false);
  // 需求号对不上的已有 worktree不挂，任务中途新建的照挂
  expect(
    shouldMoveWorkspace(
      null,
      info("/r/wt/new", "fix/x"),
      created,
      new Date("2026-12-15T03:06:00Z"),
      { meegleId: "24100004" },
    ),
  ).toBe(true);
});

test("moveHintsOf / storyIdIn：只认原话里唯一的需求链接，缺陷链接和提示模板里的 m-xxxx 不算", async () => {
  const { moveHintsOf, storyIdIn } = await import("../src/worktrees.js");
  expect(
    storyIdIn(
      "看下 https://project.larksuite.com/acme/story/detail/24100004?tab_key=comment",
    ),
  ).toBe("24100004");
  expect(
    storyIdIn(
      "https://x/story/detail/1234567 和 https://x/story/detail/7654321",
    ),
  ).toBeNull();
  expect(
    storyIdIn(
      "https://x/issue/detail/24100019；例如「feat/m-24100015-shop-onboarding 上」",
    ),
  ).toBeNull();
  const w = {
    path: "/r/wt/a",
    repo: "fe",
    repoPath: "/r/main",
    branch: "feat/m-1234567-a",
    exists: true,
  };
  expect(
    moveHintsOf(
      { cwd: "/r/wt/a", workspace: w, objectKey: "meegle:1234567", prompt: "" },
      null,
      false,
    ),
  ).toEqual({
    adopted: false,
    pinned: null,
    meegleId: "1234567",
    stayed: false,
  });
  expect(
    moveHintsOf(
      {
        cwd: "/code",
        workspace: w,
        objectKey: "slack:C1:1.0",
        prompt: "https://x/story/detail/7654321",
      },
      "/r/wt/b",
      true,
    ),
  ).toEqual({
    adopted: true,
    pinned: "/r/wt/b",
    meegleId: "7654321",
    stayed: true,
  });
});

test("use_worktree：没挂的补挂、补挂时猜错的改挂；主仓和带着 worktree 起跑的不动", async () => {
  const { toWorkspace, worktreeAt } = await import("../src/worktrees.js");
  const t = slackTask();
  await useWorktree(ctx(t), { path: repo });
  expect(ledger.getTask(t.id)?.workspace).toBeNull();
  await useWorktree(ctx(t), { path: wt });
  expect(ledger.getTask(t.id)?.workspace?.path).toBe(wt);

  const u = slackTask();
  ledger.adoptWorkspace(u.id, toWorkspace((await worktreeAt([repo], repo))!));
  await useWorktree(ctx(u), { path: wt });
  expect(ledger.getTask(u.id)?.workspace?.path).toBe(wt);

  const main = toWorkspace((await worktreeAt([repo], repo))!);
  const v = ledger.createTask({
    source: "adhoc",
    prompt: "p",
    cwd: main.path,
    workspace: main,
  });
  await useWorktree(ctx(v), { path: wt });
  expect(ledger.getTask(v.id)?.workspace?.path).toBe(main.path);
});

test("moveWorkspace：已挂 worktree 的任务改挂到新 worktree 并推送，cwd 不变", async () => {
  const { toWorkspace, worktreeAt } = await import("../src/worktrees.js");
  const pushed: Task[] = [];
  ledger.onChange((m) => {
    if (m.type === "task") pushed.push(m.task);
  });
  const t = slackTask();
  ledger.adoptWorkspace(t.id, toWorkspace((await worktreeAt([repo], repo))!));
  const moved = ledger.moveWorkspace(
    t.id,
    toWorkspace((await worktreeAt([repo], wt))!),
  );
  expect(moved?.workspace?.path).toBe(wt);
  expect(moved?.cwd).toBe("/");
  expect(pushed.at(-1)?.workspace?.path).toBe(wt);
});
