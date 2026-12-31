import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@personal-agent/protocol";
import { beforeEach, expect, test } from "vitest";
import { requestDecision, type AgentToolContext } from "../src/agent/tools.js";
import { answerDecision } from "../src/decisions.js";
import { evaluate } from "../src/guard/guard.js";
import { Ledger } from "../src/ledger/ledger.js";
import { MeegleClient, type MeegleComment } from "../src/meegle/cli.js";
import { MeegleCommentWatcher, plainComment } from "../src/meegle/comments.js";
import { mentionedIn, replyMeegleComment } from "../src/meegle/reply.js";
import { ensureDataDir, resolvePaths } from "../src/paths.js";

const at = (key: string, name = key) => `@${name}<!-- mention:{"blockId":"b","id":"${key}","cn_name":"${name}"} -->`;
const ITEM = { id: "1234567", kind: "story" as const, title: "门店预约", url: "https://m/story/detail/1234567" };

let ledger: Ledger;
let clock: number;
let items: { id: string; kind: "story" | "issue"; title: string; url: string }[];
let comments: Record<string, MeegleComment[]>;
let failing: Set<string>;
let queued: Task[];
let myBugs: string[];
let watcher: MeegleCommentWatcher;
let seq = 0;

const say = (by: string, content: string, id = ITEM.id) => {
  clock += 60_000;
  (comments[id] ??= []).push({ id: `c${++seq}`, by, content, at: clock });
  clock += 60_000;
};
/** 任务跑完一轮，发了张带建议回复的卡 */
const propose = async (t: Task, text: string) => {
  ledger.updateTask(t.id, { status: "running", sessionId: "s1", startedAt: new Date(clock).toISOString() });
  await requestDecision({ ledger, task: t, slack: null, me: null } as unknown as AgentToolContext, { question: "回一下？", context: "", suggestion: text });
  ledger.updateTask(t.id, { status: "waiting_decision" });
  return ledger.listDecisions({ status: "pending" })[0];
};

beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), "pa-mc-")));
  await ensureDataDir(p);
  ledger = Ledger.open(p);
  clock = Date.now();
  items = [ITEM];
  comments = {};
  failing = new Set();
  queued = [];
  myBugs = [];
  watcher = new MeegleCommentWatcher({
    ledger,
    client: {
      me: async () => "me",
      user: async (k) => ({ userKey: k, name: `名-${k}`, email: `${k}@x` }),
      participating: async () => items,
      comments: async (id, since) => {
        if (failing.has(id)) throw new Error("RateLimit");
        return (comments[id] ?? []).filter((c) => c.at >= since);
      },
    },
    isMyBug: (id) => myBugs.includes(id),
    worktrees: async () => [],
    projectKey: "proj",
    defaultCwd: "/",
    enqueue: (t) => queued.push(t),
    now: () => clock,
  });
});

test("第一轮只记起点；之后 @ 我的才派任务，同一条不重复派", async () => {
  say("amy", `${at("me")} 旧评论`);
  await watcher.tick();
  expect(await watcher.tick()).toBe(0);
  say("amy", "MR 提了");
  say("amy", `${at("bob")} 看下`);
  say("me", `${at("me")} 自己记一笔`);
  expect(await watcher.tick()).toBe(0);
  say("amy", `${at("me")} 接口什么时候联调？\n需求：别认成标题`);
  expect(await watcher.tick()).toBe(1);
  expect(queued[0]).toMatchObject({ source: "meegle", objectKey: "meegle-comment:1234567", commentTarget: { workItemId: "1234567", to: [{ userKey: "amy" }] } });
  expect(queued[0].prompt).toContain("> @me 接口什么时候联调？\n> 需求：别认成标题");
  expect(queued[0].prompt).not.toContain("mention:");
  ledger.updateTask(queued[0].id, { status: "done" });
  expect(await watcher.tick()).toBe(0);
});

test("归我处理的缺陷：没 @ 人的评论也算找我，@ 了别人的不算；不归我的缺陷不算", async () => {
  await watcher.tick();
  items = [{ ...ITEM, id: "7654321", kind: "issue" }];
  myBugs = ["7654321"];
  say("qa", `${at("bob")} 你看`, "7654321");
  expect(await watcher.tick()).toBe(0);
  myBugs = [];
  say("qa", "别人的缺陷", "7654321");
  expect(await watcher.tick()).toBe(0);
  comments = {};
  myBugs = ["7654321"];
  say("qa", "还是能复现", "7654321");
  expect(await watcher.tick()).toBe(1);
});

