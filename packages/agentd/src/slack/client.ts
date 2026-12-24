// 最小的 Slack Web API 客户端（用户 token）。接口契约见 docs.slack.dev/reference/methods/<method>.md
export class SlackError extends Error {
  constructor(
    public code: string,
    public retryAfter: number | null = null,
  ) {
    super(`Slack 接口出错：${code}`);
  }
}

export interface SlackMessage {
  channel: string;
  channelName: string;
  isDm: boolean;
  ts: string;
  /** 所在线程的根消息 ts；不在线程里时为 null */
  threadTs: string | null;
  userId: string;
  userName: string;
  text: string;
  permalink: string;
  isBot: boolean;
}

/** 消息里的附件（图片、文件） */
export interface SlackFile {
  id: string;
  name: string;
  mimetype: string;
}

/** 只发了附件没打字的消息，在上下文里显示成这样，免得 agent 当成空消息 */
export function filesNote(files: unknown): string {
  const n = Array.isArray(files) ? files.length : 0;
  return n ? `[发了 ${n} 个附件]` : "";
}

export interface HistoryMessage {
  userId: string;
  text: string;
  ts: string;
  threadTs: string | null;
}

/** 会话是什么：一对一私信、群私信，还是频道（公开/私有） */
export interface ConversationInfo {
  kind: "im" | "mpim" | "channel";
  name: string;
}

type Json = Record<string, unknown>;

/** agentd 用到的 Slack 能力；App token（SlackClient）与 slackctl（SlackctlClient）各实现一份 */
export interface SlackApi {
  authTest(): Promise<{ userId: string; team: string }>;
  searchMessages(query: string, count?: number): Promise<SlackMessage[]>;
  postMessage(o: {
    channel: string;
    text: string;
    threadTs?: string | null;
  }): Promise<{ channel: string; ts: string }>;
  replies(
    channel: string,
    ts: string,
    limit?: number,
  ): Promise<{ userId: string; text: string; ts: string }[]>;
  permalink(channel: string, ts: string): Promise<string | null>;
  /** 会话最近的顶层消息，新的在前 */
  history(channel: string, limit?: number): Promise<HistoryMessage[]>;
  /** 用户显示名（取不到返回 null） */
  userName?(userId: string): Promise<string | null>;
  /** 发件人是不是应用/机器人账号（查不到按真人算） */
  isBotUser?(userId: string): Promise<boolean>;
  /** 某条消息带的附件 */
  messageFiles?(channel: string, ts: string): Promise<SlackFile[]>;
  /** 把附件下载到本地路径 */
  downloadFile?(file: SlackFile, dest: string): Promise<void>;
  /** 会话类型；查不到返回 null（调用方按消息自带的标记兜底） */
  conversationInfo?(channel: string): Promise<ConversationInfo | null>;
}

export class SlackClient implements SlackApi {
  constructor(
    private token: string,
    private fetchImpl: typeof fetch = fetch,
  ) {}

  private async call(
    method: string,
    params: Record<string, string | undefined>,
  ): Promise<Json> {
    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(params))
      if (v !== undefined) body.set(k, v);
    const res = await this.fetchImpl(`https://slack.com/api/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.token}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: body.toString(),
    });
    if (res.status === 429)
      throw new SlackError(
        "ratelimited",
        Number(res.headers.get("retry-after") ?? "60"),
      );
    const data = (await res.json()) as Json;
    if (!data.ok)
      throw new SlackError(String(data.error ?? `HTTP ${res.status}`));
    return data;
  }

  async authTest(): Promise<{ userId: string; team: string }> {
    const d = await this.call("auth.test", {});
    return { userId: String(d.user_id), team: String(d.team) };
  }

  async searchMessages(query: string, count = 50): Promise<SlackMessage[]> {
    const d = await this.call("search.messages", {
      query,
      count: String(count),
      sort: "timestamp",
      sort_dir: "desc",
    });
    const matches = ((d.messages as Json | undefined)?.matches ?? []) as Json[];
    return matches.map((m) => {
      const ch = (m.channel ?? {}) as Json;
      const permalink = String(m.permalink ?? "");
      const fromLink = permalink.match(/[?&]thread_ts=([\d.]+)/)?.[1] ?? null;
      const threadTs = (m.thread_ts as string | undefined) ?? fromLink;
      return {
        channel: String(ch.id ?? ""),
        channelName: String(ch.name ?? ""),
        isDm: Boolean(ch.is_im || ch.is_mpim),
        ts: String(m.ts),
        threadTs: threadTs && threadTs !== m.ts ? threadTs : null,
        userId: String(m.user ?? ""),
        userName: String(m.username ?? ""),
        text: String(m.text ?? ""),
        permalink,
        isBot: Boolean(m.bot_id) || m.subtype === "bot_message",
      };
    });
  }

  async postMessage(o: {
    channel: string;
    text: string;
    threadTs?: string | null;
  }): Promise<{ channel: string; ts: string }> {
    const d = await this.call("chat.postMessage", {
      channel: o.channel,
      text: o.text,
      thread_ts: o.threadTs ?? undefined,
    });
    return { channel: String(d.channel), ts: String(d.ts) };
  }

  /** 线程上下文（最多 limit 条） */
  async replies(
    channel: string,
    ts: string,
    limit = 30,
  ): Promise<{ userId: string; text: string; ts: string }[]> {
    const d = await this.call("conversations.replies", {
      channel,
      ts,
      limit: String(limit),
    });
    return ((d.messages ?? []) as Json[]).map((m) => ({
      userId: String(m.user ?? ""),
      text: String(m.text ?? "") || filesNote(m.files),
      ts: String(m.ts),
    }));
  }

  async history(channel: string, limit = 20): Promise<HistoryMessage[]> {
    const d = await this.call("conversations.history", {
      channel,
      limit: String(limit),
    });
    return ((d.messages ?? []) as Json[]).map((m) => {
      const thread = (m.thread_ts as string | undefined) ?? null;
      return {
        userId: String(m.user ?? ""),
        text: String(m.text ?? "") || filesNote(m.files),
        ts: String(m.ts),
        threadTs: thread && thread !== m.ts ? thread : null,
      };
    });
  }

  private conversations = new Map<string, ConversationInfo>();

  async conversationInfo(channel: string): Promise<ConversationInfo | null> {
    const hit = this.conversations.get(channel);
    if (hit) return hit;
    try {
      const d = await this.call("conversations.info", { channel });
      const ch = (d.channel ?? {}) as Json;
      const info: ConversationInfo = {
        kind: ch.is_im ? "im" : ch.is_mpim ? "mpim" : "channel",
        name: String(ch.name ?? ""),
      };
      this.conversations.set(channel, info);
      return info;
    } catch {
      return null;
    }
  }

  private bots = new Map<string, boolean>();

  async isBotUser(userId: string): Promise<boolean> {
    if (!userId) return false;
    const known = this.bots.get(userId);
    if (known !== undefined) return known;
    const d = await this.call("users.info", { user: userId });
    const bot = Boolean(((d.user ?? {}) as Json).is_bot);
    this.bots.set(userId, bot);
    return bot;
  }

  async permalink(channel: string, ts: string): Promise<string | null> {
    try {
      const d = await this.call("chat.getPermalink", {
        channel,
        message_ts: ts,
      });
      return String(d.permalink);
    } catch {
      return null;
    }
  }
}
