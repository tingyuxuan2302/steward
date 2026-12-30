// 每个 tick：读钥匙串 token → 认证（缓存）→ 搜新消息 → 按剧本生成任务。错误只进状态，不抛出。
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type {
  AgentState,
  SlackInboxItem,
  Task,
  WokenBy,
} from "@personal-agent/protocol";
import {
  resolveByOwnReplies,
  supersedeForNewTurn,
  type OwnMessage,
} from "../decisions.js";
import type { Ledger } from "../ledger/ledger.js";
import type { Paths } from "../paths.js";
import { loadPlaybooks, type Playbook } from "../playbooks.js";
import { findSlackPlaybook, routeSlack, slackObjectKey } from "../router.js";
import { SlackSource } from "../sources/slack.js";
import {
  SlackClient,
  SlackError,
  type SlackApi,
  type SlackMessage,
} from "./client.js";
import { CHANNEL_THREAD } from "./dm-wait.js";
import { SLACKCTL_LOGIN } from "./listener.js";
import { readSlackToken } from "./token.js";

export interface SlackPollerDeps {
  ledger: Ledger;
  paths: Paths;
  defaultCwd: string;
  enqueue: (t: Task) => void;
  readToken?: () => Promise<string | null>;
  makeClient?: (token: string) => SlackApi;
  makeSource?: (
    client: SlackApi,
    me: string,
  ) => { poll(): Promise<SlackMessage[]> };
  /** 自定义连接方式（如 slackctl）；返回 null 表示未配置。key 变化时重新认证 */
  connect?: () => Promise<{
    key: string;
    label: string;
    client: SlackApi;
  } | null>;
  /**
   * 同一会话的消息攒多久再处理：最后一条之后静默这么久才生成任务（默认 0，立即）。
   * 同一会话还有任务在排队或在跑时也先攒着，等它结束后把攒下的几条合成一个任务。
   */
  debounceMs?: number;
}

interface Pending {
  msgs: SlackMessage[];
  /** 第一条攒进来的时间 */
  first: number;
  last: number;
  /** 到点了但剧本读不到，先留着 */
  held?: boolean;
}

/** 攒着的消息存在这个游标里：事件表已经记过它们，进程没了不会再收到第二次 */
const PENDING_CURSOR = "slack.pending";

/** 收件箱里正文最多显示这么长 */
const INBOX_TEXT_MAX = 200;

/** 上一轮停在这些状态的任务，同一会话再来消息时接着它的会话做 */
const RESUMABLE = new Set<Task["status"]>([
  "waiting_decision",
  "waiting_reply",
  "waiting_you",
  "done",
]);
/** 私信顶层会话：上一轮结束超过这么久就另起任务（线程是同一件事，多久都接着做） */
const RESUME_WITHIN_MS = 24 * 60 * 60 * 1000;

/** 私信（含群私信）顶层会话：slack:<channel>，没有线程 ts */
const DM_TOP = /^slack:[A-Z0-9]+$/;

/** 只发了附件的消息从会话里拉下来时正文是这个占位，附件说明拼进来时替换掉它 */
const FILES_PLACEHOLDER = /^\[发了 \d+ 个附件\]$/;

/** Slack ts（秒.微秒）按时间比大小：整数位一样长时按字符串比，不转成浮点数（微秒位会丢精度） */
export function tsAfter(a: string, b: string): boolean {
  const [ai, af = ""] = a.split(".");
  const [bi, bf = ""] = b.split(".");
  if (ai.length !== bi.length) return ai.length > bi.length;
  if (ai !== bi) return ai > bi;
  return af.padEnd(6, "0") > bf.padEnd(6, "0");
}

export class SlackPoller {
  private current: AgentState["slack"] = { status: "off", detail: null };
  private conn: {
    key: string;
    label: string;
    client: SlackApi;
    me: string;
    team: string;
  } | null = null;
  private backoffUntil = 0;
  /** 按会话攒着、还没生成任务的消息 */
  private pending = new Map<string, Pending>();
  now: () => number = Date.now;

  constructor(private deps: SlackPollerDeps) {
    try {
      const saved = JSON.parse(deps.ledger.getCursor(PENDING_CURSOR) ?? "[]");
      this.pending = new Map(saved as [string, Pending][]);
    } catch {
      // 存坏了就从空的开始，不影响收新消息
    }
  }

