// 给 agent 的进程内工具：只能回到触发它的 Slack 会话；定不了的交给用户。
import { basename } from "node:path";
import type { OpenQuestion, Task, Workspace } from "@personal-agent/protocol";
import { objectClient, type ObjectQuery } from "../approval/objects.js";
import { approvalLinkHint } from "../approval/settings.js";
import {
  approvalInstance,
  instanceIdOf,
  type InstanceQuery,
} from "../approval/instance.js";
import { INSTANCE, judgeInstance } from "../approval/watcher.js";
import { supersedeOlder } from "../decisions.js";
import type { ApprovalWait, Ledger } from "../ledger/ledger.js";
import { FOLLOW_UP_DELAY_MS } from "../learning/learner.js";
import { replyTargetOf } from "../slack/reply-target.js";
import { openTodosAbout, relatedOpenTodos, storyIdOf, supersedeOlderWaits } from "../todo-thread.js";
import { deployText, parseMrUrl } from "../mr/follow.js";
import { dmWaitKeys, watchReplies } from "../slack/dm-wait.js";
import type { MeegleReplyContext } from "../meegle/reply.js";
import {
  branchRule,
  kickstartBranchRe,
  meegleIdOfKey,
} from "../meegle/develop.js";
import {
  filterWorktrees,
  findRepo,
  findWorktree,
  listWorktrees,
  meegleIdOf,
  newWorktreePath,
  toWorkspace,
  validBranch,
  type GitExec,
} from "../worktrees.js";

export interface SlackPoster {
  postMessage(o: {
    channel: string;
    text: string;
    threadTs?: string | null;
  }): Promise<{ channel: string; ts: string }>;
  permalink(channel: string, ts: string): Promise<string | null>;
  /** 读会话用来判断我是否已亲自回复；没有就不判断 */
  replies?(
    channel: string,
    ts: string,
    limit?: number,
  ): Promise<{ userId: string; text: string; ts: string }[]>;
  history?(
    channel: string,
    limit?: number,
  ): Promise<{ userId: string; text: string; ts: string }[]>;
  /** 查用户名字：群里开场写的花名要对上会话里的人才 @ 得准 */
  userName?(userId: string): Promise<string | null>;
}

/**
 * 代发消息末尾的署名，识别代发时要认：第一种是早先 agentd 自己加的（现在不加了，历史消息里还有）。
 */
/** 第二种是 Slack 里 Claude 应用自动加的，用户 ID 每个 workspace 不一样 */
const AI_SIGNATURE = /(?:_🤖 由 Claude 代发_|\*?Sent using\*? <@U[A-Z0-9]+(?:\|[^>]*)?>)/;
const AI_SIGNATURE_AT_END = new RegExp(`${AI_SIGNATURE.source}$`);

export function hasAiSignature(text: string): boolean {
  return AI_SIGNATURE.test(text);
}

/** 发出前去掉草稿里残留的署名（agent 照着历史消息抄、或你确认的建议里带着） */
export function unsigned(text: string): string {
  let body = text.trimEnd();
  while (AI_SIGNATURE_AT_END.test(body))
    body = body.replace(AI_SIGNATURE_AT_END, "").trimEnd();
  return body;
}

/** 开场「Hi，<花名>」：花名、后面的正文（同一行）、其余行 */
const GREETING =
  /^\s*(hi|hello|嗨|你好)[\s，,]*([^\s，,。！!:：]{0,20})?\s*[，,]?\s*(.*)$/i;

/** 开场里写的花名；没有开场或没写名字为 null */
export function greetingName(text: string): string | null {
  const first = text.split("\n")[0]!;
  return first.match(GREETING)?.[2] || null;
}

/** 花名对不对得上 Slack 名字：「小木」对「小木 (Lin Xiao)」，大小写不计 */
export function nameMatches(greeting: string, name: string | null | undefined): boolean {
  if (!name) return false;
  const g = greeting.trim().toLowerCase();
  const n = name.toLowerCase();
  return !!g && (n === g || n.split(/[\s()（）]+/).includes(g) || n.includes(g));
}

/**
 * 群聊（频道、多人群）里回复要真 @ 对方，不然对方收不到提醒；私信不用 @。
 * 开头只留 @，不带「Hi」：开场是「Hi，<花名>」就整个换成 <@ID>，没有开场就在前面补一个 @；
 * 已经 @ 了人就只去掉 @ 前面的「Hi」。
 */
