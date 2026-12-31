import { randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { basename, join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import type {
  BranchStatus,
  AgentState,
  Attachment,
  CalendarEvent,
  ClaudeUsage,
  ClientMessage,
  SlackInboxItem,
  Decision,
  MeegleItem,
  MeegleSystem,
  StreamMessage,
  Task,
  TaskDetail,
  TaskStatus,
  TerminalInfo,
  TerminalSession,
  Todo,
  Workspace,
  WorkspaceRequest,
  Worktree,
  WeeklyReportState,
  SkillEntry,
} from "@personal-agent/protocol";
import { handleMcp } from "../agent/http.js";
import type { AgentToolContext } from "../agent/tools.js";
import { denyOutput } from "../pty/hooks.js";
import { slimEntry } from "./slim-transcript.js";
import type { Config } from "../config.js";
import type { Ledger } from "../ledger/ledger.js";
import type { TaskQueue } from "../queue.js";
import { claimWorkspace } from "../worktrees.js";
import {
  committedDiff,
  fileDiff,
  listChanges,
  listCommitted,
  safeRelative,
} from "../changes.js";
import { parseSlackPermalink } from "../slack/reply-target.js";
import { objectKeyFor, takeOver } from "../handover.js";
import { continueMain, finishStory, finishThing, reopenStory } from "../stories.js";
import { retryTask } from "../retry.js";
import { claudeCommands, listSkills } from "../skills.js";
import {
  findClaudeSession,
  listClaudeSessions,
  readSessionMessages,
} from "../claude-sessions.js";

export interface ServerDeps {
  /** claude 自带的命令（测试里换掉） */
  claudeCommands?: () => Promise<SkillEntry[]>;
  ledger: Ledger;
  queue: TaskQueue;
  config: Config;
  token: string;
  version: string;
  /** 附件落盘目录；不给则不开上传接口 */
  attachmentsDir?: string;
  /** 找 claude 会话文件用的家目录（~/.claude/projects 在它下面）；测试里换成临时目录 */
  claudeHome?: string;
  slackStatus: () => AgentState["slack"];
  calendarStatus: () => AgentState["calendar"];
  calendarEvents: () => CalendarEvent[];
  /** Claude 订阅用量；不传就不在 state 里带 */
  usage?: () => ClaudeUsage | null;
  /** 收到了还没生成任务的 Slack 消息；不传就不在 state 里带 */
  slackInbox?: () => SlackInboxItem[];
  /** 老测试不传时视为未接入 */
  meegleStatus?: () => NonNullable<AgentState["meegle"]>;
  meegleItems?: () => MeegleItem[];
  /** 立即完整拉一轮 Meegle，拉完返回最新列表（状态和列表也会照常推送） */
  refreshMeegle?: () => Promise<MeegleItem[]>;
  /** 侧边栏里各 worktree 的 git 状态；老测试不传时为空 */
  branches?: () => BranchStatus[];
  /** 手动把缺陷标成新 / 老系统（null 恢复成猜的）；返回标完的整份列表 */
  setMeegleSystem?: (
    ids: string[],
    system: MeegleSystem | null,
  ) => Promise<MeegleItem[]>;
  /** 漏排期需求「排期」：派一个任务让 agent 估好前端排期写进 Meegle */
  startMeegleSchedule?: (id: string) => Task;
  /** 周报：本周状态、手动触发（节假日提前写 / 重写）；老测试不传时视为未接入 */
  weeklyReport?: {
    status: () => WeeklyReportState;
    start: (instruction: string | null) => Task;
  };
  /** Meegle 需求「开始开发」：派一个出计划的任务，计划交你确认 */
  startMeegleDev?: (id: string, instruction: string | null) => Promise<Task>;
  /** workspace：确认开发时你换了 worktree（不换就用提案里的） */
  answerDecision: (
    id: string,
    answer: NonNullable<Decision["answer"]>,
    workspace?: WorkspaceRequest | null,
  ) => Promise<Decision>;
  completeTodo: (id: string, reply: string | null) => Promise<Todo>;
  runTodo: (
    id: string,
    instruction: string | null,
    workspace: WorkspaceRequest | null,
  ) => Promise<Todo>;
  /** 任务换个 worktree 接着干：在那里另起一个任务，原任务收尾；老测试不传时视为未接入 */
  handoffTask?: (
    id: string,
    workspace: WorkspaceRequest,
    note: string | null,
  ) => Promise<Task>;
  /** 本机仓库的 worktree：清单、把派活请求落成确定的 workspace（新开的由 agentd 建）、在 Finder 里打开 */
  worktrees?: {
    list: () => Promise<Worktree[]>;
    resolve: (req: WorkspaceRequest) => Promise<Workspace>;
    open: (path: string, app: "finder") => Promise<void>;
    /** 删掉 worktree（分支保留）；有未提交改动时不带 force 会失败 */
    remove?: (path: string, force: boolean) => Promise<void>;
  };
  /** Slack 需求群绑定的 Meegle 需求号（Meegle 机器人的绑定通知里取）；没接 Slack 时不给 */
  channelMeegleIds?: (channel: string) => Promise<string[]>;
  /** 任务在伪终端里跑（runner: terminal）时：claude 的钩子与 MCP 打到这里，客户端经推送连接看终端、打字 */
  terminal?: {
    hook: (
      taskId: string,
      token: string,
      event: string,
      body: unknown,
      signal?: AbortSignal,
    ) => Promise<unknown>;
    mcpContext: (taskId: string, token: string) => AgentToolContext | null;
    info: (taskId: string) => TerminalInfo | null;
    replay: (taskId: string) => string;
    input: (taskId: string, data: string) => boolean;
    resize: (taskId: string, cols: number, rows: number) => void;
    close: (taskId: string) => Promise<void>;
    /** 终端会话：taskId 为 null 时是全局的（不挂任务的 shell） */
    sessions: (taskId: string | null) => TerminalSession[];
    /** 某个 worktree 里的 shell，不管从哪条对话开的 */
    shellsIn: (cwd: string) => TerminalSession[];
    /** 开一个 shell：挂任务时默认在任务目录，全局时默认在家目录；任务不存在抛 NotFound */
    openShell: (o: {
      taskId: string | null;
      cwd: string | null;
      cols?: number;
      rows?: number;
      command?: string;
    }) => TerminalSession;
    /** 结束 shell 并移除页签；claude 的终端不能移除 */
    remove: (id: string) => Promise<void>;
    /** 任务换了模型（已写进任务）：claude 开着就带新模型重起，正在跑就等这一轮结束 */
    switchModel?: (
      taskId: string,
    ) => Promise<"next-run" | "after-turn" | "restarted">;
    /** claude 的终端关了：带钩子接着这个会话重起，停在输入框 */
    reopen?: (taskId: string) => Promise<"already" | "reopened">;
    /** 对话模式发一句话：终端开着就打进去回车，关了就带着它接着会话重起 */
    say?: (taskId: string, text: string) => Promise<"sent" | "resumed">;
    /** 往终端发 Esc 打断这一轮；claude 还没开始做、Esc 不管用时返回 false */
    interrupt?: (taskId: string) => boolean;
    /** 停止等后台：关掉 claude 和它起的后台命令，会话留着 */
    stopBackground?: (taskId: string) => Promise<void>;
    /** 回答终端里等你确认的那个框（task.pendingConfirm） */
    confirm?: (
      taskId: string,
      allow: boolean,
      edited?: string,
      form?: { id: string; values: Record<string, unknown> },
    ) => void;
  };
}

/** edited：确认卡上改过的正文（Slack 消息），和原文不同才按改后的发 */
const confirmBody = z
  .object({
    allow: z.boolean(),
    edited: z.string().max(40_000).optional(),
    /** 答的是 MCP 表单：哪一张（pendingConfirm.toolUseId）、填了什么 */
    form: z
      .object({ id: z.string().min(1), values: z.record(z.string(), z.unknown()) })
      .strict()
      .optional(),
  })
  .strict();

/** 对话模式：text 是一句话（打进去再回车），keys 是原样按键（Esc、数字选项、方向键） */
const messageBody = z.union([
  z.object({ text: z.string().trim().min(1).max(100_000) }).strict(),
  // dialog：这几个键是答哪个框的（Task.terminalDialog.at）；框已经换了或关了就不按
  z
    .object({
      keys: z.string().min(1).max(64),
      dialog: z.string().max(64).optional(),
    })
    .strict(),
]);

const meegleDevBody = z
  .object({ instruction: z.string().max(4000).nullish() })
  .strict();
const meegleSystemBody = z
  .object({
    ids: z.array(z.string().regex(/^\d+$/)).min(1).max(500),
    system: z.enum(["new", "old"]).nullable(),
  })
  .strict();

const finishThingBody = z
  .object({
    storyId: z.string().regex(/^\d+$/).nullable(),
    taskIds: z.array(z.string().min(1)).max(500),
    todoIds: z.array(z.string().min(1)).max(500),
  })
  .strict();

const openShellBody = z
  .object({
    taskId: z.string().trim().min(1).nullish(),
    cwd: z.string().trim().min(1).nullish(),
    cols: z.number().int().min(10).max(1000).optional(),
    rows: z.number().int().min(3).max(1000).optional(),
    /** 开好后自动执行的一条命令（不能带换行，免得一次塞进多条） */
    command: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .regex(/^[^\r\n]+$/)
      .optional(),
  })
  .strict();

/** 派活时选的 worktree：已有的给路径，新开的给仓库和分支 */
const workspaceReq = z
  .union([
    z.object({ path: z.string().trim().min(1) }).strict(),
    z
      .object({
        repo: z.string().trim().min(1),
        branch: z.string().trim().min(1, "分支名不能为空"),
      })
      .strict(),
  ])
  .nullish();
const importSessionBody = z
  .object({ sessionId: z
      .string()
      .regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/, "会话 id 不对") })
  .strict();
/** 模型 id 或别名（opus、sonnet[1m] 之类），原样交给 claude --model */
const modelName = z
  .string()
  .trim()
  .min(1, "模型不能为空")
  .max(100)
  .regex(/^[A-Za-z0-9._:\[\]-]+$/, "模型名不合法");
const createTaskBody = z.object({
  prompt: z
    .string()
    .transform((s) => s.trim())
    .pipe(
      z.string().min(1, "prompt 不能为空").max(4000, "prompt 不能超过 4000 字"),
    ),
  workspace: workspaceReq,
  /** 绑定的 Slack 消息链接：agent 用 reply_slack 回到这条消息的线程 */
  slack: z.string().trim().nullish(),
  /** 幂等键：客户端每份草稿一个，重发同一份草稿带同一个；建过就还原来那条，不再新建 */
  clientId: z.string().trim().min(1).max(100).nullish(),
  /** 需求页里「＋ 新对话」开的附属对话 */
  side: z.boolean().optional(),
  /** 用哪个模型跑；不给就用 config.model */
  model: modelName.nullish(),
});
const openBody = z.object({
  path: z.string().trim().min(1),
  app: z.enum(["finder"]),
});
const stateBody = z.object({ paused: z.boolean() });
const removeWorktreeBody = z.object({
  path: z.string().min(1),
  force: z.boolean().optional(),
});
const dismissBody = z.object({
  ids: z.array(z.number().int()).min(1).max(500),
});
const modelBody = z.object({ model: modelName });
const answerBody = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("send"),
    text: z.string().trim().min(1, "回复内容不能为空"),
  }),
  z.object({
    action: z.literal("instruct"),
    text: z.string().trim().min(1, "指示不能为空"),
  }),
  z.object({ action: z.literal("dismiss"), text: z.null().optional() }),
  z.object({
    action: z.literal("develop"),
    text: z.string().trim().min(1, "开发说明不能为空"),
    workspace: workspaceReq,
    openAnswers: z.array(z.string().max(2000)).max(20).optional(),
  }),
]);
const handoffBody = z.object({
  workspace: z.union([
    z.object({ path: z.string().trim().min(1) }).strict(),
    z
      .object({
        repo: z.string().trim().min(1),
        branch: z.string().trim().min(1, "分支名不能为空"),
      })
      .strict(),
  ]),
  note: z.string().trim().max(4000).nullish(),
});
const createTodoBody = z.object({
  title: z.string().trim().min(1, "待办内容不能为空").max(500),
  detail: z.string().trim().max(4000).nullish(),
  link: z.string().trim().url().nullish(),
  due: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "截止日期格式是 YYYY-MM-DD")
    .nullish(),
  /** 定时提醒，带时区的 ISO 时间 */
  remindAt: z.iso
    .datetime({ offset: true, error: "提醒时间要是 ISO 时间" })
    .nullish(),
  /** 从一条待你决定加的：任务、回复会话和原消息链接都跟着它 */
  decisionId: z.string().trim().min(1).nullish(),
  /** 在一条对话里标记的：挂在那条对话上，今日页能点回去 */
  taskId: z.string().trim().min(1).nullish(),
});
/** 统一存成 UTC 的 toISOString，到点判断按字符串比较 */
const isoUtc = (s: string | null | undefined) =>
  s ? new Date(s).toISOString() : null;
