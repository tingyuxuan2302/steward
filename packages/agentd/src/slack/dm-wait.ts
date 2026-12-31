// agent 在会话里用 Slack 插件（或别的 MCP）亲自发了私信：记成「等对方回复」，对方一回就接着这个会话继续。
// 插件发给别人的只认私信（D 开头的频道）；回来源会话（插件或 reply_slack）和决定卡片「发送」回到的频道线程由 watchReplies 登记，poller 会去读那个线程。
import type { Task } from "@personal-agent/protocol";
import type { Ledger } from "../ledger/ledger.js";

/** 发消息类工具：mcp__plugin_slack_slack__slack_send_message 之类 */
export const SEND_TOOL = /^mcp__.*slack.*__slack_send_message$/;

export interface SentDm {
  channel: string;
  ts: string;
  /** 发在私信线程里时的线程 ts；顶层为 null */
  threadTs: string | null;
}

/** 工具返回：字符串、{content:[{type:'text',text}]}、或直接是内容块数组，里面是 JSON 文本 */
function payloadOf(output: unknown): Record<string, unknown> | null {
  const texts: string[] = [];
  const collect = (v: unknown): void => {
    if (typeof v === "string") texts.push(v);
    else if (Array.isArray(v)) v.forEach(collect);
    else if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      if (typeof o.text === "string") texts.push(o.text);
      else if ("content" in o) collect(o.content);
      else texts.push(JSON.stringify(o));
    }
  };
  collect(output);
  for (const t of texts) {
    try {
      const j = JSON.parse(t) as unknown;
      if (j && typeof j === "object") return j as Record<string, unknown>;
    } catch {
      // 不是 JSON，看下一段
    }
  }
  return null;
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** 这次工具调用是不是发出了一条 Slack 消息（私信或频道）；是就返回发到哪 */
export function sentMessage(
  tool: string,
  input: unknown,
  output: unknown,
): SentDm | null {
  if (!SEND_TOOL.test(tool)) return null;
  const p = payloadOf(output);
  const ctx = (p?.message_context ?? p) as Record<string, unknown> | null;
  const link = str(p?.message_link);
  const fromLink = link?.match(/\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/);
  const channel =
    str(ctx?.channel_id) ?? str(ctx?.channel) ?? fromLink?.[1] ?? null;
  const ts =
    str(ctx?.message_ts) ??
    str(ctx?.ts) ??
    (fromLink ? `${fromLink[2]}.${fromLink[3]}` : null);
  if (!channel || !ts) return null;
  const threadTs = str((input as Record<string, unknown> | null)?.thread_ts);
  return { channel, ts, threadTs };
}

/** 同上，只认私信 */
export function sentDm(
  tool: string,
  input: unknown,
  output: unknown,
): SentDm | null {
  const sent = sentMessage(tool, input, output);
  return sent?.channel.startsWith("D") ? sent : null;
}

/** 等待挂在哪个会话上（与 router 的 slackObjectKey 一致：私信顶层整个私信算一个，线程按线程） */
export function dmWaitKey(d: Pick<SentDm, "channel" | "threadTs">): string {
  return d.threadTs ? `slack:${d.channel}:${d.threadTs}` : `slack:${d.channel}`;
}

/**
 * 等待要登记的全部 key：发在线程里就只认这个线程；发在私信顶层时，
 * 对方可能直接在私信里回，也可能点进这条消息的线程回，两处都要认。
 */
export function dmWaitKeys(d: Pick<SentDm, "channel" | "ts" | "threadTs">): string[] {
  return d.threadTs
    ? [dmWaitKey(d)]
    : [dmWaitKey(d), `slack:${d.channel}:${d.ts}`];
}

/** 频道（公开 / 私有）里某条消息的线程：slack:<频道>:<线程 ts> */
export const CHANNEL_THREAD = /^slack:([CG][A-Z0-9]+):(\d+\.\d+)$/;

/**
 * agentd 替这个任务在 Slack 会话里发了话：登记等回复，对方回了就续这个任务。
 * 任务自己的来源会话是私信时不用登记（收得到，按 objectKey 就能续上）；
 * 是频道线程时也要登记：对方不 @ 我的回复搜索和实时监听都收不到，得靠 poller 按登记去读线程。
 */
export function watchReplies(
  ledger: Pick<Ledger, "addReplyWait">,
  task: Pick<Task, "id" | "objectKey">,
  sent: Pick<SentDm, "channel" | "ts" | "threadTs">,
): void {
  for (const key of dmWaitKeys(sent))
    if (task.objectKey !== key || CHANNEL_THREAD.test(key))
      ledger.addReplyWait(key, task.id, sent.ts);
}