export function addressed(
  text: string,
  to: { channel: string; isDm?: boolean; userId?: string | null } | null,
  me: string | null = null,
): string {
  const uid = to?.userId;
  if (!to || !uid || uid === me) return text;
  const dm = to.isDm ?? to.channel.startsWith("D");
  if (dm) return text;
  if (/<@[A-Z0-9]+>/.test(text))
    return text.replace(/^\s*(hi|hello|嗨|你好)[\s，,]*(?=<@)/i, "");
  const mention = `<@${uid}>`;
  const [first, ...rest] = text.split("\n");
  const m = first!.match(GREETING);
  if (m) {
    const tail = m[3] ? ` ${m[3]}` : "";
    return [`${mention}${tail}`, ...rest].join("\n");
  }
  return `${mention} ${text}`;
}

/**
 * 群里回复要 @ 谁：开场写了花名就按花名在会话里找人（提问的人、线程里说过话的人），
 * 没写花名就是提问的人；写了花名却对不上任何人，抛错让 agent 自己写 <@ID>，不能错 @ 成提问的人。
 */
async function resolveAddressee(
  ctx: AgentToolContext,
  text: string,
  target: { channel: string; threadTs: string | null },
): Promise<{ channel: string; isDm: boolean; userId: string } | null> {
  const base = addresseeOf(ctx.task);
  const dm = base?.isDm ?? target.channel.startsWith("D");
  if (dm || /<@[A-Z0-9]+>/.test(text)) return base;
  const g = greetingName(text);
  const trigger = ctx.task.trigger;
  if (!g) return base;
  if (trigger && nameMatches(g, trigger.userName)) return base;
  const slack = ctx.slack;
  const list = await (
    target.threadTs
      ? slack?.replies?.(target.channel, target.threadTs, 100)
      : slack?.history?.(target.channel, 50)
  )?.catch(() => null);
  const ids = [...new Set((list ?? []).map((r) => r.userId))].filter(
    (id) => id && id !== ctx.me && id !== trigger?.userId,
  );
  for (const id of ids) {
    const name = await slack?.userName?.(id).catch(() => null);
    if (nameMatches(g, name))
      return { channel: target.channel, isDm: false, userId: id };
  }
  throw new Error(
    `这是群聊，要真 @ 对方才收得到提醒：会话里找不到叫「${g}」的人。用 slack_search_users 查到对方的用户 ID，开头写成「<@ID>」再发一次`,
  );
}

/** 回复要 @ 谁：Slack 触发的任务是发消息的人；手动绑定的会话不知道是谁，交给 agent 自己写 */
export function addresseeOf(
  task: Pick<Task, "trigger">,
): { channel: string; isDm: boolean; userId: string } | null {
  const t = task.trigger;
  return t ? { channel: t.channel, isDm: t.isDm, userId: t.userId } : null;
}

/** 滑动窗口：每小时最多 max 条 */
export class ReplyLimiter {
  private sent: number[] = [];
  constructor(
    public max: number,
    private now: () => number = Date.now,
  ) {}
  take(): boolean {
    const t = this.now();
    this.sent = this.sent.filter((x) => t - x < 3600_000);
    if (this.sent.length >= this.max) return false;
    this.sent.push(t);
    return true;
  }
}

export interface AgentToolContext {
  task: Task;
  ledger: Ledger;
  slack: SlackPoster | null;
  limiter: ReplyLimiter;
  /** 我的 Slack 用户 ID（给自己发提醒） */
  me: string | null;
  /** 要扫 worktree 的主仓（config.yaml 的 repos） */
  repos: string[];
  git?: GitExec;
  /** 审批系统查不了时查对象状态；不传按 config.yaml 的 approval.objects */
  objects?: ObjectQuery;
  /** 按 ID 查审批单；不传用 agentd approval login 存的凭据调审批系统 */
  approval?: InstanceQuery;
  /** 自动回 Meegle 评论用；没接 Meegle 为空 */
  meegle?: MeegleReplyContext["meegle"];
}