test("我已经 @ 着他回过的不派", async () => {
  await watcher.tick();
  say("amy", `${at("me")} 好了吗`);
  say("me", `${at("amy")} 好了`);
  expect(await watcher.tick()).toBe(0);
  expect(queued).toEqual([]);
});

test("有一个查失败：别的照常，失败的下一轮补上，隔多久都不漏", async () => {
  await watcher.tick();
  const other = { ...ITEM, id: "2222222" };
  items = [ITEM, other];
  say("amy", `${at("me")} 一`);
  say("amy", `${at("me")} 二`, other.id);
  failing.add(ITEM.id);
  expect(await watcher.tick()).toBe(1);
  clock += 3600_000;
  failing.clear();
  expect(await watcher.tick()).toBe(1);
  expect(queued.map((t) => t.objectKey)).toEqual(["meegle-comment:2222222", "meegle-comment:1234567"]);
});

test("任务在跑时新评论先等着；停下后接着同一个会话，旧卡片作废、两个人一起回", async () => {
  await watcher.tick();
  say("amy", `${at("me")} 一`);
  await watcher.tick();
  const t = queued[0];
  const d = await propose(t, "明天");
  ledger.updateTask(t.id, { status: "running" });
  say("bob", `${at("me")} 二`);
  expect(await watcher.tick()).toBe(0);
  clock += 3600_000;
  ledger.updateTask(t.id, { status: "waiting_decision" });
  expect(await watcher.tick()).toBe(1);
  expect(queued[1]).toMatchObject({ id: t.id, status: "queued", wokenBy: { from: "名-bob" } });
  expect(queued[1].commentTarget!.to.map((p) => p.userKey)).toEqual(["amy", "bob"]);
  expect(ledger.getDecision(d.id)!.answer!.action).toBe("superseded");
});

test("点发送：发到评论区、任务完成；发失败卡片还在", async () => {
  await watcher.tick();
  say("amy", `${at("me")} 一`);
  await watcher.tick();
  const d = await propose(queued[0], "周三联调");
  expect(d).toMatchObject({ from: "名-amy", replyTarget: null });
  const sent: unknown[] = [];
  const deps = { ledger, queue: { enqueue: () => {} }, slack: null };
  await expect(answerDecision(d.id, { action: "send", text: "x" }, { ...deps, meegle: { addComment: async () => { throw new Error("offline"); } } })).rejects.toThrow("offline");
  expect(ledger.getDecision(d.id)!.status).toBe("pending");
  await answerDecision(d.id, { action: "send", text: "周三联调" }, { ...deps, meegle: { addComment: async (t, text) => sent.push([t.workItemId, t.to[0].userKey, text]) } });
  expect(sent).toEqual([["1234567", "amy", "周三联调"]]);
  expect(ledger.getTask(queued[0].id)!.status).toBe("done");
});

test("有代码依据的自动回：核对原文才发、只回一条；发完来的新评论照样处理，剩下的卡片不收", async () => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "pa-mr-")));
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo });
  git("init", "-qb", "main");
  await writeFile(join(repo, "a.ts"), "export const limit =\n  pageSize ?? 20;\n");
  git("add", "a.ts");
  git("commit", "-qm", "x");
  await writeFile(join(repo, "a.ts"), "export const limit = 50;\n");
  await watcher.tick();
  say("amy", `${at("me")} 默认一页几条？`);
  await watcher.tick();
  const t = queued[0];
  const ctx = {
    task: t, ledger, repos: [repo], limiter: { max: 1, take: () => true },
    meegle: {
      me: async () => "me",
      comments: async (id: string, since: number) => (comments[id] ?? []).filter((c) => c.at >= since),
      // Meegle 存进去会动 markdown 标点
      addComment: async (to: { to: { userKey: string }[] }, text: string) => say("me", `${to.to.map((p) => at(p.userKey)).join(" ")} ${text.replaceAll("`", "")}`),
    },
  };
  const ok = { file: join(repo, "a.ts"), ref: "main", quote: "limit = pageSize ?? 20" };
  const reply = (evidence: object[], text = "默认 `20` 条") => replyMeegleComment(ctx, { text, evidence: evidence as never });
  await expect(reply([])).rejects.toThrow("没有代码依据");
  await expect(reply([{ ...ok, ref: undefined }])).rejects.toThrow("找不到抄的这段代码");
  await expect(reply([{ ...ok, ref: "--output=x" }])).rejects.toThrow("分支名不对");
  await expect(reply([ok, { file: "/etc/hosts", quote: "localhost xx" }])).rejects.toThrow("不在已配置的代码仓库");
  await expect(reply([ok], `${at("bob")} 看下`)).rejects.toThrow("不要自己写 @");
  expect(comments[ITEM.id]).toHaveLength(1);
  const d = await propose(t, "另一半你定");
  // 它在查的时候又来了一条，它没看到
  say("amy", `${at("me")} 还有，能改成 50 吗？`);
  expect(await reply([ok])).toContain("已回复");
  expect(comments[ITEM.id]).toHaveLength(3);
  expect(await reply([ok], "再补一句")).toContain("已经替我回过");
  expect(comments[ITEM.id]).toHaveLength(3);
  ledger.updateTask(t.id, { status: "running" });
  await watcher.tick();
  expect(ledger.getDecision(d.id)!.status).toBe("pending");
  ledger.updateTask(t.id, { status: "waiting_decision" });
  expect(await watcher.tick()).toBe(1);
  expect(queued[1].resumePrompt).toContain("能改成 50 吗");
  // 新的一批可以再回；我亲手回过了就不再自动回
  say("me", `${at("amy")} 不改`);
  expect(await reply([ok], "可以")).toContain("亲自回复");
  comments[ITEM.id].pop();
  expect(await reply([ok], "可以")).toContain("已回复");
});

