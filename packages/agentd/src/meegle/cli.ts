// 通过本机 meegle CLI（自带飞书项目授权）读工作项和评论。唯一的写操作是 addComment：经 reply.ts 调（有代码依据自动回，或你在卡片上点「发送」）。
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MeegleCommentTarget, MeegleDoc, MeegleItem } from "@personal-agent/protocol";

export type MeegleExec = (args: string[]) => Promise<unknown>;

/** meegle 报的错；auth 表示没登录或授权过期 */
export class MeegleError extends Error {
  constructor(
    message: string,
    public auth: boolean,
  ) {
    super(message);
  }
}

export function findMeegle(): string | null {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    const p = join(dir, "meegle");
    if (dir && existsSync(p)) return p;
  }
  return null;
}

const AUTH_RE = /auth|login|unauthori|token|\b401\b|授权|登录/i;

const firstLine = (t: string) => t.trim().split("\n")[0];

/**
 * 解读一次 meegle 调用的输出。成功时 JSON 在 stdout；出错时 stdout 是空的，
 * 错误以多行 JSON 写在 stderr，所以两边都要试着解析，不能只取 stderr 第一行（那只是一个「{」）。
 */
export function parseMeegleOutput(
  stdout: string,
  stderr: string,
  errMessage: string | null,
): unknown {
  const parse = (t: string): unknown => {
    try {
      return t.trim() ? JSON.parse(t) : undefined;
    } catch {
      return undefined;
    }
  };
  const d = parse(stdout) ?? parse(stderr);
  if (d === undefined) {
    const message = firstLine(
      stderr || stdout || errMessage || "meegle 输出不是 JSON",
    );
    throw new MeegleError(message, AUTH_RE.test(message));
  }
  const e = (d as { error?: { code?: string; message?: string } } | null)
    ?.error;
  if (e) {
    const message = firstLine(e.message ?? JSON.stringify(e));
    throw new MeegleError(message, AUTH_RE.test(`${e.code ?? ""} ${message}`));
  }
  if (errMessage) throw new MeegleError(firstLine(stderr || errMessage), false);
  return d;
}

export function meegleExec(bin: string): MeegleExec {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(
        bin,
        [...args, "--format", "json"],
        { timeout: 60000, maxBuffer: 20 * 1024 * 1024, cwd: homedir() },
        (err, stdout, stderr) => {
          try {
            resolve(parseMeegleOutput(stdout, stderr, err?.message ?? null));
          } catch (e) {
            reject(e);
          }
        },
      );
    });
}

/** 离令牌过期不到这么久就改成串行调用 */
const TOKEN_MARGIN_MS = 5 * 60_000;

/**
 * 令牌过期时不能并发调用：access_token 约 2 小时过期，过期那一刻同时起的几个 meegle 进程会各自拿 refresh_token 去换，
 * 只有一个换成功，其余报 401；更糟的是输家会把钥匙串里的令牌整条删掉（实测 auth status 变成 no local token），只能重新登录。
 * 所以记住令牌到期时间：离过期还远就照常并发；快过期、不知道到期时间、或刚碰到过 401 时，所有调用排队串行，
 * 每条先单独跑一次 auth status（令牌失效时它会刷新并写回钥匙串），刷新成功、到期时间重新拉远后恢复并发。
 */
export function withTokenGuard(exec: MeegleExec, now: () => number = Date.now): MeegleExec {
  let expiresAt = 0;
  let queue: Promise<unknown> = Promise.resolve();
  const status = async () => {
    const d = (await exec(["auth", "status"]).catch(() => null)) as { authenticated?: unknown; expires_in_minutes?: unknown } | null;
    expiresAt = d?.authenticated === true && typeof d.expires_in_minutes === "number" ? now() + d.expires_in_minutes * 60_000 : 0;
  };
  const fresh = () => expiresAt - now() > TOKEN_MARGIN_MS;
  const serial = (args: string[]): Promise<unknown> => {
    const run = queue.then(async () => {
      if (!fresh()) await status();
      return exec(args);
    });
    queue = run.catch(() => {});
    return run;
  };
  return async (args) => {
    if (args[0] === "auth") {
      const d = await exec(args);
      const m = (d as { authenticated?: unknown; expires_in_minutes?: unknown } | null) ?? null;
      if (args[1] === "status") expiresAt = m?.authenticated === true && typeof m.expires_in_minutes === "number" ? now() + m.expires_in_minutes * 60_000 : 0;
      return d;
    }
    if (!fresh()) return serial(args);
    try {
      return await exec(args);
    } catch (e) {
      if (!(e instanceof MeegleError && e.auth)) throw e;
      // 令牌被拒：后面的调用都改串行，这一条排进队里先刷新再重试一次
      expiresAt = 0;
      return serial(args);
    }
  };
}