export async function replySlack(
  ctx: AgentToolContext,
  args: { text: string },
): Promise<string> {
  const t = replyTargetOf(ctx.task);
  if (!t)
    throw new Error(
      "这个任务既不是 Slack 消息触发的，派活时也没绑定 Slack 会话，不能用 reply_slack",
    );
  if (!ctx.slack) throw new Error("Slack 未配置");
  const text = await prepareReply(ctx, args.text, t);
  if (text === null) return ALREADY_REPLIED;
  const r = await ctx.slack.postMessage({
    channel: t.channel,
    text,
    threadTs: t.threadTs,
  });
  noteReply(ctx, { ...r, threadTs: t.threadTs }, args.text);
  const link = await ctx.slack.permalink(r.channel, r.ts);
  return `已回复${link ? `：${link}` : ""}`;
}

/**
 * 回来源会话发出前的检查（reply_slack 和 Slack 插件共用）：占一条每小时额度，返回真正要发的正文
 * （群里补上 @、去掉残留署名）；用户本人已经回过返回 null；不能发就抛错。
 */
export async function prepareReply(
  ctx: AgentToolContext,
  text: string,
  t: { channel: string; threadTs: string | null },
): Promise<string | null> {
  if (!text.trim()) throw new Error("回复内容为空");
  if (await repliedByMe(ctx)) return null;
  const to = await resolveAddressee(ctx, text, t);
  if (!ctx.limiter.take())
    throw new Error(
      `已达到每小时 ${ctx.limiter.max} 条的 Slack 回复上限，请改用 request_decision 交给用户`,
    );
  return unsigned(addressed(text, to, ctx.me));
}

/** 回来源会话发出后的登记（reply_slack 和 Slack 插件共用）：记成代发、过会儿看有没有更正、等对方回复 */
export function noteReply(
  ctx: Pick<AgentToolContext, "ledger" | "task">,
  r: { channel: string; ts: string; threadTs: string | null },
  text: string,
): void {
  ctx.ledger.markOwnPost(r.channel, r.ts);
  // 过一会回来看你有没有在后面更正它
  if (ctx.task.source === "slack")
    ctx.ledger.addLearnSignal(
      {
        kind: "followup",
        taskId: ctx.task.id,
        target: { channel: r.channel, threadTs: r.threadTs },
        sentTs: r.ts,
        text,
      },
      `followup:${r.channel}:${r.ts}`,
      Date.now() + FOLLOW_UP_DELAY_MS,
    );
  watchReplies(ctx.ledger, ctx.task, r);
}

/**
 * 以用户身份发 Slack 消息到任意会话（私信、频道、线程）。装了 Slack 插件时 ctx.slack 也是经插件发的（见 plugin-send.ts），
 * 带「via Claude」标志；没装才走 agentd 的用户 token。
 * 发私信会登记等回复，对方一回就接着这个会话。
 */
export async function sendSlackMessage(
  ctx: AgentToolContext,
  args: { channel_id: string; message: string; thread_ts?: string },
): Promise<string> {
  if (!ctx.slack) throw new Error("Slack 未配置");
  const channel = args.channel_id.trim();
  if (!channel) throw new Error("channel_id 为空");
  if (!args.message.trim()) throw new Error("消息内容为空");
  if (!ctx.limiter.take())
    throw new Error(
      `已达到每小时 ${ctx.limiter.max} 条的 Slack 回复上限，请改用 request_decision 交给用户`,
    );
  const threadTs = args.thread_ts?.trim() || null;
  const r = await ctx.slack.postMessage({
    channel,
    text: unsigned(args.message),
    threadTs,
  });
  ctx.ledger.markOwnPost(r.channel, r.ts);
  // 只认私信：频道里不 @ 我的回复轮询收不到，登记了也等不来
  if (r.channel.startsWith("D")) {
    for (const key of dmWaitKeys({ channel: r.channel, ts: r.ts, threadTs }))
      ctx.ledger.addReplyWait(key, ctx.task.id, r.ts);
    if (!ctx.ledger.getTask(ctx.task.id)?.waitingFor)
      ctx.ledger.updateTask(ctx.task.id, { waitingFor: "Slack 私信的回复" });
  }
  const link = await ctx.slack.permalink(r.channel, r.ts);
  return JSON.stringify({
    ok: true,
    message_link: link,
    message_context: { channel_id: r.channel, message_ts: r.ts },
  });
}