  private savePending(): void {
    this.deps.ledger.setCursor(
      PENDING_CURSOR,
      JSON.stringify([...this.pending]),
    );
  }

  /** 没处理成的放回去；这期间同一会话又来了新消息就并在一起 */
  private putBack(key: string, p: Pending): void {
    const newer = this.pending.get(key);
    const msgs = [...p.msgs];
    for (const m of newer?.msgs ?? [])
      if (!msgs.some((x) => x.ts === m.ts)) msgs.push(m);
    this.pending.set(key, { ...p, msgs, last: newer?.last ?? p.last });
    this.savePending();
  }

  status(): AgentState["slack"] {
    return this.current;
  }

  /** 当前可用的连接（给 agent 工具和回答决定用） */
  connection(): { client: SlackApi; me: string } | null {
    return this.conn;
  }

  async tick(): Promise<void> {
    if (this.now() < this.backoffUntil) return;
    const { ledger, paths } = this.deps;
    try {
      const target = await (
        this.deps.connect ?? (() => this.defaultConnect())
      )();
      if (!target) {
        this.conn = null;
        this.current = {
          status: "off",
          detail:
            "未配置 Slack：运行 agentd slack login，或安装 slackctl 并 slackctl auth import-desktop",
        };
        return;
      }
      this.targetKey = target.key;
      if (!this.conn || this.conn.key !== target.key) {
        const who = await target.client.authTest();
        this.conn = {
          key: target.key,
          label: target.label,
          client: target.client,
          me: who.userId,
          team: who.team,
        };
      }
      const { client, me } = this.conn;
      const source = (
        this.deps.makeSource ??
        ((c, m) => new SlackSource({ client: c, ledger, me: m }))
      )(client, me);
      await this.route(await source.poll());
      await this.route(await this.watchThreads());
      await this.checkOwnReplies();
      await this.readPlaybooks();
      this.markOk();
    } catch (e) {
      this.markError(e);
    }
  }

  private playbookErrors: string[] = [];
  /** 当前的 error 是剧本的问题，不是连接的问题 */
  private playbookAlert = false;

  private async readPlaybooks() {
    const { playbooks, errors } = await loadPlaybooks(
      join(this.deps.paths.root, "playbooks"),
    );
    this.playbookErrors = errors;
    return playbooks;
  }

  /** 这一轮连的后端 key：认证失败时 conn 还没建起来，靠它判断该提示哪种登录 */
  private targetKey: string | null = null;

  private markOk(): void {
    if (!this.conn) return;
    const base = this.conn.label
      ? `${this.conn.label} · ${this.conn.team}`
      : this.conn.team;
    const held = [...this.pending.values()].filter((p) => p.held).length;
    // 客户端只在 error 时才提示，剧本的问题也得算 error，不然消息没人处理却看着一切正常
    const problems = [
      ...(this.playbookErrors.length
        ? [`剧本有误：${this.playbookErrors.join("；")}`]
        : held
          ? ["没有可用的剧本"]
          : []),
      ...(held ? [`${held} 个会话的消息先留着，剧本恢复后自动处理`] : []),
    ];
    this.playbookAlert = problems.length > 0;
    this.current = problems.length
      ? { status: "error", detail: problems.join("；") }
      : { status: "ok", detail: base };
  }

  private markError(e: unknown): void {
    this.playbookAlert = false;
    {
      if (e instanceof SlackError && e.retryAfter)
        this.backoffUntil = this.now() + e.retryAfter * 1000;
      const authLost =
        e instanceof SlackError &&
        (e.code === "invalid_auth" ||
          e.code === "token_revoked" ||
          e.code === "not_authed");
      // 登录失效时给出重新登录的命令：slackctl 后端从桌面端重新导入，自建 app 重新走 agentd slack login
      const login = authLost
        ? this.targetKey === "slackctl"
          ? SLACKCTL_LOGIN
          : "agentd slack login"
        : undefined;
      if (authLost) this.conn = null;
      this.current = {
        status: "error",
        detail: e instanceof Error ? e.message : String(e),
        ...(login ? { login } : {}),
      };
    }
  }

  /** 当前连接用的后端 key（slackctl / app:…） */
  backendKey(): string | null {
    return this.conn?.key ?? null;
  }

