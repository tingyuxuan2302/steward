// 往 Meegle 评论区发回复：你在卡片上点「发送」，或任务拿着代码依据自动回。
import { resolve, sep } from "node:path";
import { readFile } from "node:fs/promises";
import type { MeegleCommentTarget, Task } from "@personal-agent/protocol";
import type { Ledger } from "../ledger/ledger.js";
import { gitExec, listWorktrees, type GitExec } from "../worktrees.js";
import type { MeegleClient } from "./cli.js";

const OWN = "meegle-own";
const REPLIED = "meegle-auto-replied";
const MENTION = /<!--\s*mention:(\{.*?\})\s*-->/g;

/** 评论里 @ 了哪些人（user_key）；「回复@某人」用的是同一种块 */
export function mentionedIn(content: string): string[] {
  return [...content.matchAll(MENTION)].flatMap((m) => {
    try {
      const id = (JSON.parse(m[1]) as { id?: unknown }).id;
      return id == null ? [] : [String(id)];
    } catch {
      return [];
    }
  });
}

/** 认正文用：去掉 @ 人和注释块，只留字和数字（Meegle 存进去会改 markdown 标点和空白） */
const ownKey = (workItemId: string, content: string) => {
  const body = content
    .replace(/@[^@<\n]*<!--\s*mention:\{.*?\}\s*-->/g, "")
    .replace(/<!--[\s\S]*?-->/g, "");
  return `${workItemId}:${body.replace(/[^\p{L}\p{N}]/gu, "") || body.trim()}`;
};

/** 这条评论是 agentd 替你发的（自动回的、卡片上点发送的），不是你亲手写的 */
export const isOwnComment = (ledger: Ledger, workItemId: string, content: string) =>
  ledger.hasEvent(OWN, ownKey(workItemId, content));

/** 发评论，并记下是替你发的；先记再发，免得正好轮询到时认成你亲手回的 */
export async function postComment(
  ledger: Ledger,
  meegle: Pick<MeegleClient, "addComment">,
  target: MeegleCommentTarget,
  text: string,
): Promise<unknown> {
  ledger.recordEvent(OWN, ownKey(target.workItemId, text), { text });
  return meegle.addComment(target, text);
}

/** 一条代码依据：哪个文件里的哪段原文 */
export interface CodeEvidence {
  /** 文件绝对路径，在 config.yaml 的 repos 或它们的 worktree 里 */
  file: string;
  /** 看的是哪个分支 / 提交；不填就是磁盘上的文件 */
  ref?: string;
  /** 从文件里原样抄的代码 */
  quote: string;
}

const squash = (s: string) => s.replace(/\s+/g, "");
const MIN_QUOTE = 8;

/** 依据逐条对原文：文件不在仓库里、抄的代码找不到，都抛错 */
export async function checkEvidence(
  evidence: CodeEvidence[],
  repos: string[],
  git: GitExec = gitExec,
): Promise<void> {
  if (!evidence.length) throw new Error("没有代码依据，不能自动回复，改用 request_decision");
  const trees = await listWorktrees(repos, git);
  for (const e of evidence) {
    const file = resolve(e.file);
    // worktree 可能建在主仓目录里面，取最里层的
    const tree = trees
      .filter((w) => file.startsWith(w.path + sep))
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (!tree) throw new Error(`${e.file} 不在已配置的代码仓库里，不能当依据`);
    if (squash(e.quote).length < MIN_QUOTE)
      throw new Error(`${e.file} 抄的代码太短，抄能说明结论的那几行`);
    if (e.ref && !/^[\w][\w./@^~-]*$/.test(e.ref)) throw new Error(`分支名不对：${e.ref}`);
    const rel = file.slice(tree.path.length + 1).split(sep).join("/");
    const body = await (e.ref
      ? git(["show", `${e.ref}:${rel}`], tree.path)
      : readFile(file, "utf8")
    ).catch(() => {
      throw new Error(`读不到 ${e.file}${e.ref ? `（${e.ref}）` : ""}`);
    });
    if (!squash(body).includes(squash(e.quote)))
      throw new Error(`${e.file}${e.ref ? `（${e.ref}）` : ""} 里找不到抄的这段代码，核对后再发`);
  }
}

export interface MeegleReplyContext {
  task: Pick<Task, "id">;
  ledger: Ledger;
  meegle?: Pick<MeegleClient, "me" | "comments" | "addComment"> | null;
  limiter: { max: number; take(): boolean };
  repos: string[];
  git?: GitExec;
}

/** 代码里明确查到答案的，不用你确认，直接回到触发它的那条评论下；只能 @ 找你的人 */
export async function replyMeegleComment(
  ctx: MeegleReplyContext,
  args: { text: string; evidence: CodeEvidence[] },
): Promise<string> {
  const target = ctx.ledger.getTask(ctx.task.id)?.commentTarget;
  if (!target) throw new Error("这个任务不是 Meegle 评论触发的，不能用 reply_meegle_comment");
  if (!ctx.meegle) throw new Error("没有接入 Meegle");
  if (!args.text.trim()) throw new Error("回复内容为空");
  if (mentionedIn(args.text).length) throw new Error("正文里不要自己写 @，开头会自动 @ 找你的人");
  await checkEvidence(args.evidence, ctx.repos, ctx.git);

  // 按批记：发的时候可能已经又来了新评论，那是下一批，下一轮还能再回
  const batch = `${ctx.task.id}:${target.at}`;
  if (ctx.ledger.hasEvent(REPLIED, batch))
    return "没有发：这批评论已经替我回过一条了，不要重复发；还有要补充的用 request_decision 交给我。";
  const me = await ctx.meegle.me();
  const to = target.to.map((p) => p.userKey);
  const mine = (await ctx.meegle.comments(target.workItemId, target.at)).some(
    (c) =>
      c.by === me &&
      c.at > target.at &&
      mentionedIn(c.content).some((k) => to.includes(k)) &&
      !isOwnComment(ctx.ledger, target.workItemId, c.content),
  );
  if (mine)
    return "没有发：我已经在评论区亲自回复了，不要再回复；还有要补充给我的写进总结。";
  if (!ctx.limiter.take())
    throw new Error(`已达到每小时 ${ctx.limiter.max} 条的自动回复上限，请改用 request_decision 交给用户`);
  // 先占住再发：同时调两次、或超时但其实发出去了，都不会重复发
  if (!ctx.ledger.recordEvent(REPLIED, batch, { text: args.text }))
    return "没有发：这批评论正在回或已经回过了，不要重复发。";
  try {
    await postComment(ctx.ledger, ctx.meegle, target, args.text);
  } catch (e) {
    throw new Error(
      `${e instanceof Error ? e.message : String(e)}。不确定发出去没有，不要重试，用 request_decision 把回复交给用户`,
    );
  }
  return `已回复到评论区：${target.url}`;
}