export const ALREADY_REPLIED =
  "没有发：我已经在 Slack 亲自回复过这条消息了，不要再回复；还有要补充给我的写进总结。";

/**
 * Slack 消息触发的任务：触发消息之后，会话里有没有我本人发的（agentd 代发的、带 AI 署名的不算）。
 * 读不到会话就当没有，照常回复。
 */
async function repliedByMe(ctx: AgentToolContext): Promise<boolean> {
  const t = ctx.task.trigger;
  const slack = ctx.slack;
  // 确认开发 / 换 worktree 派生的任务也带着 trigger（显示是谁找的你），但它们是你让回才回，不按「回过就不回」拦
  if (!t || ctx.task.source !== "slack" || !ctx.me || !slack) return false;
  const thread = t.replyThreadTs
    ? await slack.replies?.(t.channel, t.replyThreadTs, 50)?.catch(() => null)
    : null;
  // 顶层消息（回复开在它的线程里）：我也可能直接在会话里回了，会话本身也要看
  const top =
    !t.replyThreadTs || t.replyThreadTs === t.ts
      ? await slack.history?.(t.channel, 30)?.catch(() => null)
      : null;
  return [...(thread ?? []), ...(top ?? [])].some(
    (r) =>
      r.userId === ctx.me &&
      Number(r.ts) > Number(t.ts) &&
      !hasAiSignature(r.text) &&
      !ctx.ledger.isOwnPost(t.channel, r.ts),
  );
}

export async function requestDecision(
  ctx: AgentToolContext,
  args: {
    question: string;
    context: string;
    suggestion?: string;
    notify?: boolean;
  },
): Promise<string> {
  const t = replyTargetOf(ctx.task);
  // 现读：同一会话里又来了评论，要回的人会变
  const commentTarget = ctx.ledger.getTask(ctx.task.id)?.commentTarget ?? null;
  const d = ctx.ledger.createDecision({
    taskId: ctx.task.id,
    question: args.question,
    context: args.context,
    suggestion: args.suggestion?.trim() ? args.suggestion : null,
    replyTarget: t,
    commentTarget,
  });
  supersedeOlder(ctx.ledger, d);
  if (args.notify !== false && ctx.slack && ctx.me) {
    const lines = [`🙋 待你决定：${args.question}`];
    const from = t?.permalink ?? commentTarget?.url;
    if (from) lines.push(`原消息：${from}`);
    if (args.suggestion) lines.push(`它的建议：${args.suggestion}`);
    // 走插件发要好几秒，不让 agent 干等
    void ctx.slack
      .postMessage({ channel: ctx.me, text: lines.join("\n") })
      .catch((e: unknown) =>
        console.error(
          `[agentd] 给你的 Slack 提醒没发出去：${e instanceof Error ? e.message : String(e)}`,
        ),
      );
  }
  return `已交给用户决定（${d.id}）。现在结束本轮，不要再做任何对外动作；用户回答后会带着答复继续。`;
}

/** 声明这一轮停下来等别人回话：轮次结束时任务记为「等待回复」而不是「已完成」 */
export async function waitForReply(
  ctx: AgentToolContext,
  args: { who: string; about: string },
): Promise<string> {
  const who = args.who.trim();
  const about = args.about.trim();
  if (!who || !about) throw new Error("who 和 about 都要填");
  ctx.ledger.updateTask(ctx.task.id, { waitingFor: `${who}：${about}` });
  supersedeOlderWaits(ctx.ledger, ctx.task);
  const slack = replyTargetOf(ctx.task)
    ? "对方在这个 Slack 会话里回了会自动接着这个会话叫你继续；"
    : "";
  return `已记下在等${who}回复。${slack}现在结束本轮，最终回复里写清楚做到哪了、等到回复后要接着做什么。`;
}