export interface MeegleOptions {
  /** 空间 simple_name，比如链接里 /xxx/story/detail 的 xxx */
  projectKey: string;
  host: string;
  /** 需求流程里服务端开发、后台前端开发节点的名称 */
  serverNode: string;
  frontendNode: string;
  /** 缺陷「关联需求」的自定义字段 key：有的空间提缺陷时填的是它，系统自带的 _field_linked_story 大多是空的，只做兜底 */
  storyField?: string | null;
  /** 需求「技术文档链接」的自定义字段 key（自由文本，各端共用）；不配就不读 */
  techDocField?: string | null;
}

type Row = {
  moql_field_list: { key: string; value: Record<string, unknown> | null }[];
};
type Node = {
  basic: { node_key: string; name: string; status?: string };
  assignees?: { owners?: { user_key: string }[] | null } | null;
  schedule?: {
    estimate_start_time?: number | null;
    estimate_finish_time?: number | null;
  } | null;
  assignee_schedule_list?:
    | {
        schedule_info?: {
          estimate_start_time?: number | null;
          estimate_finish_time?: number | null;
        } | null;
      }[]
    | null;
};

function cell(r: Row, key: string): unknown {
  const v = r.moql_field_list.find((f) => f.key === key)?.value;
  return v ? Object.values(v)[0] : null;
}
const label = (v: unknown): string | null => {
  if (Array.isArray(v)) return label(v[0]);
  return v && typeof v === "object" && "label" in v
    ? String((v as { label: unknown }).label)
    : typeof v === "string"
      ? v
      : null;
};

/** 关联的一个工作项：{ key: 工作项 ID, label: 名称 }，多值取第一个 */
const ref = (v: unknown): { id: string; name: string } | null => {
  if (Array.isArray(v)) return ref(v[0]);
  if (!v || typeof v !== "object") return null;
  const o = v as { key?: unknown; label?: unknown };
  const id = o.key == null ? "" : String(o.key);
  const name = typeof o.label === "string" && o.label ? o.label : id;
  return name ? { id, name } : null;
};

const pad = (n: number) => String(n).padStart(2, "0");
/** 本机时区的日期 YYYY-MM-DD */
export const localDay = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const md = (ms: number) => localDay(ms).slice(5);

/** 节点排期：节点本身或任一负责人的差异化排期有开始时间就算排了；返回最早开始、最晚结束 */
export function scheduleOf(
  n: Node | undefined,
): { start: number; end: number | null } | null {
  if (!n) return null;
  const spans: [number, number | null][] = [];
  if (n.schedule?.estimate_start_time)
    spans.push([
      n.schedule.estimate_start_time,
      n.schedule.estimate_finish_time ?? null,
    ]);
  for (const a of n.assignee_schedule_list ?? []) {
    const si = a.schedule_info;
    if (si?.estimate_start_time)
      spans.push([si.estimate_start_time, si.estimate_finish_time ?? null]);
  }
  if (spans.length === 0) return null;
  const end = Math.max(...spans.map(([, e]) => e ?? 0));
  return { start: Math.min(...spans.map(([s]) => s)), end: end || null };
}
const spanText = (s: { start: number; end: number | null }) =>
  `${md(s.start)} ~ ${s.end ? md(s.end) : "?"}`;