  /** 外部报告的错误（如实时监听断开）；login 为登录失效时要跑的命令 */
  reportError(detail: string, login?: string): void {
    this.playbookAlert = false;
    this.current = { status: "error", detail, ...(login ? { login } : {}) };
  }

  private async defaultConnect(): Promise<{
    key: string;
    label: string;
    client: SlackApi;
  } | null> {
    const token = await (this.deps.readToken ?? readSlackToken)();
    if (!token) return null;
    return {
      key: `app:${token}`,
      label: "",
      client: (this.deps.makeClient ?? ((t) => new SlackClient(t)))(token),
    };
  }

  /**
   * 收到的消息（实时监听、搜索两条路）只当「这个会话有动静」的线索：
   * 会话类型按会话列表判定，不信消息自带的标记（两条路标得不一样，群私信尤其容易判错）；
   * 私信 / 群私信再按这个会话自己的读取进度把新消息拉全。然后滤掉机器人、补全名字与链接，按会话攒起来，到点的生成任务。
   */
  private async route(hints: SlackMessage[]): Promise<void> {
    if (!this.conn) return;
    const { client, me } = this.conn;
    const groups = new Map<string, SlackMessage[]>();
    for (const raw of hints) {
      const m = await this.normalize(raw);
      const key = slackObjectKey(m);
      groups.set(key, [...(groups.get(key) ?? []), m]);
    }
    for (const [key, list] of groups) {
      const msgs = list[0].isDm ? await this.pull(key, list) : list;
      for (const raw of msgs) {
        const m = { ...raw };
        if (!m.userId || m.userId === me) continue;
        // 只解读真人发的：应用账号（日历、Meegle 等）的私信不生成任务
        if (
          m.isBot ||
          (client.isBotUser &&
            (await client.isBotUser(m.userId).catch(() => false)))
        )
          continue;
        // 从别的会话挪过来的旧消息：那边已经处理过了
        if (this.deps.ledger.slackSeenInOtherChannel(m.channel, m.ts, m.userId))
          continue;
        if (client.userName) {
          const name = await client.userName(m.userId).catch(() => null);
          if (name) m.userName = name;
        }
        if (!m.permalink)
          m.permalink =
            (await client.permalink(m.channel, m.ts).catch(() => null)) ?? "";
        if (!m.channelName && m.isDm) m.channelName = m.userName;
        const files = await this.fetchFiles(m);
        if (files)
          m.text =
            m.text && !FILES_PLACEHOLDER.test(m.text)
              ? `${m.text}\n\n${files}`
              : files;
        const p = this.pending.get(key) ?? {
          msgs: [],
          first: this.now(),
          last: 0,
        };
        if (!p.msgs.some((x) => x.ts === m.ts)) p.msgs.push(m);
        p.msgs.sort((x, y) =>
          tsAfter(x.ts, y.ts) ? 1 : x.ts === y.ts ? 0 : -1,
        );
        p.last = this.now();
        this.pending.set(key, p);
        this.savePending();
      }
    }
    await this.flushDue();
  }

  /** 会话类型以会话列表为准：群私信算私信（整个群是一个会话），频道里每条顶层消息才各算一个 */
  private async normalize(raw: SlackMessage): Promise<SlackMessage> {
    const info = await this.conn?.client
      .conversationInfo?.(raw.channel)
      .catch(() => null);
    if (!info) return { ...raw };
    const named = info.kind === "mpim" && !info.name.startsWith("mpdm-");
    return {
      ...raw,
      isDm: info.kind !== "channel",
      channelName: named ? info.name : raw.channelName,
    };
  }