/** 学到的条目：手动加、改、停用 */
const todoActionBody = z.discriminatedUnion("action", [
  z.object({ action: z.literal("done"), reply: z.string().nullish() }),
  z.object({
    action: z.literal("run"),
    instruction: z.string().max(4000).nullish(),
    workspace: workspaceReq,
  }),
  z.object({ action: z.literal("reopen") }),
  z.object({
    action: z.literal("remind"),
    remindAt: z.iso
      .datetime({ offset: true, error: "提醒时间要是 ISO 时间" })
      .nullable(),
  }),
]);
/** 钩子里带着工具的完整输入输出（大文件 Write 等），放宽到 64 MB：超限会让 PreToolUse 失败 */
const HOOK_BODY_LIMIT = 64 * 1024 * 1024;
const MAX_COLS = 1000;
const STATUSES = new Set<TaskStatus>([
  "queued",
  "running",
  "waiting_decision",
  "waiting_reply",
  "waiting_you",
  "done",
  "failed",
  "cancelled",
]);

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function intParam(v: string | null, def: number, max: number): number {
  const n = v === null ? def : Number.parseInt(v, 10);
  if (!Number.isFinite(n) || n < 0) return def;
  return Math.min(n, max);
}

/** 单个附件上限 */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;

async function readBody(
  req: IncomingMessage,
  limit: number,
  tooLarge: string,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new HttpError(413, tooLarge);
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const buf = await readBody(req, 1_000_000, "请求体过大");
  try {
    return JSON.parse(buf.toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "请求体不是合法 JSON");
  }
}