export async function waitForApproval(
  ctx: AgentToolContext,
  args: { url: string; about: string; business?: string; keys?: string[] },
): Promise<string> {
  const about = args.about.trim();
  const url = args.url.trim();
  const id = instanceIdOf(url);
  if (!id)
    throw new Error(
      `url 要是审批单链接（${approvalLinkHint()}）`,
    );
  if (!about) throw new Error("about 要填");
  const keys = [...new Set((args.keys ?? []).map((k) => k.trim()).filter(Boolean))];
  const business = args.business && keys.length ? args.business : null;

  let instanceErr: Error | null = null;
  try {
    const info = await (ctx.approval ?? approvalInstance)(id);
    if (judgeInstance(info) !== "pending")
      throw Object.assign(
        new Error(
          `这张审批单已经是「${info.status}」，不用等：通过了就直接接着做，没通过就看审批意见`,
        ),
        { settled: true },
      );
  } catch (e) {
    if ((e as { settled?: boolean }).settled) throw e;
    instanceErr = e instanceof Error ? e : new Error(String(e));
    if (!business)
      throw new Error(
        `查不到审批单：${instanceErr.message}。知道改的是哪些对象时可以再传 business + keys，改按对象状态盯`,
      );
  }

  const waits: Omit<ApprovalWait, "taskId" | "at">[] = [
    { business: INSTANCE, key: id, url, baseVersion: null },
  ];
  if (business) {
    // 对象状态做兜底：审批系统查不了时按它判断。审批单能查时，这边出错不拦
    try {
      const items = await (ctx.objects ?? objectClient())(business, keys);
      const missing = keys.filter((k) => !items.has(k));
      const settled = keys.filter((k) => items.has(k) && !items.get(k)!.pending);
      if (instanceErr && missing.length)
        throw new Error(
          `${business} 里查不到 ${missing.join("、")}：key 写错了，或者你看不到它`,
        );
      if (instanceErr && settled.length)
        throw new Error(
          `${settled.join("、")} 没有审批中的改动，不用等：已经通过了就直接接着做`,
        );
      for (const key of keys)
        if (items.get(key)?.pending)
          waits.push({ business, key, url, baseVersion: items.get(key)!.baseVersion });
    } catch (e) {
      if (instanceErr) throw e;
    }
  }
  ctx.ledger.addApprovalWaits(ctx.task.id, waits);
  ctx.ledger.updateTask(ctx.task.id, { waitingFor: `审批：${about}` });
  supersedeOlderWaits(ctx.ledger, ctx.task);
  return `已记下在等这张审批单${instanceErr ? "（审批系统暂时查不了，先按对象状态盯）" : ""}。agentd 每分钟查一次，审批有结果（通过、驳回、撤回或退回）会接着这个会话叫你继续，并带上审批意见。现在结束本轮，最终回复里写清楚做到哪了、审批通过后要接着做什么。`;
}

/** 登记提好的 MR：合入、部署有进展时，agentd 接着这个会话叫它去 Meegle 收尾 */
export async function watchMr(
  ctx: AgentToolContext,
  args: {
    url: string;
    deploys: { env: string; regions: string[] }[];
    apps: string[];
    item_ids?: string[];
  },
): Promise<string> {
  const mr = parseMrUrl(args.url);
  if (!mr) throw new Error("url 要是 GitLab 的 MR 链接（…/-/merge_requests/<号>）");
  const own = storyIdOf(ctx.task);
  const itemIds = args.item_ids?.length ? args.item_ids : own ? [own] : [];
  const { deploys } = args;
  ctx.ledger.addMrWaits(ctx.task.id, [
    { url: mr.url, deploys, apps: [...new Set(args.apps)], itemIds },
  ]);
  const until = deploys.length
    ? `合入并部署到 ${deploys.map(deployText).join("、")} 后，会接着这个会话叫你去 Meegle 推进状态、写评论`
    : "合入后会接着这个会话告诉你";
  return `已在盯 !${mr.iid}：${until}；流水线或部署失败、MR 被关闭也会叫你。${itemIds.length ? `工作项 ${itemIds.join("、")}。` : "没认出 Meegle 工作项号，有的话带 item_ids 再登记一次。"}不用自己轮询，也不要把「合入 / 部署后推进状态」记成用户的待办，这一轮照常往下做。`;
}