  /**
   * 频道线程里在等别人回话的：搜索只搜私信和 @我，对方在线程里直接回、不 @ 我就收不到，这里主动把线程读一遍。
   * 盯的是「等待回复」任务自己的线程，和 reply_slack / 决定卡片「发送」发过话、挂着等待的线程。
   * 第一次读从我在线程里最后发的那条（没有就按挂等待 / 任务停下的时间）往后算，之后按读取进度；
   * 收到的记进事件表，和搜索互相去重。
   */
  private async watchThreads(): Promise<SlackMessage[]> {
    if (!this.conn) return [];
    const { client, me } = this.conn;
    const { ledger } = this.deps;
    const stopTs = (t: Task) =>
      (Date.parse(t.finishedAt ?? t.createdAt) / 1000).toFixed(6);
    // fallback：没读过时的起点；askedAfter：只有我在这之后亲自在线程里发过言才算在等（见下）
    const floors = new Map<
      string,
      { fallback: string; askedAfter: string | null; sentTs?: string }
    >();
    // 停在「待你决定」、而你没回卡片、自己去线程里追问了别人：对方的回答要并回这个任务重新提方案。
    // 只认停下后你亲自发过言的线程，免得所有待决定的频道线程都被当成在等回话
    for (const t of ledger.listTasks({ status: ["waiting_decision"] }))
      if (
        t.objectKey &&
        t.sessionId &&
        t.source === "slack" &&
        CHANNEL_THREAD.test(t.objectKey) &&
        this.now() - Date.parse(t.finishedAt ?? t.createdAt) <= RESUME_WITHIN_MS
      )
        floors.set(t.objectKey, { fallback: stopTs(t), askedAfter: stopTs(t) });
    for (const t of ledger.listTasks({ status: ["waiting_reply"] }))
      if (t.objectKey && t.sessionId && CHANNEL_THREAD.test(t.objectKey))
        floors.set(t.objectKey, { fallback: stopTs(t), askedAfter: null });
    for (const key of ledger.replyWaitKeys()) {
      if (!CHANNEL_THREAD.test(key)) continue;
      const w = ledger.replyWaitFor(key);
      if (w) floors.set(key, {
          fallback: w.sentTs,
          askedAfter: null,
          sentTs: w.sentTs,
        });
    }
    const out: SlackMessage[] = [];
    for (const [key, { fallback, askedAfter, sentTs }] of floors) {
      const [, channel, threadTs] = key.match(CHANNEL_THREAD)!;
      const list = await client
        .replies(channel, threadTs, 100)
        .catch(() => null);
      if (!list) continue;
      const mine = list
        .filter((r) => r.userId === me && !ledger.isOwnPost(channel, r.ts))
        .map((r) => r.ts);
      const lastMine = mine.length
        ? mine.reduce((a, b) => (tsAfter(b, a) ? b : a))
        : null;
      // 待决定的任务：停下后我还没亲自在线程里说过话，就不算在等谁
      if (askedAfter && !(lastMine && tsAfter(lastMine, askedAfter))) continue;
      const cursorKey = `slack.watch:${key}`;
      let floor = ledger.getCursor(cursorKey);
      if (askedAfter) {
        // 从我这次追问开始算；以前等回复留下的读取进度早于它的不作数
        if (floor === null || tsAfter(lastMine!, floor)) floor = lastMine!;
      } else if (floor === null) {
        const all = list.filter((r) => r.userId === me).map((r) => r.ts);
        floor = all.length
          ? all.reduce((a, b) => (tsAfter(b, a) ? b : a))
          : fallback;
      } else if (sentTs && tsAfter(sentTs, floor)) {
        // 以前盯过、停了一阵又重新登记的线程：发话之前的旧消息不算回复
        floor = sentTs;
      }
      let latest = floor;
      for (const r of list) {
        if (!tsAfter(r.ts, floor)) continue;
        if (tsAfter(r.ts, latest)) latest = r.ts;
        if (r.userId === me || r.ts === threadTs) continue;
        const m: SlackMessage = {
          channel,
          channelName: "",
          isDm: false,
          ts: r.ts,
          threadTs,
          userId: r.userId,
          userName: "",
          text: r.text,
          permalink: "",
          isBot: false,
        };
        if (ledger.recordEvent("slack", `${channel}:${r.ts}`, m)) out.push(m);
      }
      ledger.setCursor(cursorKey, latest);
    }
    return out;
  }