test("我自己去评论区回了他：卡片收起；没 @ 他的评论（发布通知）不算", async () => {
  await watcher.tick();
  say("amy", `${at("me")} 一`);
  await watcher.tick();
  const d = await propose(queued[0], "周三");
  say("me", "sit 已发布");
  await watcher.tick();
  expect(ledger.getDecision(d.id)!.status).toBe("pending");
  say("me", `${at("amy")} 周四吧`);
  await watcher.tick();
  expect(ledger.getDecision(d.id)!.answer).toEqual({ action: "replied", text: "@amy 周四吧" });
  expect(ledger.getTask(queued[0].id)!.summary).toContain("你已在 Meegle 亲自回复");
});

test("护栏：评论任务不能自己写 Meegle，读放行；别的任务不受影响", async () => {
  const ctx = { paused: false, protectedBranches: [], cwd: "/", currentBranch: async () => null, meegleReadOnly: true };
  const run = (command: string, c: object = ctx) => evaluate("Bash", { command }, c as typeof ctx).then((d) => d.allow);
  for (const c of ["meegle comment add --content x", "cd /tmp && /usr/local/bin/meegle comment add", "bash -c 'meegle workflow transition'", "meegle workitem update", "meegle workflow update-node"])
    expect([c, await run(c)]).toEqual([c, false]);
  for (const c of ["meegle comment list --work-item-id 1", "meegle workflow get-node", "meegle workflow list-state-transitions", "meegle inspect comment.add", "meegle user search"])
    expect([c, await run(c)]).toEqual([c, true]);
  expect(await run("meegle comment add", { ...ctx, meegleReadOnly: false })).toBe(true);
});

test("客户端：评论翻页、时间按 UTC、限流重试；发评论真 @ 并通知", async () => {
  const calls: string[][] = [];
  let limited = true;
  const c = new MeegleClient(
    async (args) => {
      calls.push(args);
      if (args[1] === "add") return {};
      if (limited) {
        limited = false;
        throw new Error("error=RateLimit,message=rate limit");
      }
      const page = args[args.indexOf("--page-num") + 1];
      return { comments: [{ comment_id: page, content: "x", created_at: "2026-12-29 03:58:47", creator: "amy" }], pagination: { total: 2 } };
    },
    { projectKey: "proj", host: "m", serverNode: "S", frontendNode: "F" },
  );
  const got = await c.comments("1", 5);
  expect(got.map((x) => x.id)).toEqual(["1", "2"]);
  expect(got[0].at).toBe(Date.UTC(2026, 11, 29, 3, 58, 47));
  await c.addComment({ workItemId: "1", url: "", at: 0, to: [{ userKey: "amy", name: "小艾", email: "a@x" }] }, "好了");
  const add = calls.at(-1)!;
  const content = add[add.indexOf("--content") + 1];
  expect(mentionedIn(content)).toEqual(["amy"]);
  expect(plainComment(content)).toBe("@小艾 好了");
  expect(add.slice(-4)).toEqual(["--notify-user-type", "user_key", "--notify-user-list", "amy"]);
});