/** 文件名只留最后一段，去掉控制字符和路径分隔符；空了就叫 file */
export function safeFileName(raw: string): string {
  const name = basename(raw.replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f/]/g, "")
    .trim()
    .slice(0, 120);
  return name && name !== "." && name !== ".." ? name : "file";
}

function parse<T>(schema: z.ZodType<T>, body: unknown): T {
  const r = schema.safeParse(body);
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  throw new HttpError(
    400,
    `${issue.path.join(".") || "body"}: ${issue.message}`,
  );
}

export interface ServerHandle {
  port: number;
  /** 推一条最新状态（队列计数变化时由外部调用）。 */
  pushState(): void;
  /** 推一条任意消息（例如日程变化） */
  push(m: StreamMessage): void;
  /** 终端输出：只发给订阅了这个任务终端的连接 */
  pushPty(id: string, data: string): void;
  pushPtyState(id: string, terminal: TerminalInfo): void;
  close(): Promise<void>;
}

export function startServer(
  deps: ServerDeps,
  opts: { port: number },
): Promise<ServerHandle> {
  const { ledger, queue, config, token, version } = deps;

  /** 送进已有主对话的草稿：幂等键 → 任务，重发同一份不再说第二遍 */
  const continued = new Map<string, string>();

  const state = (): AgentState => ({
    paused: ledger.getPaused(),
    ...queue.counts(),
    decisions: ledger.pendingDecisionCount(),
    slack: deps.slackStatus(),
    calendar: deps.calendarStatus(),
    meegle: deps.meegleStatus?.() ?? { status: "off", detail: "未接入" },
    meegleBase: config.meegle?.projectKey
      ? `https://${config.meegle.host}/${config.meegle.projectKey}`
      : null,
    defaultModel: config.model,
    ...(deps.usage ? { usage: deps.usage() } : {}),
    ...(deps.slackInbox ? { slackInbox: deps.slackInbox() } : {}),
    ...(deps.weeklyReport ? { weeklyReport: deps.weeklyReport.status() } : {}),
    stories: ledger.stories(),
    version,
  });

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
    });
    res.end(JSON.stringify(body));
  };

  /** 只认侧边栏里的和 config.yaml 仓库下的 worktree，不让客户端拿路径读任意目录 */
  const knownWorktree = async (raw: string): Promise<string> => {
    const root = raw.replace(/\/+$/, "");
    const known = new Set((deps.branches?.() ?? []).map((b) => b.path));
    if (!known.has(root) && deps.worktrees)
      for (const w of await deps.worktrees.list()) known.add(w.path);
    if (!root || !known.has(root))
      throw new HttpError(404, "不认识这个 worktree");
    return root;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const header = req.headers.authorization ?? "";
    const bearer = header.startsWith("Bearer ") ? header.slice(7) : "";
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const path = url.pathname;
    const method = req.method ?? "GET";

    // claude 的钩子：用任务自己的 token。PreToolUse 无论出什么错都回 200 + 拒绝（非 2xx 时 claude 会放行）
    const hook = path.match(/^\/hooks\/([A-Za-z0-9-]+)\/([A-Za-z]+)$/);
    if (hook && method === "POST") {
      const event = hook[2];
      // 钩子不复用连接：空闲 5 秒的连接会被 Node 关掉，claude 恰好这时复用它，请求就丢了——
      // 表单落回终端里弹，PreToolUse 更会被当成放行
      res.setHeader("connection", "close");
      try {
        if (!deps.terminal) throw new Error("agentd 没有开终端模式");
        const body = JSON.parse(
          (await readBody(req, HOOK_BODY_LIMIT, "钩子请求体过大")).toString(
            "utf8",
          ) || "{}",
        ) as unknown;
        // claude 不等答复就断开了（Esc、进程退出）：让还挂着的处理（等你填表单）收掉
        const gone = new AbortController();
        res.once("close", () => gone.abort());
        return send(
          res,
          200,
          await deps.terminal.hook(hook[1], bearer, event, body, gone.signal),
        );
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return send(
          res,
          200,
          event === "PreToolUse"
            ? denyOutput(`agentd 处理钩子出错：${msg}`)
            : {},
        );
      }
    }
    // agent 工具（HTTP MCP）：同样用任务自己的 token
    const mcp = path.match(/^\/mcp\/([A-Za-z0-9-]+)$/);
    if (mcp) {
      const ctx = deps.terminal?.mcpContext(mcp[1], bearer) ?? null;
      if (!ctx) throw new HttpError(401, "unauthorized");
      const body = method === "POST" ? await readJson(req) : undefined;
      await handleMcp(ctx, req, res, body);
      return;
    }

    if (!bearer || !safeEqual(bearer, token))
      throw new HttpError(401, "unauthorized");

    if (path === "/api/state" && method === "GET")
      return send(res, 200, state());
    if (path === "/api/state" && method === "POST") {
      const { paused } = parse(stateBody, await readJson(req));
      const was = ledger.getPaused();
      ledger.setPaused(paused);
      // 暂停时也要走一遍：把还在排的标成「已暂停」
      if (was !== paused) queue.kick();
      const s = state();
      broadcast({ type: "state", state: s });
      return send(res, 200, s);
    }
    if (path === "/api/activity/dismiss" && method === "POST") {
      const { ids } = parse(dismissBody, await readJson(req));
      return send(res, 200, ledger.dismissActivity(ids));
    }
    if (path === "/api/activity" && method === "GET") {
      if (url.searchParams.has("failed"))
        return send(res, 200, ledger.openFailures());
      const before = url.searchParams.get("before");
      return send(
        res,
        200,
        ledger.listActivity({
          before: before === null ? undefined : Number(before),
          limit: intParam(url.searchParams.get("limit"), 50, 200),
          skipActions: url.searchParams.get("skip") === "action",
          tasksOnly: url.searchParams.get("only") === "task",
        }),
      );
    }
    if (path === "/api/tasks" && method === "GET") {
      if (url.searchParams.has("sidebar"))
        return send(res, 200, ledger.sidebarTasks());
      if (url.searchParams.has("unreviewed"))
        return send(res, 200, ledger.unreviewedTasks());
      const q = url.searchParams.get("q");
      const before = url.searchParams.get("before");
      if (q !== null || before !== null || url.searchParams.has("limit")) {
        return send(
          res,
          200,
          ledger.searchTasks({
            q: q ?? undefined,
            before: before ?? undefined,
            limit: intParam(url.searchParams.get("limit"), 50, 200),
          }),
        );
      }
      const status = (url.searchParams.get("status") ?? "")
        .split(",")
        .filter((s): s is TaskStatus => STATUSES.has(s as TaskStatus));
      return send(res, 200, ledger.listTasks({ status }));
    }
    if (path === "/api/tasks" && method === "POST") {
      const {
        prompt,
        workspace: wreq,
        slack,
        clientId,
        side,
        model,
      } = parse(createTaskBody, await readJson(req));
      // 同一份草稿发过了（卡顿时上次其实建成了，客户端没收到回应又点了一次）：还原来那条
      const sent = clientId
        ? (ledger.taskByClientId(clientId) ??
          ledger.getTask(continued.get(clientId) ?? ""))
        : null;
      if (sent) return send(res, 200, sent);
      const replyTarget = slack ? parseSlackPermalink(slack) : null;
      if (slack && !replyTarget)
        throw new HttpError(
          400,
          "Slack 链接看不懂：要「复制消息链接」得到的 https://xxx.slack.com/archives/… 链接",
        );
      // 话里说的是一个已经有主对话的需求：送进那条对话接着做，不另起会话
      const story =
        !side && !replyTarget && /\/story\/detail\/\d+/.test(prompt)
          ? objectKeyFor({ prompt, replyTarget })
          : null;
      const main = story ? ledger.mainTaskFor(story) : null;
      if (main) {
        try {
          const task = await continueMain(
            main,
            prompt,
            {
              ledger,
              queue,
              ...(deps.terminal?.say ? { say: deps.terminal.say } : {}),
              ...(deps.handoffTask ? { handoff: deps.handoffTask } : {}),
            },
            wreq ?? null,
          );
          if (clientId) continued.set(clientId, task.id);
          return send(res, 200, task);
        } catch (e) {
          throw new HttpError(409, e instanceof Error ? e.message : String(e));
        }
      }
      let workspace: Workspace | null = null;
      if (wreq) {
        if (!deps.worktrees) throw new HttpError(503, "没有接入 worktree");
        try {
          workspace = await claimWorkspace(wreq, {
            resolve: deps.worktrees.resolve,
          });
        } catch (e) {
          // 同一份草稿的另一个请求先建好了（新建 worktree 撞车之类）：不报错，还它那条
          const raced = clientId ? ledger.taskByClientId(clientId) : null;
          if (raced) return send(res, 200, raced);
          throw new HttpError(409, e instanceof Error ? e.message : String(e));
        }
      }
      // 认出挂在哪件事上（Slack 会话 / Meegle 工作项）：那件事上旧任务留下的待决定、待办、待过目都交给它，不再各挂一份
      const objectKey = side
        ? undefined
        : (objectKeyFor({ prompt, replyTarget }) ?? undefined);
      // 等 worktree 的时候同一份草稿的另一个请求可能已经建好了：落库前再查一次
      const raced = clientId ? ledger.taskByClientId(clientId) : null;
      if (raced) return send(res, 200, raced);
      const task = ledger.createTask({
        source: "adhoc",
        prompt,
        cwd: workspace?.path ?? config.defaultCwd,
        workspace,
        replyTarget,
        objectKey,
        clientId,
        side,
        model,
      });
      if (objectKey)
        takeOver(ledger, objectKey, task.id, `你另派了任务 ${task.id} 接着做`);
      queue.enqueue(task);
      return send(res, 201, task);
    }
    if (path === "/api/skills" && method === "GET") {
      // 给了任务就连它所在目录（worktree）的项目级 skill 一起列；新对话页还没有任务，直接给 worktree 路径
      const taskId = url.searchParams.get("task");
      const root = url.searchParams.get("path");
      const cwd = taskId
        ? (ledger.getTask(taskId)?.cwd ?? null)
        : root
          ? await knownWorktree(root)
          : null;
      return send(res, 200, await listSkills(cwd, undefined, deps.claudeCommands ?? (() => claudeCommands(config.claudePath))));
    }
    if (path === "/api/claude-sessions" && method === "GET") {
      return send(
        res,
        200,
        await listClaudeSessions({
          owned: ledger.sessionIds(),
          home: deps.claudeHome,
        }),
      );
    }
    if (path === "/api/claude-sessions/import" && method === "POST") {
      // 接一个在别处（自己开的终端里）跑过的 claude 会话：建个任务挂上它，带钩子 --resume 重起，
      // 往后跟 agentd 自己起的会话一样记账、过护栏。别让人在 shell 里自己 /resume：agentd 看不到
      if (!deps.terminal?.reopen) throw new HttpError(503, "没有开终端模式");
      const { sessionId } = parse(importSessionBody, await readJson(req));
      const owner = ledger
        .listTasks()
        .find((t) => t.sessionId === sessionId);
      if (owner) return send(res, 200, owner);
      const found = await findClaudeSession(sessionId, deps.claudeHome);
      if (!found) throw new HttpError(404, "找不到这个 claude 会话");
      // 会话在某个已知 worktree 里：挂上它，侧边栏归到那个 worktree 下面
      const wt = (await deps.worktrees?.list().catch(() => []))?.find(
        (w) => w.path === found.cwd,
      );
      const workspace: Workspace | null = wt
        ? {
            path: wt.path,
            repo: wt.repo,
            repoPath: wt.repoPath,
            branch: wt.branch,
            exists: true,
          }
        : null;
      const created = ledger.createTask({
        source: "adhoc",
        prompt: found.title,
        cwd: found.cwd,
        workspace,
      });
      // 之前聊过的补进执行日志，对话页从头看得到
      for (const m of readSessionMessages(found.path))
        ledger.appendTranscript(created.id, m);
      const at = new Date().toISOString();
      const task = ledger.updateTask(created.id, {
        status: "done",
        sessionId,
        startedAt: at,
        finishedAt: at,
        // 不是它替你干完的活，不进「待你处理」
        reviewedAt: at,
      });
      try {
        await deps.terminal.reopen(task.id);
      } catch (e) {
        // 起不来任务也留着：对话页里还能看历史、再发一句话重试
        ledger.updateTask(task.id, {
          error: e instanceof Error ? e.message : String(e),
        });
      }
      return send(res, 201, ledger.getTask(task.id) ?? task);
    }
    if (path === "/api/worktrees" && method === "GET") {
      if (!deps.worktrees) return send(res, 200, []);
      // 标上被哪个任务占着：客户端据此禁用，不用选了才报错
      const list = await deps.worktrees.list();
      return send(
        res,
        200,
        list.map((w) => ({
          ...w,
          busyTaskId: ledger.activeTasksIn(w.path)[0]?.id ?? null,
        })),
      );
    }
    if (path === "/api/worktrees/remove" && method === "POST") {
      if (!deps.worktrees?.remove)
        throw new HttpError(503, "没有接入 worktree");
      const body = parse(removeWorktreeBody, await readJson(req));
      if (ledger.activeTasksIn(body.path).length > 0)
        throw new HttpError(409, "这个 worktree 里还有任务在跑，先取消再删");
      try {
        await deps.worktrees.remove(body.path, body.force ?? false);
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
      return send(res, 200, ledger.dismissTasksIn(body.path));
    }
    if (path === "/api/slack/channel-meegle" && method === "GET") {
      const channel = url.searchParams.get("channel") ?? "";
      return send(res, 200, {
        meegleIds: deps.channelMeegleIds
          ? await deps.channelMeegleIds(channel)
          : [],
      });
    }
    if (path === "/api/open" && method === "POST") {
      if (!deps.worktrees) throw new HttpError(503, "没有接入 worktree");
      const body = parse(openBody, await readJson(req));
      try {
        await deps.worktrees.open(body.path, body.app);
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
      return send(res, 200, { ok: true });
    }
    if (path === "/api/attachments" && method === "POST") {
      if (!deps.attachmentsDir) throw new HttpError(503, "没有配置附件目录");
      let raw = "";
      try {
        raw = decodeURIComponent(String(req.headers["x-filename"] ?? ""));
      } catch {
        throw new HttpError(400, "x-filename 不是合法的 URI 编码");
      }
      const body = await readBody(
        req,
        MAX_ATTACHMENT_BYTES,
        `附件不能超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`,
      );
      if (body.length === 0) throw new HttpError(400, "附件是空的");
      const name = safeFileName(raw);
      const dir = join(deps.attachmentsDir, randomUUID());
      await mkdir(dir, { recursive: true });
      const file = join(dir, name);
      await writeFile(file, body, { mode: 0o600 });
      return send(res, 201, {
        path: file,
        name,
        size: body.length,
      } satisfies Attachment);
    }
    if (path === "/api/decisions" && method === "GET") {
      const status = url.searchParams.get("status");
      const taskId = url.searchParams.get("task") ?? undefined;
      return send(
        res,
        200,
        ledger.listDecisions({
          ...(status === "pending" ||
          status === "answered" ||
          status === "dismissed"
            ? { status }
            : {}),
          taskId,
        }),
      );
    }
    if (path === "/api/meegle" && method === "GET")
      return send(res, 200, deps.meegleItems?.() ?? []);
    if (path === "/api/meegle/refresh" && method === "POST") {
      if (!deps.refreshMeegle) throw new HttpError(503, "没有接入 Meegle");
      return send(res, 200, await deps.refreshMeegle());
    }
    if (path === "/api/meegle/system" && method === "POST") {
      if (!deps.setMeegleSystem) throw new HttpError(503, "没有接入 Meegle");
      const b = parse(meegleSystemBody, await readJson(req));
      return send(res, 200, await deps.setMeegleSystem(b.ids, b.system));
    }
    if (path === "/api/weekly-report" && method === "POST") {
      if (!deps.weeklyReport) throw new HttpError(503, "没有接入周报");
      const b = parse(meegleDevBody, await readJson(req));
      let t: Task;
      try {
        t = deps.weeklyReport.start(b.instruction?.trim() || null);
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
      broadcast({ type: "state", state: state() });
      return send(res, 201, t);
    }
    if (path === "/api/things/finish" && method === "POST") {
      const b = parse(finishThingBody, await readJson(req));
      if (!b.storyId && !b.taskIds.length && !b.todoIds.length)
        throw new HttpError(400, "没有要完成的事");
      try {
        const r = finishThing(ledger, b);
        return send(res, 200, { ...r, stories: ledger.stories() });
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    const storyAct = path.match(/^\/api\/stories\/(\d+)\/(finish|reopen)$/);
    if (storyAct && method === "POST") {
      try {
        const r =
          storyAct[2] === "finish"
            ? finishStory(ledger, storyAct[1])
            : (reopenStory(ledger, storyAct[1]), { kept: 0 });
        return send(res, 200, { ...r, stories: ledger.stories() });
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    const meegleSched = path.match(/^\/api\/meegle\/(\d+)\/schedule$/);
    if (meegleSched && method === "POST") {
      if (!deps.startMeegleSchedule)
        throw new HttpError(503, "没有接入 Meegle");
      try {
        return send(res, 201, deps.startMeegleSchedule(meegleSched[1]));
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    const meegleDev = path.match(/^\/api\/meegle\/(\d+)\/develop$/);
    if (meegleDev && method === "POST") {
      if (!deps.startMeegleDev) throw new HttpError(503, "没有接入 Meegle");
      const b = parse(meegleDevBody, await readJson(req));
      try {
        return send(
          res,
          201,
          await deps.startMeegleDev(
            meegleDev[1],
            b.instruction?.trim() || null,
          ),
        );
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    if (path === "/api/branches" && method === "GET")
      return send(res, 200, deps.branches?.() ?? []);
    // worktree 里未提交的改动
    if (
      (path === "/api/changes" ||
        path === "/api/changes/committed" ||
        path === "/api/changes/diff") &&
      method === "GET"
    ) {
      const root = await knownWorktree(url.searchParams.get("path") ?? "");
      try {
        if (path === "/api/changes")
          return send(res, 200, await listChanges(root));
        if (path === "/api/changes/committed") {
          // 基准分支名只认普通的分支名，挡住 -xxx 这种会被 git 当成选项的
          const base = url.searchParams.get("base")?.trim() || null;
          if (base && !/^[\w][\w./-]*$/.test(base))
            throw new HttpError(400, "base 不是合法的分支名");
          return send(res, 200, await listCommitted(root, base));
        }
        const file = safeRelative(url.searchParams.get("file") ?? "");
        if (!file)
          throw new HttpError(400, "file 必须是 worktree 里的相对路径");
        const since = url.searchParams.get("since");
        if (since) {
          const old = url.searchParams.get("old");
          const oldFile = old ? safeRelative(old) : null;
          if (old && !oldFile)
            throw new HttpError(400, "old 必须是 worktree 里的相对路径");
          return send(
            res,
            200,
            await committedDiff(root, file, since, oldFile),
          );
        }
        return send(res, 200, await fileDiff(root, file));
      } catch (e) {
        if (e instanceof HttpError) throw e;
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    if (path === "/api/calendar" && method === "GET")
      return send(res, 200, deps.calendarEvents());
    if (path === "/api/todos" && method === "GET") {
      const status = url.searchParams.get("status");
      return send(
        res,
        200,
        ledger.listTodos(
          status === "open" || status === "done" ? { status } : undefined,
        ),
      );
    }
    if (path === "/api/todos" && method === "POST") {
      const b = parse(createTodoBody, await readJson(req));
      const d = b.decisionId ? ledger.getDecision(b.decisionId) : null;
      if (b.decisionId && !d) throw new HttpError(404, "这条待你决定不存在");
      if (b.taskId && !ledger.getTask(b.taskId))
        throw new HttpError(404, "任务不存在");
      return send(
        res,
        201,
        ledger.createTodo({
          taskId: d?.taskId ?? b.taskId ?? null,
          title: b.title,
          detail: b.detail || null,
          link: b.link || d?.replyTarget?.permalink || null,
          due: b.due || null,
          replyTarget: d?.replyTarget ?? null,
          remindAt: isoUtc(b.remindAt),
        }),
      );
    }
    const todo = path.match(/^\/api\/todos\/([^/]+)$/);
    if (todo && method === "POST") {
      const b = parse(todoActionBody, await readJson(req));
      try {
        const tid = decodeURIComponent(todo[1]);
        if (b.action === "run")
          return send(
            res,
            200,
            await deps.runTodo(tid, b.instruction ?? null, b.workspace ?? null),
          );
        if (b.action === "remind") {
          const t = ledger.setTodoRemind(tid, isoUtc(b.remindAt));
          if (!t) throw new Error("这条待办已经勾掉了");
          return send(res, 200, t);
        }
        if (b.action === "reopen") {
          const t = ledger.reopenTodo(tid);
          if (!t) throw new Error("这条待办没有勾掉");
          return send(res, 200, t);
        }
        return send(res, 200, await deps.completeTodo(tid, b.reply ?? null));
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    const decision = path.match(/^\/api\/decisions\/([^/]+)$/);
    if (decision && method === "POST") {
      const body = parse(answerBody, await readJson(req));
      try {
        const d = await deps.answerDecision(
          decodeURIComponent(decision[1]),
          body.action === "develop" && body.openAnswers
            ? {
                action: body.action,
                text: body.text,
                openAnswers: body.openAnswers,
              }
            : { action: body.action, text: body.text ?? null },
          body.action === "develop" ? (body.workspace ?? null) : null,
        );
        broadcast({ type: "state", state: state() });
        return send(res, 200, d);
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    if (path === "/api/terminals" && method === "GET") {
      if (!deps.terminal) throw new HttpError(503, "没有开终端模式");
      const cwd = url.searchParams.get("cwd");
      return send(
        res,
        200,
        cwd
          ? deps.terminal.shellsIn(cwd)
          : deps.terminal.sessions(url.searchParams.get("task")),
      );
    }
    if (path === "/api/terminals" && method === "POST") {
      if (!deps.terminal) throw new HttpError(503, "没有开终端模式");
      const b = parse(openShellBody, await readJson(req));
      if (b.taskId && !ledger.getTask(b.taskId))
        throw new HttpError(404, "任务不存在");
      try {
        return send(
          res,
          201,
          deps.terminal.openShell({
            taskId: b.taskId ?? null,
            cwd: b.cwd ?? null,
            cols: b.cols,
            rows: b.rows,
            command: b.command,
          }),
        );
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
    }
    const termOne = path.match(/^\/api\/terminals\/([A-Za-z0-9-]+)(\/close)?$/);
    if (
      termOne &&
      ((termOne[2] && method === "POST") ||
        (!termOne[2] && method === "DELETE"))
    ) {
      if (!deps.terminal) throw new HttpError(503, "没有开终端模式");
      const id = termOne[1];
      if (termOne[2]) await deps.terminal.close(id);
      else {
        if (ledger.getTask(id))
          throw new HttpError(409, "任务的 claude 终端不能移除，只能关掉");
        await deps.terminal.remove(id);
      }
      return send(res, 200, { ok: true });
    }
    const closeTerm = path.match(/^\/api\/tasks\/([^/]+)\/terminal\/close$/);
    if (closeTerm && method === "POST") {
      if (!deps.terminal) throw new HttpError(503, "没有开终端模式");
      await deps.terminal.close(decodeURIComponent(closeTerm[1]));
      return send(res, 200, { ok: true });
    }
    const openTerm = path.match(/^\/api\/tasks\/([^/]+)\/terminal\/open$/);
    if (openTerm && method === "POST") {
      if (!deps.terminal?.reopen) throw new HttpError(503, "没有开终端模式");
      const id = decodeURIComponent(openTerm[1]);
      if (!ledger.getTask(id)) throw new HttpError(404, "任务不存在");
      try {
        return send(res, 200, {
          ok: true,
          result: await deps.terminal.reopen(id),
        });
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    const stopBg = path.match(/^\/api\/tasks\/([^/]+)\/background\/stop$/);
    if (stopBg && method === "POST") {
      if (!deps.terminal?.stopBackground)
        throw new HttpError(503, "没有开终端模式");
      const id = decodeURIComponent(stopBg[1]);
      if (!ledger.getTask(id)) throw new HttpError(404, "任务不存在");
      try {
        await deps.terminal.stopBackground(id);
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
      return send(res, 200, { ok: true });
    }
    const msgRoute = path.match(/^\/api\/tasks\/([^/]+)\/message$/);
    if (msgRoute && method === "POST") {
      if (!deps.terminal?.say) throw new HttpError(503, "没有开终端模式");
      const id = decodeURIComponent(msgRoute[1]);
      const body = parse(messageBody, await readJson(req));
      if (!ledger.getTask(id)) throw new HttpError(404, "任务不存在");
      if ("keys" in body) {
        if (!deps.terminal.info(id)?.alive)
          throw new HttpError(409, "claude 没在运行");
        if (
          body.dialog !== undefined &&
          ledger.getTask(id)?.terminalDialog?.at !== body.dialog
        )
          throw new HttpError(409, "这个框已经变了，看一眼现在问的是什么");
        deps.terminal.input(id, body.keys);
        return send(res, 200, { ok: true, result: "sent" });
      }
      try {
        return send(res, 200, {
          ok: true,
          result: await deps.terminal.say(id, body.text),
        });
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    const confirmRoute = path.match(/^\/api\/tasks\/([^/]+)\/confirm$/);
    if (confirmRoute && method === "POST") {
      if (!deps.terminal?.confirm) throw new HttpError(503, "没有开终端模式");
      const id = decodeURIComponent(confirmRoute[1]);
      const { allow, edited, form } = parse(confirmBody, await readJson(req));
      if (!ledger.getTask(id)) throw new HttpError(404, "任务不存在");
      try {
        deps.terminal.confirm(id, allow, edited, form);
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
      return send(res, 200, { ok: true, task: ledger.getTask(id)! });
    }
    const modelRoute = path.match(/^\/api\/tasks\/([^/]+)\/model$/);
    if (modelRoute && method === "POST") {
      const id = decodeURIComponent(modelRoute[1]);
      const { model } = parse(modelBody, await readJson(req));
      if (!ledger.getTask(id)) throw new HttpError(404, "任务不存在");
      ledger.updateTask(id, { model });
      const applied = (await deps.terminal?.switchModel?.(id)) ?? "next-run";
      return send(res, 200, { task: ledger.getTask(id)!, applied });
    }
    const handoff = path.match(/^\/api\/tasks\/([^/]+)\/handoff$/);
    if (handoff && method === "POST") {
      if (!deps.handoffTask) throw new HttpError(503, "没有接入 worktree");
      const id = decodeURIComponent(handoff[1]);
      const body = parse(handoffBody, await readJson(req));
      if (!ledger.getTask(id)) throw new HttpError(404, "任务不存在");
      try {
        const task = await deps.handoffTask(
          id,
          body.workspace,
          body.note ?? null,
        );
        broadcast({ type: "state", state: state() });
        return send(res, 201, task);
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    const dismiss = path.match(/^\/api\/tasks\/([^/]+)\/dismiss$/);
    if (dismiss && method === "POST") {
      const id = decodeURIComponent(dismiss[1]);
      if (!ledger.getTask(id)) throw new HttpError(404, "任务不存在");
      try {
        return send(res, 200, ledger.dismissTask(id));
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    if (path === "/api/tasks/review" && method === "POST") {
      const body = (await readJson(req)) as { ids?: unknown };
      const ids = Array.isArray(body?.ids)
        ? body.ids.filter((x): x is string => typeof x === "string")
        : [];
      if (ids.length === 0) throw new HttpError(400, "ids 不能为空");
      return send(res, 200, ledger.reviewTasks(ids));
    }
    const finish = path.match(/^\/api\/tasks\/([^/]+)\/finish$/);
    if (finish && method === "POST") {
      const id = decodeURIComponent(finish[1]);
      if (!ledger.getTask(id)) throw new HttpError(404, "任务不存在");
      try {
        return send(res, 200, ledger.finishWaiting(id));
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    const reopen = path.match(/^\/api\/tasks\/([^/]+)\/reopen$/);
    if (reopen && method === "POST") {
      const id = decodeURIComponent(reopen[1]);
      if (!ledger.getTask(id)) throw new HttpError(404, "任务不存在");
      try {
        return send(res, 200, ledger.reopenTask(id));
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    const cancel = path.match(/^\/api\/tasks\/([^/]+)\/cancel$/);
    if (cancel && method === "POST")
      return send(res, 200, {
        ok: queue.cancel(decodeURIComponent(cancel[1])),
      });
    // 你按 Esc 停下它：在跑就打断这一轮；在排队、压缩上下文、启动，就取消（没送到的话留在任务上）
    const interrupt = path.match(/^\/api\/tasks\/([^/]+)\/interrupt$/);
    if (interrupt && method === "POST") {
      const id = decodeURIComponent(interrupt[1]);
      const t = ledger.getTask(id);
      if (!t) throw new HttpError(404, "任务不存在");
      if (t.waitingBackground)
        throw new HttpError(409, "它刚做完这一步，在等后台任务");
      if (t.status === "running" && deps.terminal?.interrupt?.(id))
        return send(res, 200, { ok: true, result: "interrupted" });
      if ((t.status !== "running" && t.status !== "queued") || !queue.cancel(id))
        throw new HttpError(409, "它已经停下了");
      return send(res, 200, { ok: true, result: "cancelled" });
    }
    const retry = path.match(/^\/api\/tasks\/([^/]+)\/retry$/);
    if (retry && method === "POST") {
      const id = decodeURIComponent(retry[1]);
      if (!ledger.getTask(id)) throw new HttpError(404, "任务不存在");
      try {
        return send(
          res,
          200,
          await retryTask(id, {
            ledger,
            enqueue: (t) => queue.enqueue(t),
            closeTerminal: deps.terminal?.close,
          }),
        );
      } catch (e) {
        throw new HttpError(409, e instanceof Error ? e.message : String(e));
      }
    }
    const transcript = path.match(/^\/api\/tasks\/([^/]+)\/transcript$/);
    if (transcript && method === "GET") {
      const id = decodeURIComponent(transcript[1]);
      if (!ledger.getTask(id)) throw new HttpError(404, "任务不存在");
      const page = await ledger.readTranscript(id, {
        offset: intParam(
          url.searchParams.get("offset"),
          0,
          Number.MAX_SAFE_INTEGER,
        ),
        limit: intParam(url.searchParams.get("limit"), 100, 5000),
      });
      return send(res, 200, { ...page, entries: page.entries.map(slimEntry) });
    }
    const detail = path.match(/^\/api\/tasks\/([^/]+)$/);
    if (detail && method === "GET") {
      const id = decodeURIComponent(detail[1]);
      const task = ledger.getTask(id);
      if (!task) throw new HttpError(404, "任务不存在");
      return send(res, 200, {
        task,
        actions: ledger.listActions(id),
        transcriptTotal: ledger.transcriptTotal(id),
        terminal: deps.terminal?.info(id) ?? null,
      } satisfies TaskDetail);
    }
    throw new HttpError(404, "not found");
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (e instanceof HttpError) send(res, e.status, { error: e.message });
      else
        send(res, 500, { error: e instanceof Error ? e.message : String(e) });
    });
  });

  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set<WebSocket>();
  const broadcast = (m: StreamMessage) => {
    const data = JSON.stringify(m);
    for (const c of clients) if (c.readyState === c.OPEN) c.send(data);
  };
  const off = ledger.onChange((m) => {
    broadcast(m.type === "transcript" ? { ...m, entry: slimEntry(m.entry) } : m);
    if (m.type === "task" || m.type === "decision")
      broadcast({ type: "state", state: state() });
  });

  /** 每个任务终端的订阅者：终端输出只发给它们 */
  const ptyWatchers = new Map<string, Set<WebSocket>>();
  const sendTo = (ws: WebSocket, m: StreamMessage) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
  };
  const onClientMessage = (ws: WebSocket, m: ClientMessage) => {
    const term = deps.terminal;
    if (!term || typeof m?.id !== "string") return;
    const id = m.id;
    if (m.type === "pty-subscribe") {
      const set = ptyWatchers.get(id) ?? new Set<WebSocket>();
      set.add(ws);
      ptyWatchers.set(id, set);
      sendTo(ws, { type: "pty", id, data: term.replay(id), reset: true });
      sendTo(ws, {
        type: "pty-state",
        id,
        terminal: term.info(id) ?? { alive: false },
      });
    } else if (m.type === "pty-unsubscribe") ptyWatchers.get(id)?.delete(ws);
    else if (m.type === "pty-input" && typeof m.data === "string")
      term.input(id, m.data);
    else if (m.type === "pty-resize") {
      const cols = Math.floor(Number(m.cols));
      const rows = Math.floor(Number(m.rows));
      if (cols >= 10 && rows >= 3 && cols <= MAX_COLS && rows <= MAX_COLS)
        term.resize(id, cols, rows);
    }
  };
  const pushPty = (id: string, m: StreamMessage) => {
    for (const ws of ptyWatchers.get(id) ?? []) sendTo(ws, m);
  };

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const t = url.searchParams.get("token") ?? "";
    if (url.pathname !== "/api/stream" || !safeEqual(t, token)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      clients.add(ws);
      ws.on("close", () => {
        clients.delete(ws);
        for (const set of ptyWatchers.values()) set.delete(ws);
      });
      ws.on("message", (raw) => {
        let m: ClientMessage;
        try {
          m = JSON.parse(String(raw)) as ClientMessage;
        } catch {
          return;
        }
        onClientMessage(ws, m);
      });
      ws.send(
        JSON.stringify({
          type: "state",
          state: state(),
        } satisfies StreamMessage),
      );
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", (e: NodeJS.ErrnoException) => {
      off();
      reject(
        e.code === "EADDRINUSE"
          ? new Error(`端口 ${opts.port} 已被占用，可能已有一个 agentd 在运行`)
          : e,
      );
    });
    server.listen(opts.port, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : opts.port;
      resolve({
        port,
        pushState: () => broadcast({ type: "state", state: state() }),
        push: broadcast,
        pushPty: (id, data) => pushPty(id, { type: "pty", id, data }),
        // 终端起来 / 退出：所有连接都知道（详情页据此切换），订阅者顺带拿到
        pushPtyState: (id, terminal) =>
          broadcast({ type: "pty-state", id, terminal }),
        close: () =>
          new Promise<void>((done) => {
            off();
            for (const c of clients) c.terminate();
            wss.close();
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}