/** 待办内容是在催用户去处理待决定卡片（点确认、点通过、去「待你决定」里找） */
const POINTS_AT_CARD =
  /卡片|待你决定|要你回话|确认开发|request_decision|propose_dev|点[「“"]?(?:通过|确认|同意)/;

export async function addTodo(
  ctx: AgentToolContext,
  args: {
    title: string;
    detail?: string;
    due?: string;
    replaceId?: string;
    separate?: boolean;
  },
): Promise<string> {
  const t = replyTargetOf(ctx.task);
  const detail = args.detail?.trim() ? args.detail.trim() : null;
  const due = args.due?.trim() ? args.due : null;
  // 卡片本身就在「要你回话」里：再记一条「去卡片上点确认」只会让你重复处理，卡片处理完它也不会跟着勾掉
  const asked = ctx.ledger
    .listDecisions({ status: "pending" })
    .filter((d) => d.taskId === ctx.task.id);
  const said = `${args.title}\n${detail ?? ""}`;
  if (
    asked.length &&
    (POINTS_AT_CARD.test(said) ||
      asked.some((d) => said.includes(d.id.slice(0, 8))))
  )
    throw new Error(
      "这件事已经在待决定卡片里了，用户会在卡片上处理，不要再为它记待办",
    );
  // 同一件事（派活链 / 会话 / 同一个 Meegle 需求）已有未完成待办：只准改写，不准再堆一条
  if (args.replaceId) {
    if (!conversationTodos(ctx).some((x) => x.id === args.replaceId))
      throw new Error(`${args.replaceId} 不是这件事里未完成的待办`);
    ctx.ledger.rewriteTodo(
      args.replaceId,
      { title: args.title, detail, due },
      ctx.task.id,
    );
    return `已改写待办（${args.replaceId}）。`;
  }
  const same = openTodosAbout(ctx.ledger, ctx.task, said);
  if (same.length && !args.separate) {
    const shown = shownTodos.get(ctx.ledger) ?? new Set<string>();
    shownTodos.set(ctx.ledger, shown);
    for (const x of same) shown.add(`${ctx.task.id}:${x.id}`);
    const list = same
      .map(
        (x) =>
          `- ${x.id}「${x.title}」${x.detail ? `\n  说明：${x.detail.replace(/\n/g, "\n  ")}` : ""}`,
      )
      .join("\n");
    return [
      "这件事已有未完成的待办（同一会话、派活链或同一个 Meegle 需求），这次没有记：",
      list,
      "- 是同一件事的新进展（多数情况）：带 replaceId 再调一次，title/detail 传合并后的最新完整版本（整条替换，不是追加）；有好几条时挑最新那条改写，其余已经做完的用 complete_todo 勾掉。",
      "- 真的是和这件事无关的另一件事：带 separate: true 再调一次。",
      "- 没有新的要做的事：不用再调。",
    ].join("\n");
  }
  const todo = ctx.ledger.createTodo({
    taskId: ctx.task.id,
    title: args.title,
    detail,
    link: t?.permalink ?? null,
    due,
    replyTarget: t,
  });
  return `已记入用户的待办（${todo.id}）。用户做完后会自己勾掉；之后如果是你替用户把这件事做完了（例如用户让你代发），调 complete_todo 勾掉它。`;
}

/**
 * add_todo 列给任务看过的待办（`任务:待办`）。靠内容里的需求链接找到的，它回头改写、勾掉时不一定再带链接，得照样认
 */
const shownTodos = new WeakMap<object, Set<string>>();

/** 这件事里还没勾掉的待办：同一会话、派活链、同一个 Meegle 需求下的，加上列给它看过的 */
function conversationTodos(ctx: AgentToolContext) {
  const related = new Set(relatedOpenTodos(ctx.ledger, ctx.task).map((x) => x.id));
  const shown = shownTodos.get(ctx.ledger);
  return ctx.ledger
    .listTodos({ status: "open" })
    .filter((x) => related.has(x.id) || shown?.has(`${ctx.task.id}:${x.id}`));
}

/** 待办里的事你已经替用户做完了（例如代发了回复）：直接勾掉，不要让用户自己去勾 */
export async function completeTodo(
  ctx: AgentToolContext,
  args: { id?: string },
): Promise<string> {
  const open = conversationTodos(ctx);
  if (!open.length) throw new Error("本会话没有未完成的待办");
  const id = args.id?.trim();
  const hit = id ? open.find((x) => x.id === id) : open.length === 1 ? open[0] : null;
  if (!hit) {
    const list = open.map((x) => `- ${x.id}「${x.title}」`).join("\n");
    throw new Error(
      `${id ? `${id} 不是本会话里未完成的待办` : "本会话有不止一条未完成的待办，带上 id 再调"}：\n${list}`,
    );
  }
  ctx.ledger.completeTodo(hit.id);
  return `已勾掉待办（${hit.id}「${hit.title}」）。最终回复里不要再让用户去勾它。`;
}

export async function listWorktreesTool(
  ctx: AgentToolContext,
  args: { query?: string },
): Promise<string> {
  if (ctx.repos.length === 0)
    return "没有配置要扫描的仓库（config.yaml 的 repos 为空），无法按 worktree 判断；按主仓的 origin/master 查。";
  const all = await listWorktrees(ctx.repos, ctx.git);
  const bound = ctx.task.objectKey
    ? ctx.ledger.boundWorktree(ctx.task.objectKey)
    : null;
  const list = filterWorktrees(all, args.query);
  const shown = list.length ? list : all;
  const lines = shown.map((w) =>
    [
      `${w.path === bound ? "★ 本会话之前用的 " : ""}${w.path}`,
      `  仓库 ${w.repo}${w.main ? "（主仓）" : ""}；分支 ${w.branch ?? "(detached)"}${w.meegleId ? `；Meegle 需求 ${w.meegleId}` : ""}`,
      `  最近提交 ${w.lastCommitAt?.slice(0, 10) ?? "?"}：${w.lastSubject ?? ""}${w.dirty ? `；有 ${w.dirty} 个文件未提交` : ""}`,
    ].join("\n"),
  );
  const head =
    list.length || !args.query
      ? `共 ${shown.length} 个 worktree：`
      : `没有匹配「${args.query}」的，下面是全部 ${shown.length} 个：`;
  return [head, ...lines].join("\n");
}

export async function useWorktree(
  ctx: AgentToolContext,
  args: { path: string },
): Promise<string> {
  const w = await findWorktree(ctx.repos, args.path, ctx.git);
  if (!w)
    throw new Error(
      `${args.path} 不是已知仓库的 worktree，先用 list_worktrees 看清单`,
    );
  if (ctx.task.objectKey) ctx.ledger.bindWorktree(ctx.task.objectKey, w.path);
  // 认定了就把任务挂过去：没挂的补挂，补挂时猜的（cwd 不是它的 path）改挂；带着 worktree 起跑的不动
  const t = ctx.ledger.getTask(ctx.task.id);
  if (t && !w.main && t.workspace?.path !== w.path) {
    if (!t.workspace) ctx.ledger.adoptWorkspace(t.id, toWorkspace(w));
    else if (t.workspace.path !== t.cwd)
      ctx.ledger.moveWorkspace(t.id, toWorkspace(w));
  }
  return `已记下本会话对应 ${w.path}（分支 ${w.branch ?? "detached"}）。只读：直接读这个目录里的文件（含未提交改动），不要改文件、不要 checkout、不要提交。`;
}

/** 从 Meegle 需求「开始开发」来的：新分支必须合需求分支规范，已有的必须是这条需求的 worktree */
function checkMeegleTarget(id: string | null, w: Workspace): void {
  if (!id) return;
  if (w.exists) {
    if (meegleIdOf(w.branch) !== id)
      throw new Error(
        `${w.path} 不是需求 ${id} 的 worktree；没有就用 newWorktree 新开`,
      );
    return;
  }
  if (!kickstartBranchRe(id).test(w.branch ?? ""))
    throw new Error(`分支名 ${w.branch} 不合规范：要 ${branchRule(id)}`);
}

/** 阻塞项固定带的选项；与 protocol 的 HOLD_OPTION 同值（agentd 运行时引不到 protocol 的值，测试里校验两边一致） */
export const HOLD_OPTION = "先什么都不做，我来指示你先做什么";

/** 阻塞项：标上 blocking，末尾固定补一个「先什么都不做，我来指示」 */
export function normalizeBlockers(
  raw: { question: string; options?: string[] }[] | undefined,
): OpenQuestion[] {
  return normalizeOpenQuestions(raw).map((q) => ({
    question: q.question,
    options: [...q.options.filter((o) => o !== HOLD_OPTION), HOLD_OPTION],
    blocking: true,
  }));
}

/** 去掉空问题、空选项和重复选项；兼容只传字符串的老写法 */
export function normalizeOpenQuestions(
  raw: (string | { question: string; options?: string[] })[] | undefined,
): OpenQuestion[] {
  return (raw ?? [])
    .map((q) =>
      typeof q === "string"
        ? { question: q, options: [] }
        : { question: q.question, options: q.options ?? [] },
    )
    .map((q) => ({
      question: q.question.trim(),
      options: [...new Set(q.options.map((o) => o.trim()).filter(Boolean))],
    }))
    .filter((q) => q.question);
}

export async function proposeDev(
  ctx: AgentToolContext,
  args: {
    worktree?: string;
    newWorktree?: { repo: string; branch: string };
    plan: string;
    question: string;
    context: string;
    openQuestions?: (string | { question: string; options?: string[] })[];
    blockers?: { question: string; options?: string[] }[];
    notify?: boolean;
  },
): Promise<string> {
  if (!args.worktree === !args.newWorktree)
    throw new Error("worktree（已有的）和 newWorktree（新开的）二选一");
  let workspace: Workspace;
  if (args.worktree) {
    const w = await findWorktree(ctx.repos, args.worktree, ctx.git);
    if (!w)
      throw new Error(
        `${args.worktree} 不是已知仓库的 worktree，先用 list_worktrees 看清单`,
      );
    if (w.main)
      throw new Error(
        `${w.path} 是主仓工作区，不在这里开发；选一个需求 worktree，或用 newWorktree 新开`,
      );
    workspace = toWorkspace(w);
  } else {
    const n = args.newWorktree!;
    const repoPath = findRepo(ctx.repos, n.repo);
    if (!repoPath)
      throw new Error(`仓库 ${n.repo} 不在 config.yaml 的 repos 里`);
    if (!validBranch(n.branch)) throw new Error(`分支名不合法：${n.branch}`);
    const all = await listWorktrees(ctx.repos, ctx.git);
    const same = all.find(
      (w) => w.repoPath === repoPath && w.branch === n.branch,
    );
    if (same)
      throw new Error(
        `${n.branch} 已经有 worktree（${same.path}），用 worktree 参数`,
      );
    workspace = {
      path: newWorktreePath(repoPath, n.branch, all),
      repo: basename(repoPath),
      repoPath,
      branch: n.branch,
      exists: false,
    };
  }
  checkMeegleTarget(meegleIdOfKey(ctx.task.objectKey), workspace);
  const t = replyTargetOf(ctx.task);
  const d = ctx.ledger.createDecision({
    taskId: ctx.task.id,
    question: args.question,
    context: args.context,
    suggestion: args.plan,
    replyTarget: t,
    workspace,
    // 阻塞项排在最前；有阻塞项时卡片上不能确认开发，先解决阻塞
    openQuestions: [
      ...normalizeBlockers(args.blockers),
      ...normalizeOpenQuestions(args.openQuestions),
    ],
  });
  supersedeOlder(ctx.ledger, d);
  if (ctx.task.objectKey && workspace.exists)
    ctx.ledger.bindWorktree(ctx.task.objectKey, workspace.path);
  if (args.notify !== false && ctx.slack && ctx.me) {
    const lines = [
      `🛠 待你确认开发位置：${args.question}`,
      `在 ${workspace.path}（${workspace.exists ? "已有" : "新开"}，分支 ${workspace.branch ?? "detached"}）`,
    ];
    for (const q of d.openQuestions)
      lines.push(
        `${q.blocking ? "卡住了，先定怎么解决" : "还要你定"}：${q.question}${q.options.length ? `（${q.options.join(" / ")}）` : ""}`,
      );
    if (t?.permalink) lines.push(`原消息：${t.permalink}`);
    // 走插件发要好几秒，不让 agent 干等
    void ctx.slack
      .postMessage({ channel: ctx.me, text: lines.join("\n") })
      .catch((e: unknown) =>
        console.error(
          `[agentd] 给你的 Slack 提醒没发出去：${e instanceof Error ? e.message : String(e)}`,
        ),
      );
  }
  if (d.openQuestions.some((q) => q.blocking))
    return `已把阻塞项交给用户（${d.id}）。现在结束本轮，不要改任何文件；用户会告诉你怎么解决阻塞，或直接给你指示，照做后再重新 propose_dev。`;
  return `已交给用户确认开发位置（${d.id}）。现在结束本轮，不要改任何文件；用户确认后会在 ${workspace.path} 另起任务开发。`;
}