  /**
   * 私信 / 群私信：从这个会话的读取进度往后，把新消息从会话里拉全。
   * 线索可能缺条（搜索有索引延迟、实时监听会断），也可能字段不全；拉下来的和线索按 ts 合并，线索里有的以线索为准。
   * 第一次见到的会话从最早那条线索开始，不往前翻旧消息。拉不到就只用线索。
   */
  private async pull(
    key: string,
    hints: SlackMessage[],
  ): Promise<SlackMessage[]> {
    const { client } = this.conn!;
    const { ledger } = this.deps;
    const h = hints[0];
    const cursorKey = `slack.conv:${key}`;
    const cursor = ledger.getCursor(cursorKey);
    const earliest = hints.reduce(
      (a, x) => (tsAfter(a, x.ts) ? x.ts : a),
      h.ts,
    );
    const fresh = (ts: string) =>
      cursor !== null ? tsAfter(ts, cursor) : !tsAfter(earliest, ts);
    const fetched = await (
      h.threadTs
        ? client.replies(h.channel, h.threadTs, 50)
        : client
            .history(h.channel, 30)
            .then((l) => l.filter((r) => !r.threadTs))
    ).catch(() => []);
    const byTs = new Map<string, SlackMessage>();
    for (const r of fetched)
      byTs.set(r.ts, {
        ...h,
        ts: r.ts,
        userId: r.userId,
        userName: "",
        text: r.text,
        permalink: "",
        isBot: false,
      });
    for (const x of hints) byTs.set(x.ts, x);
    const out = [...byTs.values()]
      .filter((x) => fresh(x.ts))
      .sort((x, y) => (tsAfter(x.ts, y.ts) ? 1 : -1));
    if (out.length) {
      ledger.setCursor(cursorKey, out[out.length - 1].ts);
      // 记进事件表：搜索稍后再搜到同一条时认得出处理过
      for (const x of out)
        ledger.recordEvent("slack", `${x.channel}:${x.ts}`, x);
    }
    return out;
  }

  /**
   * 消息带的图片/文件下载到本地，返回拼进正文的说明（没附件返回空串）。
   * 只发截图不打字的消息正文是空的，不带上附件 agent 会当成空消息直接略过。
   */
  private async fetchFiles(m: SlackMessage): Promise<string> {
    const client = this.conn?.client;
    if (!client?.messageFiles) return "";
    const files = await client.messageFiles(m.channel, m.ts).catch(() => []);
    if (!files.length) return "";
    const dir = join(this.deps.paths.attachments, `slack-${m.channel}-${m.ts}`);
    const lines: string[] = [];
    for (const [i, f] of files.entries()) {
      const dest = join(dir, `${i + 1}-${f.name.replace(/[/\\]/g, "_")}`);
      const ok = client.downloadFile
        ? await mkdir(dir, { recursive: true })
            .then(() => client.downloadFile!(f, dest))
            .then(() => true)
            .catch(() => false)
        : false;
      lines.push(
        ok
          ? `- ${f.name}（${f.mimetype || "文件"}）：${dest}`
          : `- ${f.name}（${f.mimetype || "文件"}，没下载下来）`,
      );
    }
    return `[附件 ${files.length} 个，图片用 Read 打开本地路径查看]\n${lines.join("\n")}`;
  }

  /** 收到了还没生成任务的会话：App 收到就能在「待你处理」里看到，不用等攒够或上一条处理完 */
  inbox(): SlackInboxItem[] {
    const wait = this.deps.debounceMs ?? 0;
    return [...this.pending].map(([key, p]) => {
      const last = p.msgs[p.msgs.length - 1];
      const text = p.msgs.map((x) => x.text).join("\n");
      const blocker = this.deps.ledger.hasActiveTask(key)
        ? this.deps.ledger.activeTaskFor(key)
        : this.waitBusy(key)
          ? this.deps.ledger.replyWaitFor(key)!.task
          : null;
      return {
        key,
        from: last.userName,
        channelName: last.channelName,
        isDm: last.isDm,
        text:
          text.length > INBOX_TEXT_MAX
            ? `${text.slice(0, INBOX_TEXT_MAX)}…`
            : text,
        count: p.msgs.length,
        permalink: last.permalink,
        receivedAt: new Date(p.first).toISOString(),
        startsAt: blocker ? null : new Date(p.last + wait).toISOString(),
        blockedBy: blocker?.id ?? null,
        ...(p.held ? { held: true } : {}),
      };
    });
  }