/** 技术文档字段是自由文本：一行一个链接，前面可能写着是哪端的（「服务端技术方案：https://…」），说明也可能单独占上一行 */
export function parseTechDocs(text: string): MeegleDoc[] {
  const out: MeegleDoc[] = [];
  let heading: string | null = null;
  for (const line of text.split("\n")) {
    let at = 0;
    let found = false;
    for (const m of line.matchAll(/https?:\/\/[^\s<>"'，。；、（）()[\]]+/g)) {
      const own = line
        .slice(at, m.index)
        .replace(/^[\s,，;；、)\]）]+|[\s:：([（]+$/g, "");
      at = m.index + m[0].length;
      found = true;
      if (!out.some((d) => d.url === m[0]))
        out.push({ label: own || heading, url: m[0] });
    }
    if (found) heading = null;
    else if (line.trim()) heading = line.trim().replace(/[\s:：]+$/, "");
  }
  return out;
}
const SERVER_DOC_RE = /服务端|后端|server|backend/i;
const OTHER_DOC_RE = /前端|客户端|移动端|\b(h5|ios|android|app|fe|frontend)\b/i;
/** 各端的开发节点 */
const DEV_NODE_RE = /(development|开发)$/i;
/** 操作记录最多翻这么多页 */
const MAX_RECORD_PAGES = 10;

/** 不在当前 + 下一迭代的需求，前端排期结束日在这么多天内才算进「未提测」 */
const UNTESTED_AHEAD_DAYS = 28;

const NODE_STATUS: Record<string, string> = {
  not_started: "未开始",
  doing: "进行中",
  finished: "已完成",
};

/** 我参与的、还没了结的工作项 */
export interface MeegleWorkItem {
  id: string;
  kind: "story" | "issue";
  title: string;
  url: string;
}

export interface MeegleComment {
  id: string;
  content: string;
  /** 发表时间，毫秒 */
  at: number;
  /** 评论人的 user_key */
  by: string;
}

export type MeegleUser = MeegleCommentTarget["to"][number];

/** 评论里 @ 人的写法（正文里跟在「@名字」后面的注释块）；id 用 user_key，lark_user_id 是 19 位整数，过 JSON 会丢精度 */
const mention = (u: MeegleUser) =>
  `@${u.name}<!-- mention:${JSON.stringify({ blockId: randomUUID(), id: u.userKey, cn_name: u.name, en_name: u.name, email: u.email, type: 0, avatar_url: "", blockType: "user" })} -->`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class MeegleClient {
  /** 技术文档链接是谁填的（user_key），按「需求号 链接」记，免得每轮都翻操作记录 */
  private docAuthors = new Map<string, string | null>();

  constructor(
    private exec: MeegleExec,
    private o: MeegleOptions,
  ) {}

  /** 最近一次把这个链接填进技术文档字段的人；操作记录里没有为 null */
  private async docAuthor(id: string, url: string): Promise<string | null> {
    const key = `${id} ${url}`;
    const known = this.docAuthors.get(key);
    if (known !== undefined) return known;
    let latest: { at: number; by: string } | null = null;
    let from: string | null = null;
    for (let page = 0; page < MAX_RECORD_PAGES; page++) {
      const d = (await this.exec([
        "workitem",
        "list-op-records",
        "--project-key",
        this.o.projectKey,
        "--work-item-id",
        id,
        "--op-record-module",
        "field_mod",
        "--operation-type",
        "modify",
        ...(from ? ["--start-from", from] : []),
      ])) as {
        has_more?: boolean;
        start_from?: string | null;
        op_records?:
          | {
              operation_time: number;
              operator: string;
              record_contents?:
                | { object?: { object_value?: string } | null; old?: unknown; new?: unknown }[]
                | null;
            }[]
          | null;
      };
      for (const r of d.op_records ?? []) {
        // 改别的行时整段都会记成新值：旧值里已经有这个链接的不算他填的
        const put = r.record_contents?.some(
          (c) =>
            c.object?.object_value === this.o.techDocField &&
            JSON.stringify(c.new ?? "").includes(url) &&
            !JSON.stringify(c.old ?? "").includes(url),
        );
        if (put && (!latest || r.operation_time > latest.at))
          latest = { at: r.operation_time, by: r.operator };
      }
      if (!d.has_more || !d.start_from) break;
      from = d.start_from;
    }
    const by = latest?.by ?? null;
    this.docAuthors.set(key, by);
    return by;
  }

  /**
   * 技术文档字段里属于服务端的链接。字段各端共用：写明是哪端的按写的算；
   * 没写的看是谁填的，别的端的开发负责人（H5、你自己）填的不算。查不到是谁填的宁可列出来。
   */
  private async serverDocs(
    id: string,
    text: string,
    nodes: Node[],
  ): Promise<MeegleDoc[]> {
    const owners = (match: (name: string) => boolean) =>
      new Set(
        nodes
          .filter((n) => match(n.basic.name))
          .flatMap((n) => (n.assignees?.owners ?? []).map((o) => o.user_key)),
      );
    const server = owners((n) => n === this.o.serverNode);
    const others = owners(
      (n) =>
        n !== this.o.serverNode &&
        (n === this.o.frontendNode || DEV_NODE_RE.test(n)),
    );
    const out: MeegleDoc[] = [];
    for (const doc of parseTechDocs(text)) {
      if (!SERVER_DOC_RE.test(doc.label ?? "")) {
        if (OTHER_DOC_RE.test(doc.label ?? "")) continue;
        const by = await this.docAuthor(id, doc.url).catch(() => null);
        if (by && others.has(by) && !server.has(by)) continue;
      }
      out.push(doc);
    }
    return out;
  }

  /** 跑 MQL 并翻完所有页（单页最多 50 条） */
  private async mql(q: string): Promise<Row[]> {
    const d = (await this.exec([
      "workitem",
      "query",
      "--project-key",
      this.o.projectKey,
      "--mql",
      q,
    ])) as {
      list?: { count: number }[];
      data?: Record<string, Row[]> | null;
      session_id?: string;
    };
    const total = d.list?.[0]?.count ?? 0;
    const rows = [...(d.data?.["1"] ?? [])];
    for (let page = 2; rows.length < total && d.session_id; page++) {
      const next = (await this.exec([
        "workitem",
        "query",
        "--project-key",
        this.o.projectKey,
        "--session-id",
        d.session_id,
        "--params",
        JSON.stringify({
          group_pagination_list: [{ group_id: "1", page_num: page }],
        }),
      ])) as { data?: Record<string, Row[]> | null };
      const batch = next.data?.["1"] ?? [];
      if (batch.length === 0) break;
      rows.push(...batch);
    }
    return rows;
  }

  private url(kind: "story" | "issue", id: string) {
    return `https://${this.o.host}/${this.o.projectKey}/${kind}/detail/${id}`;
  }

  /** 本机 meegle 现在登没登录：只读本地令牌，不走查询，几百毫秒，登录失效期间拿它勤快地探 */
  async authenticated(): Promise<boolean> {
    const d = (await this.exec(["auth", "status"])) as {
      authenticated?: unknown;
    } | null;
    return d?.authenticated === true;
  }

  /** 当前处理人是我、状态 Open 或 Reopened（测试打回）的缺陷；WON'T FIX 等已有结论的不算（状态按 label 匹配；处理人是多值字段要用 array_contains） */
  async myOpenBugs(): Promise<MeegleItem[]> {
    const rows = await this.mql(
      `SELECT \`work_item_id\`, \`name\`, \`priority\`, ${this.o.storyField ? `\`${this.o.storyField}\`, ` : ""}\`_field_linked_story\` FROM \`${this.o.projectKey}\`.\`issue\` ` +
        "WHERE array_contains(`current_status_operator`, current_login_user()) AND `work_item_status` IN ('Open', 'Reopened')",
    );
    return rows
      .map((r) => {
        const id = String(cell(r, "work_item_id"));
        const story =
          (this.o.storyField ? ref(cell(r, this.o.storyField)) : null) ??
          ref(cell(r, "_field_linked_story"));
        return {
          id,
          kind: "bug" as const,
          title: String(cell(r, "name") ?? ""),
          url: this.url("issue", id),
          tag: label(cell(r, "priority")),
          due: null,
          detail: story ? `关联需求：${story.name}` : null,
          story,
        };
      })
      .sort((a, b) => (a.tag ?? "P9").localeCompare(b.tag ?? "P9"));
  }

  /** 我自己的 user_key */
  async me(): Promise<string> {
    const d = (await this.exec(["user", "me"])) as { user_key?: string } | null;
    if (!d?.user_key) throw new Error("meegle user me 没有返回 user_key");
    return d.user_key;
  }

  async user(key: string): Promise<MeegleUser> {
    const d = (await this.exec([
      "user",
      "search",
      "--user-keys",
      key,
      "--project-key",
      this.o.projectKey,
    ])) as { user_key?: string; name_cn?: string; email?: string }[] | null;
    const u = d?.find((x) => x.user_key === key);
    if (!u?.name_cn) throw new Error(`查不到 Meegle 用户 ${key}`);
    return { userKey: key, name: u.name_cn, email: u.email ?? "" };
  }

  /** 我参与的、还没了结的需求和缺陷 */
  async participating(): Promise<MeegleWorkItem[]> {
    const list = async (kind: MeegleWorkItem["kind"], closed: string) =>
      (
        await this.mql(
          `SELECT \`work_item_id\`, \`name\` FROM \`${this.o.projectKey}\`.\`${kind}\` ` +
            `WHERE array_contains(all_participate_persons(), current_login_user()) AND \`work_item_status\` NOT IN (${closed})`,
        )
      ).map((r) => {
        const id = String(cell(r, "work_item_id"));
        return {
          id,
          kind,
          title: String(cell(r, "name") ?? ""),
          url: this.url(kind, id),
        };
      });
    return [
      ...(await list("story", "'Closed', 'Terminated'")),
      ...(await list("issue", "'Closed', \"WON'T FIX\"")),
    ];
  }

  /** 一个工作项下 since（毫秒）之后的评论，按时间先后。接口全租户每秒 5 次，别人也在用，被限流时隔一会儿再试，最多 3 次 */
  async comments(id: string, since: number): Promise<MeegleComment[]> {
    const out: MeegleComment[] = [];
    for (let page = 1; ; page++) {
      const args = [
        "comment",
        "list",
        "--project-key",
        this.o.projectKey,
        "--work-item-id",
        id,
        "--start-time",
        String(since),
        "--page-num",
        String(page),
      ];
      const call = (retries: number): Promise<unknown> =>
        this.exec(args).catch(async (e: unknown) => {
          if (!retries || !/rate ?limit/i.test(String(e))) throw e;
          await sleep(1500);
          return call(retries - 1);
        });
      const d = (await call(3)) as {
        comments?: {
          comment_id: string;
          content: string;
          created_at: string;
          creator: string;
        }[];
        pagination?: { total?: number };
      };
      const got = d.comments ?? [];
      for (const c of got)
        out.push({
          id: c.comment_id,
          content: c.content,
          // 「2026-12-29 03:58:47」，是 UTC
          at: Date.parse(`${c.created_at.replace(" ", "T")}Z`),
          by: c.creator,
        });
      if (!got.length || out.length >= (d.pagination?.total ?? 0)) return out;
    }
  }

  /** 以我的身份在工作项下发评论：开头真 @ 要回的人并通知他们 */
  async addComment(target: MeegleCommentTarget, text: string): Promise<unknown> {
    return this.exec([
      "comment",
      "add",
      "--project-key",
      this.o.projectKey,
      "--work-item-id",
      target.workItemId,
      "--content",
      [...target.to.map(mention), text.trim()].join(" "),
      ...(target.to.length ? ["--notify-user-type", "user_key"] : []),
      ...target.to.flatMap((u) => ["--notify-user-list", u.userKey]),
    ]);
  }

  /** 按需求号查名字；查不到的（不是需求、没权限）不在结果里 */
  async storyTitles(ids: string[]): Promise<{ id: string; title: string }[]> {
    const safe = ids.filter((x) => /^\d+$/.test(x));
    if (!safe.length) return [];
    const rows = await this.mql(
      `SELECT \`work_item_id\`, \`name\` FROM \`${this.o.projectKey}\`.\`story\` WHERE \`work_item_id\` IN (${safe.join(", ")})`,
    );
    return rows.map((r) => ({
      id: String(cell(r, "work_item_id")),
      title: String(cell(r, "name") ?? ""),
    }));
  }

  /** 迭代以日期命名：取不晚于今天的最近一个 + 之后的下一个 */
  async currentSprints(now: Date): Promise<string[]> {
    const rows = await this.mql(
      `SELECT \`work_item_id\`, \`name\` FROM \`${this.o.projectKey}\`.\`sprint\` WHERE \`name\` LIKE '%.%'`,
    );
    const names = rows
      .map((r) => String(cell(r, "name") ?? ""))
      .filter((n) => /^\d{4}\./.test(n))
      .sort();
    const today = localDay(now.getTime()).replace(/-/g, ".");
    return [
      ...names.filter((n) => n <= today).slice(-1),
      ...names.filter((n) => n > today).slice(0, 1),
    ];
  }

  /**
   * 我参与的、未结束的需求里：
   * - 漏排期（服务端排了、前端没排；或流程里没有服务端节点、前端没排）：没有日期可比，只看当前 + 下一迭代
   * - 已排期未提测（前端排了、开发节点没完成）：当前 + 下一迭代的全算；其它迭代的按前端排期圈，结束日已过或在 UNTESTED_AHEAD_DAYS 天内就算。
   *   规划迭代经常填得比实际排期晚（迭代挂 1 月、前端排在 12 月），只按迭代筛会漏
   * - 已提测（开发节点已完成）但前端排期覆盖今天：不管在哪个迭代都算；只在「Meegle 需求」页列，今日页不列
   * 本端把后台前端开发节点推完就算提测；FE Testing 是多端汇聚节点，不能拿它判断。
   */
  async scheduleGaps(now: Date): Promise<MeegleItem[]> {
    const sprints = await this.currentSprints(now);
    const stories = await this.mql(
      `SELECT \`work_item_id\`, \`name\`, \`work_item_status\`, ${this.o.techDocField ? `\`${this.o.techDocField}\`, ` : ""}\`planning_sprint\` FROM \`${this.o.projectKey}\`.\`story\` ` +
        "WHERE array_contains(all_participate_persons(), current_login_user()) AND `work_item_status` NOT IN ('Closed', 'Terminated')",
    );
    const today = localDay(now.getTime());
    const horizon = localDay(now.getTime() + UNTESTED_AHEAD_DAYS * 86_400_000);
    const out: MeegleItem[] = [];
    /** 填了技术文档的需求，挑出还没开始的再细看 */
    const docs = new Map<string, { text: string; nodes: Node[] }>();
    // 逐条拉节点；并发 4 个，避免一次起太多进程
    for (let i = 0; i < stories.length; i += 4) {
      const batch = await Promise.all(
        stories.slice(i, i + 4).map(async (r) => {
          const id = String(cell(r, "work_item_id"));
          const d = (await this.exec([
            "workflow",
            "get-node",
            "--work-item-id",
            id,
            "--project-key",
            this.o.projectKey,
          ])) as { list?: Node[] };
          return { r, id, nodes: d.list ?? [] };
        }),
      );
      for (const { r, id, nodes } of batch) {
        const fe = nodes.find((n) => n.basic.name === this.o.frontendNode);
        if (!fe) continue;
        const doc = this.o.techDocField
          ? cell(r, this.o.techDocField)
          : null;
        if (typeof doc === "string" && doc.trim())
          docs.set(id, { text: doc, nodes });
        const sprintVal = cell(r, "planning_sprint");
        const inSprint = (
          Array.isArray(sprintVal) ? sprintVal : [sprintVal]
        ).some((v) => sprints.includes(label(v) ?? ""));
        const srvNode = nodes.find((n) => n.basic.name === this.o.serverNode);
        const srv = scheduleOf(srvNode);
        const feSched = scheduleOf(fe);
        const base = {
          id,
          title: String(cell(r, "name") ?? ""),
          url: this.url("story", id),
          tag: label(cell(r, "work_item_status")),
        };
        // 结束时间可能是当天 23:59，按本地日期比
        const feDue = feSched?.end ? localDay(feSched.end) : null;
        const finished = fe.basic.status === "finished";
        const scheduled =
          feSched
            ? {
                ...base,
                kind: finished ? ("submitted" as const) : ("untested" as const),
                due: feDue,
                start: localDay(feSched.start),
                detail: `前端排期 ${spanText(feSched)} · 节点${NODE_STATUS[fe.basic.status ?? ""] ?? fe.basic.status ?? ""}`,
              }
            : null;
        const untested = finished ? null : scheduled;
        if (finished) {
          if (scheduled && scheduled.start <= today && feDue && feDue >= today)
            out.push(scheduled);
          // 没排期就推完的（流程里没有服务端节点）沿用下面的漏排期判断
          if (scheduled) continue;
        }
        if (!inSprint) {
          if (untested && feDue && feDue <= horizon) out.push(untested);
          continue;
        }
        if (srv && !feSched)
          out.push({
            ...base,
            kind: "unscheduled",
            due: null,
            detail: `服务端排期 ${spanText(srv)}`,
          });
        // 流程里没有服务端节点 = 只有后台前端的需求，没人先排，前端没排就算漏排
        else if (!srvNode && !feSched)
          out.push({
            ...base,
            kind: "unscheduled",
            due: null,
            detail: "只有后台前端，尚未排期",
          });
        else if (untested) out.push(untested);
      }
    }
    // 操作记录接口限流（每秒 5 次），一条一条来
    for (const i of out) {
      const doc = docs.get(i.id);
      const notStarted =
        i.kind === "unscheduled" ||
        (i.kind === "untested" && !!i.start && i.start > today);
      if (!doc || !notStarted) continue;
      const found = await this.serverDocs(i.id, doc.text, doc.nodes);
      if (found.length) i.techDocs = found;
    }
    return out.sort((a, b) => (a.due ?? "9999").localeCompare(b.due ?? "9999"));
  }
}