  /** 静默够久、且同会话没有任务在排队或在跑的，合成一个任务。all=true 时不管等待（关机前用） */
  async flushDue(all = false): Promise<number> {
    if (!this.conn || !this.pending.size) return 0;
    const wait = this.deps.debounceMs ?? 0;
    const due = [...this.pending].filter(
      ([key, p]) =>
        all ||
        (this.now() - p.last >= wait &&
          !this.deps.ledger.hasActiveTask(key) &&
          !this.waitBusy(key)),
    );
    if (!due.length) return 0;
    const playbooks = await this.readPlaybooks();
    let n = 0;
    for (const [key, p] of due) {
      // 读剧本、处理前面几个会话时，另一次 flush 可能已经拿走了这个会话
      if (this.pending.get(key) !== p) continue;
      this.pending.delete(key);
      try {
        if (await this.flushOne(key, p, playbooks)) n++;
        this.savePending();
      } catch (e) {
        // 没处理成也不能丢：放回去，隔一个静默期再试
        console.log(
          `[agentd] Slack 消息没处理成，稍后再试 ${key}：${e instanceof Error ? e.message : String(e)}`,
        );
        this.putBack(key, { ...p, last: this.now() });
      }
    }
    // 只更新剧本这部分状态，不盖掉连接出错
    if (this.current.status === "ok" || this.playbookAlert) this.markOk();
    return n;
  }

  /** 把一个会话攒下的消息变成任务；返回有没有任务要跑 */
  private async flushOne(
    key: string,
    p: Pending,
    playbooks: Playbook[],
  ): Promise<boolean> {
    const first = p.msgs[0];
    const last = p.msgs[p.msgs.length - 1];
    // 以最后一条为准（链接、回复目标），正文是这几条按时间拼起来；上下文只取第一条之前的，免得重复
    const merged: SlackMessage =
      p.msgs.length === 1
        ? last
        : { ...last, text: p.msgs.map((x) => x.text).join("\n") };
    // 别的会话里亲自给对方发过私信、在等回复：回到那个会话里接着做
    // 等待挂在任务自己的来源线程上时不走这里：它只是让 watchThreads 继续读这个线程，
    // 续跑按下面「同一会话」处理（旧卡片作废），等待留着，对方接着回还收得到
    const wait = this.deps.ledger.replyWaitFor(key);
    const dmWait = wait?.task.objectKey === key ? null : wait;
    const replies = dmWait
      ? p.msgs.filter((x) => Number(x.ts) > Number(dmWait.sentTs))
      : [];
    // 还没开过会话的（关机前强制落盘时才会走到这）接不上，照常另起
    if (dmWait?.task.sessionId && replies.length) {
      const text =
        replies.length === 1
          ? replies[0].text
          : replies.map((x) => x.text).join("\n");
      this.deps.ledger.clearReplyWait(key);
      // 线程里的回复：续上之后继续挂在这个线程上，对方接着回（比如先是自动回复、本人后来再回）还回到这个任务，
      // 不另起新任务。私信顶层的等待仍只用一次，不然这个人以后发的私信都会被吞进这个任务
      if (/^slack:[A-Z0-9]+:\d+\.\d+$/.test(key))
        this.deps.ledger.addReplyWait(
          key,
          dmWait.task.id,
          replies[replies.length - 1].ts,
        );
      this.deps.enqueue(
        this.deps.ledger.requeueWithPrompt(
          dmWait.task.id,
          replyArrived({ ...replies[replies.length - 1], text }),
          incomingSummary(
            replies[replies.length - 1].userName,
            text,
            "回复了",
          ),
          wokenByOf(replies[replies.length - 1], text),
        ),
      );
      return true;
    }
    // 这个会话里有停下来等对方回话的任务：对方回了就接着那个会话做，不另起
    const waiting = this.deps.ledger.waitingTaskFor(key);
    if (waiting) {
      this.replyToLatest(waiting, key, merged);
      this.deps.enqueue(
        this.deps.ledger.requeueWithPrompt(
          waiting.id,
          replyArrived(merged),
          incomingSummary(merged.userName, merged.text, "回复了"),
          wokenByOf(merged, merged.text),
        ),
      );
      return true;
    }
    // 同一会话上一轮的任务还接得上：续它的会话，不另起。新任务从头读历史，会把问过的再问一遍、建过的待办再建一条
    const prev = this.resumable(key);
    if (prev) {
      this.replyToLatest(prev, key, merged);
      supersedeForNewTurn(
        this.deps.ledger,
        prev.id,
        "同一会话来了新消息，按新消息重新看",
      );
      this.deps.enqueue(
        this.deps.ledger.requeueWithPrompt(
          prev.id,
          moreMessages(merged, p.msgs.length),
          incomingSummary(
            merged.userName,
            merged.text,
            p.msgs.length > 1 ? `又发了 ${p.msgs.length} 条` : "又发了",
          ),
          wokenByOf(merged, merged.text),
        ),
      );
      return true;
    }
    // 剧本读不到（文件没了、写错了）：留着，恢复后再处理。剧本都好、只是没配这类消息的才算不用管
    if (
      !findSlackPlaybook(playbooks, merged) &&
      (this.playbookErrors.length || !playbooks.length)
    ) {
      this.putBack(key, { ...p, held: true });
      return false;
    }
    // 留了一阵才处理的：这期间我自己回过就不用管了；没回过就把后来的对话也给它看，免得答重
    if (p.held && (await this.repliedSince(merged))) return false;
    const task = await routeSlack(merged, {
      playbooks,
      ledger: this.deps.ledger,
      defaultCwd: this.deps.defaultCwd,
      threadContext: (x) =>
        p.held
          ? this.context(x, "Infinity", new Set(p.msgs.map((y) => y.ts)))
          : this.context(x, first.ts),
    });
    if (!task) return false;
    this.deps.enqueue(task);
    return true;
  }

  /** 这条消息之后我在同一处说过话没有；查不到按没说过算 */
  private async repliedSince(m: SlackMessage): Promise<boolean> {
    const { client, me } = this.conn!;
    const list = await (
      m.isDm && !m.threadTs
        ? client.history(m.channel, 30)
        : client.replies(m.channel, m.threadTs ?? m.ts, 100)
    ).catch(() => []);
    return list.some((r) => r.userId === me && tsAfter(r.ts, m.ts));
  }

  /**
   * 这个会话上一轮的 Slack 任务能不能接着用：开过 claude 会话、这一轮停下了（没失败没取消）。
   * 线程是同一件事，一直接着它的会话做；上下文快满了续跑前会先压缩（见 TerminalRunner.compactIfFull），不因为长另起。
   * 私信顶层是一个长期会话，混着不相干的事：一天没动过就另起，免得一直拖着很早以前的上下文。
   */
  private resumable(key: string): Task | null {
    const t = this.deps.ledger.latestTaskFor(key);
    if (!t || t.source !== "slack" || !t.sessionId) return null;
    if (!RESUMABLE.has(t.status)) return null;
    if (DM_TOP.test(key)) {
      const last = Date.parse(t.finishedAt ?? t.startedAt ?? t.createdAt);
      if (!(this.now() - last <= RESUME_WITHIN_MS)) return null;
    }
    return t;
  }

  /**
   * 私信顶层是一个长期会话，续上一轮的任务时回复目标换成最新这条：回到对方刚发的那条消息的线程里，
   * 不回到这个会话第一条消息的线程下面
   */
  private replyToLatest(task: Task, key: string, m: SlackMessage): void {
    const t = task.trigger;
    if (!DM_TOP.test(key) || !t?.isDm || t.channel !== m.channel) return;
    this.deps.ledger.retargetSlackTrigger(task.id, {
      ts: m.ts,
      replyThreadTs: m.ts,
      permalink: m.permalink,
    });
  }

  /** 等这个会话回复的任务正在排队或在跑（你正在终端里接着聊）：回复先攒着，等它这一轮结束再送进去 */
  private waitBusy(key: string): boolean {
    const t = this.deps.ledger.replyWaitFor(key)?.task;
    return !!t && (t.status === "queued" || t.status === "running");
  }

  /** 线程：整条线程；私信顶层：这条之前最近 12 条。我自己发的标成「我」，好让 agent 知道我已经回过什么 */
  private async context(
    m: SlackMessage,
    before: string = m.ts,
    skip: Set<string> = new Set(),
  ): Promise<string> {
    if (!this.conn) return "";
    const { client, me } = this.conn;
    const who = (id: string) => (id === me ? "我" : `<@${id}>`);
    if (m.threadTs)
      return (await client.replies(m.channel, m.threadTs, 20))
        .filter(
          (r) =>
            !skip.has(r.ts) &&
            (Number(r.ts) < Number(before) || r.ts === m.threadTs),
        )
        .map((r) => `${who(r.userId)}: ${r.text}`)
        .join("\n");
    const recent = (await client.history(m.channel, 30))
      .filter((r) => !skip.has(r.ts) && Number(r.ts) < Number(before))
      .slice(0, 12)
      .reverse();
    return recent.map((r) => `${who(r.userId)}: ${r.text}`).join("\n");
  }

  /**
   * 你在 Slack 亲自回了某个会话，就把那里还在等的决定收掉。
   * 每个有待决定的会话读一次最近消息（线程读线程）；实时监听到你发言时也会调这里。
   */
  async checkOwnReplies(only?: { channel: string }): Promise<number> {
    if (!this.conn) return 0;
    const { client, me } = this.conn;
    const targets = new Map<
      string,
      { channel: string; threadTs: string | null }
    >();
    for (const d of this.deps.ledger.listDecisions({ status: "pending" })) {
      const t = d.replyTarget;
      if (!t || (only && t.channel !== only.channel)) continue;
      targets.set(`${t.channel}:${t.threadTs ?? ""}`, {
        channel: t.channel,
        threadTs: t.threadTs ?? null,
      });
    }
    const mine: OwnMessage[] = [];
    for (const t of targets.values()) {
      const list = t.threadTs
        ? (await client.replies(t.channel, t.threadTs, 50).catch(() => [])).map(
            (r) => ({ ...r, threadTs: t.threadTs }),
          )
        : await client.history(t.channel, 30).catch(() => []);
      for (const r of list)
        if (r.userId === me)
          mine.push({
            channel: t.channel,
            ts: r.ts,
            threadTs: r.threadTs,
            text: r.text,
          });
    }
    return resolveByOwnReplies(this.deps.ledger, mine).length;
  }

  /** 实时收到的消息：与轮询共用事件表去重（键 channel:ts） */
  async ingest(messages: SlackMessage[]): Promise<void> {
    if (!this.conn) return;
    const fresh = messages.filter(
      (m) =>
        m.userId !== this.conn!.me &&
        !m.isBot &&
        this.deps.ledger.recordEvent("slack", `${m.channel}:${m.ts}`, m),
    );
    try {
      await this.route(fresh);
      this.markOk();
    } catch (e) {
      this.markError(e);
    }
  }
}

/** 同一会话来了新消息、接着上一轮的任务做：续跑时打进会话的话 */
export function moreMessages(m: SlackMessage, count: number): string {
  return [
    `${m.userName} 在同一个 Slack 会话里又发了${count > 1 ? ` ${count} 条` : ""}${m.permalink ? `（${m.permalink}）` : ""}：`,
    "",
    m.text,
    "",
    "结合你前面对这个会话的处理接着看：",
    "- 上一轮留给我的问题已经作废；还需要我定的，按现在的情况重新问一次。",
    "- 已经建过的待办有新进展，带 replaceId 改写那一条，不要另建。",
    "- 跟前面说过的重复、或者只是闲聊、不需要我做什么的，不用再提醒我。",
  ].join("\n");
}

/**
 * 新消息把会话里的任务又唤起来时，卡片上的一句话：这一轮是因为什么在跑。
 * 不换的话卡片还显示上一轮的结论，这一轮出错了也看不出是哪几条消息没处理。
 */
export function incomingSummary(
  userName: string,
  text: string,
  verb: string,
): string {
  const line = text.replace(/\s+/g, " ").trim();
  const short =
    line.length > SUMMARY_TEXT_MAX
      ? `${line.slice(0, SUMMARY_TEXT_MAX)}…`
      : line;
  return `${userName} ${verb}：${short || "（附件）"}`;
}

const SUMMARY_TEXT_MAX = 60;
/** 叫醒任务的消息正文：卡片副标题只显示一行，留够看清是哪句话 */
const WOKEN_TEXT_MAX = 200;

/** 等的人回话了：续跑时打进会话的话 */
/** 叫醒任务的那条消息：正文压成一行、截断；时间取最后一条的 ts */
export function wokenByOf(m: SlackMessage, text: string): WokenBy {
  const line = text.replace(/\s+/g, " ").trim();
  return {
    from: m.userName,
    text:
      line.length > WOKEN_TEXT_MAX
        ? `${line.slice(0, WOKEN_TEXT_MAX)}…`
        : line || "（附件）",
    at: new Date(Number(m.ts) * 1000).toISOString(),
    permalink: m.permalink,
  };
}

export function replyArrived(m: SlackMessage): string {
  return `${m.userName} 在 Slack 回复了${m.permalink ? `（${m.permalink}）` : ""}：\n\n${m.text}\n\n接着刚才等对方回复的事继续做。`;
}
