import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  createReadStream,
  existsSync,
  readFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  Action,
  ActivityItem,
  ActionStatus,
  ActivityKind,
  Decision,
  Learned,
  LearnedOrigin,
  OpenQuestion,
  PendingConfirm,
  QueuedFor,
  TerminalDialog,
  WokenBy,
  ReplyTarget,
  MeegleCommentTarget,
  SlackTrigger,
  StreamMessage,
  StoryInfo,
  Task,
  TaskSource,
  ReleaseWatch,
  Todo,
  TaskStatus,
  TranscriptEntry,
  Workspace,
} from "@personal-agent/protocol";
import {
  namedStoryIn,
  storyIdOf,
  storyOfNewTodo,
  todoText,
} from "../todo-thread.js";
import { withUndelivered } from "../notes.js";
import { readLines } from "../lines.js";
import { findToolResults, type ToolResult } from "../tool-result.js";
import type { Paths } from "../paths.js";
import { INDEXES, MIGRATIONS, SCHEMA } from "./schema.js";

/** 可能有东西可学的一次互动 */
export type LearnPayload =
  /** 你回答了一张卡 */
  | { kind: "decision"; decisionId: string }
  /** 你在对话里说了一句；before 是它上一轮的回复 */
  | { kind: "chat"; taskId: string; text: string; before: string | null }
  /** 它要发的消息你改了才放行 */
  | { kind: "edit"; taskId: string; before: string; after: string }
  /** 它替你回了同事：过一会看你有没有在后面更正 */
  | {
      kind: "followup";
      taskId: string;
      target: { channel: string; threadTs: string | null };
      sentTs: string;
      text: string;
    };

export interface LearnSignal {
  id: number;
  key: string;
  payload: LearnPayload;
  attempts: number;
}

/** 任务在等的一项审批 */
export interface ApprovalWait {
  taskId: string;
  business: string;
  key: string;
  /** 审批单链接，只用来给 agent 和你看 */
  url: string | null;
  /** 登记时对象的版本；新建的为 null */
  baseVersion: number | null;
  at: string;
}

/** 任务提的、在盯合入和部署的 MR */
export interface MrWait {
  taskId: string;
  url: string;
  /** 合入后要等哪些环境、哪些地区部署；空数组表示合入就算完 */
  deploys: { env: string; regions: string[] }[];
  /** 要部署的应用；仓库不分应用时为空 */
  apps: string[];
  /** 对应的 Meegle 工作项 */
  itemIds: string[];
  /** 已经告诉过它的：失败的流水线 / job 链接、部署完的环境（env:<名字>） */
  reported: string[];
  at: string;
}

export const OUTPUT_LIMIT = 20000;
export const INTERRUPTED_ERROR = "agentd 重启，任务中断";

type TaskPatch = Partial<
  Pick<
    Task,
    | "status"
    | "summary"
    | "result"
    | "error"
    | "sessionId"
    | "costUsd"
    | "startedAt"
    | "finishedAt"
    | "resumePrompt"
    | "model"
    | "waitingFor"
    | "dismissedAt"
    | "pendingConfirm"
    | "terminalDialog"
    | "waitingBackground"
    | "queuedFor"
    | "contextTokens"
    | "reviewedAt"
    | "wokenBy"
    | "commentTarget"
  >
>;
type NewAction = Omit<
  Action,
  "id" | "at" | "outputTruncated" | "link" | "status" | "toolUseId"
> & { toolUseId?: string | null };
type StartAction = Pick<
  Action,
  "taskId" | "kind" | "tool" | "inputSummary" | "input"
> & { toolUseId: string };
type Row = Record<string, unknown>;

/** 你手动记为完成之前的样子：撤回完成时照着恢复 */
interface UndoState {
  status: TaskStatus;
  waitingFor: string | null;
  finishedAt: string | null;
  /** 顺带勾掉的、它留给你的待办 */
  todoIds: string[];
  /** 顺带不再盯的审批 */
  approvalWaits: ApprovalWait[];
}

const TASK_COLUMNS: Record<keyof TaskPatch, string> = {
  status: "status",
  summary: "summary",
  result: "result",
  error: "error",
  sessionId: "session_id",
  costUsd: "cost_usd",
  startedAt: "started_at",
  finishedAt: "finished_at",
  resumePrompt: "resume_prompt",
  model: "model",
  waitingFor: "waiting_for",
  dismissedAt: "dismissed_at",
  pendingConfirm: "pending_confirm",
  terminalDialog: "terminal_dialog",
  waitingBackground: "waiting_background",
  queuedFor: "queued_for",
  contextTokens: "context_tokens",
  reviewedAt: "reviewed_at",
  wokenBy: "woken_by",
  commentTarget: "comment_target",
};

const FINAL_ACTIVITY: Partial<Record<TaskStatus, ActivityKind>> = {
  done: "task_done",
  waiting_reply: "task_waiting",
  waiting_you: "task_waiting_you",
  failed: "task_failed",
  cancelled: "task_cancelled",
};

/** 了结了的任务：能从侧边栏移除 */
const SETTLED: TaskStatus[] = [
  "done",
  "failed",
  "cancelled",
  "waiting_reply",
  "waiting_decision",
  "waiting_you",
];
const SIDEBAR_BACKFILL_MS = 3 * 24 * 3600 * 1000;
/** 侧边栏最多给这么多条（新的在前） */
export const SIDEBAR_LIMIT = 300;

const URL_RE = /https?:\/\/[^\s"'<>)\]]+/;

const now = () => new Date().toISOString();

/** 私信等回复最多挂这么久，过了就当不等了 */
export const REPLY_WAIT_MAX_AGE_MS = 7 * 24 * 3600_000;

function toTask(r: Row): Task {
  return {
    id: r.id as string,
    source: r.source as TaskSource,
    objectKey: (r.object_key as string | null) ?? null,
    prompt: r.prompt as string,
    status: r.status as TaskStatus,
    summary: (r.summary as string | null) ?? null,
    result: (r.result as string | null) ?? null,
    error: (r.error as string | null) ?? null,
    sessionId: (r.session_id as string | null) ?? null,
    resumePrompt: (r.resume_prompt as string | null) ?? null,
    trigger: r.trigger
      ? (JSON.parse(r.trigger as string) as SlackTrigger)
      : null,
    replyTarget: r.reply_target
      ? (JSON.parse(r.reply_target as string) as ReplyTarget)
      : null,
    commentTarget: toCommentTarget(r),
    cwd: r.cwd as string,
    workspace: r.workspace
      ? (JSON.parse(r.workspace as string) as Workspace)
      : null,
    model: (r.model as string | null) ?? null,
    waitingFor: (r.waiting_for as string | null) ?? null,
    dismissedAt: (r.dismissed_at as string | null) ?? null,
    pendingConfirm: r.pending_confirm
      ? (JSON.parse(r.pending_confirm as string) as PendingConfirm)
      : null,
    terminalDialog: r.terminal_dialog
      ? (JSON.parse(r.terminal_dialog as string) as TerminalDialog)
      : null,
    waitingBackground: (r.waiting_background as string | null) ?? null,
    queuedFor: (r.queued_for as QueuedFor | null) ?? null,
    contextTokens: (r.context_tokens as number | null) ?? null,
    reviewedAt: (r.reviewed_at as string | null) ?? null,
    wokenBy: r.woken_by ? (JSON.parse(r.woken_by as string) as WokenBy) : null,
    undoStatus: r.undo_state
      ? (JSON.parse(r.undo_state as string) as UndoState).status
      : null,
    fullEnv: Number(r.full_env ?? 0) === 1,
    side: Number(r.side ?? 0) === 1,
    costUsd: (r.cost_usd as number | null) ?? null,
    createdAt: r.created_at as string,
    startedAt: (r.started_at as string | null) ?? null,
    finishedAt: (r.finished_at as string | null) ?? null,
  };
}

const toCommentTarget = (r: Row): MeegleCommentTarget | null =>
  r.comment_target
    ? (JSON.parse(r.comment_target as string) as MeegleCommentTarget)
    : null;

function toAction(r: Row): Action {
  return {
    id: Number(r.id),
    taskId: r.task_id as string,
    kind: r.kind as Action["kind"],
    tool: r.tool as string,
    toolUseId: (r.tool_use_id as string | null) ?? null,
    status: (Number(r.blocked) === 1
      ? "blocked"
      : ((r.status as ActionStatus | null) ?? "ok")) as ActionStatus,
    inputSummary: r.input_summary as string,
    input: r.input as string,
    output: (r.output as string | null) ?? null,
    outputTruncated: Number(r.output_truncated) === 1,
    link: (r.link as string | null) ?? null,
    blocked: Number(r.blocked) === 1,
    blockReason: (r.block_reason as string | null) ?? null,
    at: r.at as string,
  };
}

/** 谁找你：私信对方 / #频道，从任务的 trigger 里取 */
function fromOf(trigger: unknown): string | null {
  if (typeof trigger !== "string" || !trigger) return null;
  const t = JSON.parse(trigger) as SlackTrigger;
  return t.isDm
    ? t.userName || t.channelName || null
    : t.channelName
      ? `#${t.channelName}`
      : null;
}

/** 老数据存的是纯字符串数组（只有问题、没有选项） */
function parseOpenQuestions(raw: string): OpenQuestion[] {
  const arr = JSON.parse(raw) as (string | OpenQuestion)[];
  return arr.map((q) =>
    typeof q === "string"
      ? { question: q, options: [] }
      : {
          question: q.question,
          options: q.options ?? [],
          ...(q.blocking ? { blocking: true } : {}),
        },
  );
}

function toDecision(r: Row): Decision {
  const commentTarget = toCommentTarget(r);
  return {
    id: r.id as string,
    taskId: r.task_id as string,
    source: (r.task_source as TaskSource | null | undefined) ?? null,
    from:
      fromOf(r.task_trigger) ??
      (commentTarget?.to.map((p) => p.name).join("、") || null),
    question: r.question as string,
    context: r.context as string,
    suggestion: (r.suggestion as string | null) ?? null,
    replyTarget: r.reply_target
      ? (JSON.parse(r.reply_target as string) as ReplyTarget)
      : null,
    commentTarget,
    workspace: r.workspace
      ? (JSON.parse(r.workspace as string) as Workspace)
      : null,
    openQuestions: r.open_questions
      ? parseOpenQuestions(r.open_questions as string)
      : [],
    status: r.status as Decision["status"],
    answer: r.answer
      ? (JSON.parse(r.answer as string) as Decision["answer"])
      : null,
    createdAt: r.created_at as string,
    answeredAt: (r.answered_at as string | null) ?? null,
  };
}

function toActivity(r: Row): ActivityItem {
  return {
    id: Number(r.id),
    at: r.at as string,
    kind: r.kind as ActivityKind,
    taskId: (r.task_id as string | null) ?? null,
    source: (r.task_source as TaskSource | null | undefined) ?? null,
    text: r.text as string,
    link: (r.link as string | null) ?? null,
    dismissed: Boolean(r.dismissed),
  };
}

function toTodo(r: Row): Todo {
  return {
    id: r.id as string,
    taskId: (r.task_id as string | null) ?? null,
    source: (r.task_source as TaskSource | null | undefined) ?? null,
    from: fromOf(r.task_trigger),
    title: r.title as string,
    detail: (r.detail as string | null) ?? null,
    link: (r.link as string | null) ?? null,
    due: (r.due as string | null) ?? null,
    remindAt: (r.remind_at as string | null) ?? null,
    remindedAt: (r.reminded_at as string | null) ?? null,
    storyId: (r.story_id as string | null) ?? null,
    replyTarget: r.reply_target
      ? (JSON.parse(r.reply_target as string) as ReplyTarget)
      : null,
    work: r.work_task_id
      ? {
          taskId: r.work_task_id as string,
          status: r.work_status as TaskStatus,
          summary: (r.work_summary as string | null) ?? null,
          result: (r.work_result as string | null) ?? null,
          error: (r.work_error as string | null) ?? null,
          finishedAt: (r.work_finished_at as string | null) ?? null,
          workspacePath: r.work_workspace
            ? (JSON.parse(r.work_workspace as string) as Workspace).path
            : null,
        }
      : null,
    release: r.release_watch
      ? (JSON.parse(r.release_watch as string) as ReleaseWatch)
      : null,
    status: r.status as Todo["status"],
    createdAt: r.created_at as string,
    doneAt: (r.done_at as string | null) ?? null,
  };
}

const TODO_SELECT = `SELECT d.*, t.source AS task_source, t.trigger AS task_trigger,
  w.status AS work_status, w.summary AS work_summary, w.result AS work_result, w.error AS work_error, w.finished_at AS work_finished_at, w.workspace AS work_workspace
  FROM todos d LEFT JOIN tasks t ON t.id = d.task_id LEFT JOIN tasks w ON w.id = d.work_task_id`;
const ACTIVITY_SELECT =
  "SELECT a.*, t.source AS task_source FROM activity a LEFT JOIN tasks t ON t.id = a.task_id";
const DECISION_SELECT =
  "SELECT d.*, t.source AS task_source, t.trigger AS task_trigger FROM decisions d LEFT JOIN tasks t ON t.id = d.task_id";

function toLearned(r: Row): Learned {
  return {
    id: r.id as string,
    kind: r.kind as Learned["kind"],
    title: r.title as string,
    body: r.body as string,
    status: r.status as Learned["status"],
    origin: JSON.parse(r.origin as string) as LearnedOrigin,
    uses: Number(r.uses),
    lastUsedAt: (r.last_used_at as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
  };
}

export class Ledger {
  private listeners = new Set<(m: StreamMessage) => void>();

  private constructor(
    private db: DatabaseSync,
    private paths: Paths,
  ) {}

  static open(p: Paths): Ledger {
    const db = new DatabaseSync(p.ledger);
    db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    db.exec(SCHEMA);
    for (const [table, column, def] of MIGRATIONS) {
      const cols = (
        db.prepare(`PRAGMA table_info(${table})`).all() as Row[]
      ).map((c) => c.name);
      if (cols.includes(column)) continue;
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${def}`);
      // 侧边栏常驻任务上线前的老任务：三天前就了结的不进侧边栏（历史里照样查得到），免得一上来几百条
      if (table === "tasks" && column === "dismissed_at") {
        db.prepare(
          `UPDATE tasks SET dismissed_at = ? WHERE status IN (${SETTLED.map(() => "?").join(",")}) AND COALESCE(finished_at, created_at) < ?`,
        ).run(
          now(),
          ...SETTLED,
          new Date(Date.now() - SIDEBAR_BACKFILL_MS).toISOString(),
        );
      }
      // 「待你处理」要你确认才算完成之前做完的老任务：今天以前的直接算看过，今天做完的留给你过目
      if (table === "tasks" && column === "reviewed_at") {
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        db.prepare(
          "UPDATE tasks SET reviewed_at = COALESCE(finished_at, created_at) WHERE status = 'done' AND COALESCE(finished_at, created_at) < ?",
        ).run(today.toISOString());
      }
    }
    db.exec(INDEXES);
    // Slack 消息处理完不进「待你处理」：之前留在里面的直接算看过
    db.exec(
      "UPDATE tasks SET reviewed_at = COALESCE(finished_at, created_at) WHERE source = 'slack' AND status = 'done' AND reviewed_at IS NULL",
    );
    // agentd 重启时 claude 终端都没了，上次没点的确认框不再等
    db.exec(
      "UPDATE tasks SET pending_confirm = NULL WHERE pending_confirm IS NOT NULL",
    );
    db.exec(
      "UPDATE tasks SET waiting_background = NULL WHERE waiting_background IS NOT NULL",
    );
    // 排队原因是上次运行时的，重新入队后再判定
    db.exec(
      "UPDATE tasks SET queued_for = NULL WHERE queued_for IS NOT NULL",
    );
    db.exec(
      "UPDATE tasks SET terminal_dialog = NULL WHERE terminal_dialog IS NOT NULL",
    );
    const ledger = new Ledger(db, p);
    ledger.fillTodoStories();
    return ledger;
  }

  /** 存需求号之前记下的待办：能认出来的补上 */
  private fillTodoStories(): void {
    const st = this.db.prepare("UPDATE todos SET story_id = ? WHERE id = ?");
    for (const x of this.listTodos({ status: "open" })) {
      if (x.storyId) continue;
      const id = storyOfNewTodo(
        x.taskId ? this.getTask(x.taskId) : null,
        todoText(x),
      );
      if (id) st.run(id, x.id);
    }
  }

  close(): void {
    this.db.close();
  }

  onChange(listener: (m: StreamMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(m: StreamMessage): void {
    for (const l of this.listeners) {
      try {
        l(m);
      } catch {
        // 监听方出错不影响记账
      }
    }
  }

  /** 给流水 / 决定的行补上所属任务的来源（task_source 列），客户端据此按来源分类。 */
  private withSource(r: Row): Row {
    const t = r.task_id
      ? (this.db
          .prepare("SELECT source, trigger FROM tasks WHERE id = ?")
          .get(r.task_id as string) as Row | undefined)
      : undefined;
    return {
      ...r,
      task_source: t?.source ?? null,
      task_trigger: t?.trigger ?? null,
    };
  }

  private addActivity(
    kind: ActivityKind,
    taskId: string | null,
    text: string,
    link: string | null = null,
  ): ActivityItem {
    const r = this.db
      .prepare(
        "INSERT INTO activity (at, kind, task_id, text, link) VALUES (?, ?, ?, ?, ?) RETURNING *",
      )
      .get(now(), kind, taskId, text, link) as Row;
    const item = toActivity(this.withSource(r));
    this.emit({ type: "activity", item });
    return item;
  }

  /** 带 workspace 时 cwd 必须就是它的 path（中途 cd 进 worktree 后补挂的除外，见 adoptWorkspace） */
  createTask(input: {
    source: TaskSource;
    prompt: string;
    cwd: string;
    objectKey?: string;
    trigger?: SlackTrigger;
    workspace?: Workspace | null;
    replyTarget?: ReplyTarget | null;
    commentTarget?: MeegleCommentTarget | null;
    /** 客户端幂等键：见 taskByClientId */
    clientId?: string | null;
    /** 需求页里另开的附属对话 */
    side?: boolean;
    /** 指定用哪个模型跑；不给就等开跑时按剧本或默认的定 */
    model?: string | null;
  }): Task {
    if (input.workspace && input.workspace.path !== input.cwd)
      throw new Error(
        `任务目录 ${input.cwd} 和 worktree ${input.workspace.path} 不一致`,
      );
    const r = this.db
      .prepare(
        `INSERT INTO tasks (id, source, object_key, prompt, status, cwd, created_at, trigger, workspace, reply_target, client_id, side, model, comment_target)
         VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        randomUUID(),
        input.source,
        input.objectKey ?? null,
        input.prompt,
        input.cwd,
        now(),
        input.trigger ? JSON.stringify(input.trigger) : null,
        input.workspace ? JSON.stringify(input.workspace) : null,
        input.replyTarget ? JSON.stringify(input.replyTarget) : null,
        input.clientId ?? null,
        input.side ? 1 : 0,
        input.model ?? null,
        input.commentTarget ? JSON.stringify(input.commentTarget) : null,
      ) as Row;
    const task = toTask(r);
    this.reviveStory(task);
    this.emit({ type: "task", task });
    this.addActivity("task_created", task.id, input.prompt.slice(0, 80));
    return task;
  }

  /** undo：给了就写下（null 清空）撤回完成用的快照；不给时状态一变就清空 */
  updateTask(
    id: string,
    patch: TaskPatch,
    opts?: { undo?: UndoState | null },
  ): Task {
    const before = this.getTask(id);
    if (!before) throw new Error(`任务不存在：${id}`);
    // 从侧边栏移除过的任务又跑起来了：放回侧边栏
    if (
      before.dismissedAt &&
      (patch.status === "queued" || patch.status === "running") &&
      patch.dismissedAt === undefined
    )
      patch = { ...patch, dismissedAt: null };
    // 不在运行了，终端里的确认框也就不在等了；
    // MCP 表单例外：agentd 重启后重新排队时留着，等 claude 重新提交了接着答
    if (
      before.pendingConfirm &&
      !(before.pendingConfirm.form && patch.status === "queued") &&
      patch.status &&
      patch.status !== "running" &&
      patch.pendingConfirm === undefined
    )
      patch = { ...patch, pendingConfirm: null };
    // 不在运行了，也就不是「在等后台活」
    if (
      before.waitingBackground &&
      patch.status &&
      patch.status !== "running" &&
      patch.waitingBackground === undefined
    )
      patch = { ...patch, waitingBackground: null };
    // 开跑了、了结了或重新入队：上次记的排队原因作废
    if (before.queuedFor && patch.status && patch.queuedFor === undefined)
      patch = { ...patch, queuedFor: null };
    // 又跑起来了：这一轮的结果你还没看过
    if (
      before.reviewedAt &&
      (patch.status === "queued" || patch.status === "running") &&
      patch.reviewedAt === undefined
    )
      patch = { ...patch, reviewedAt: null };
    // 待办交给它做的：结果挂在待办上，你在待办那里确认，不再进「待你处理」重复确认
    if (
      patch.status === "done" &&
      before.status !== "done" &&
      patch.reviewedAt === undefined &&
      this.isTodoWork(id)
    )
      patch = { ...patch, reviewedAt: now() };
    const keys = (Object.keys(patch) as (keyof TaskPatch)[]).filter(
      (k) => patch[k] !== undefined,
    );
    if (keys.length > 0) {
      const sets = keys.map((k) => `${TASK_COLUMNS[k]} = ?`).join(", ");
      const values = keys.map((k) =>
        k === "pendingConfirm" || k === "terminalDialog" || k === "wokenBy" || k === "commentTarget"
          ? patch[k]
            ? JSON.stringify(patch[k])
            : null
          : (patch[k] as string | number | null),
      );
      this.db
        .prepare(`UPDATE tasks SET ${sets} WHERE id = ?`)
        .run(...values, id);
    }
    if (
      opts?.undo !== undefined ||
      (patch.status && patch.status !== before.status)
    )
      this.db
        .prepare("UPDATE tasks SET undo_state = ? WHERE id = ?")
        .run(opts?.undo ? JSON.stringify(opts.undo) : null, id);
    const task = this.getTask(id)!;
    // 你回到原对话让它接着干：它留给你的待办算交给这一轮去做了，待办跟着显示执行状态，做完进「待你处理」
    const active = (s: TaskStatus | undefined) =>
      s === "queued" || s === "running";
    if (active(patch.status) && !active(before.status))
      this.db
        .prepare(
          `UPDATE todos SET work_task_id = ? WHERE task_id = ? AND status = 'open'
            AND (work_task_id IS NULL OR work_task_id NOT IN (SELECT id FROM tasks WHERE status IN ('queued', 'running')))`,
        )
        .run(id, id);
    if (active(patch.status) && !active(before.status)) this.reviveStory(task);
    this.emit({ type: "task", task });
    // 待办的执行任务变了，待办上的执行状态也跟着推
    for (const r of this.db
      .prepare("SELECT id FROM todos WHERE work_task_id = ?")
      .all(id) as Row[]) {
      const todo = this.getTodo(r.id as string);
      if (todo) this.emit({ type: "todo", todo });
    }
    const finalKind =
      patch.status && patch.status !== before.status
        ? FINAL_ACTIVITY[patch.status]
        : undefined;
    if (finalKind) {
      const text =
        (finalKind === "task_done" ||
        finalKind === "task_waiting" ||
        finalKind === "task_waiting_you"
          ? task.summary
          : task.error) ??
        task.summary ??
        task.error ??
        task.prompt.slice(0, 80);
      this.addActivity(finalKind, id, text);
    }
    return task;
  }

  /** 这个会话有没有排队中或正在跑的任务 */
  hasActiveTask(objectKey: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM tasks WHERE object_key = ? AND status IN ('queued', 'running') LIMIT 1",
      )
      .get(objectKey);
  }

  /** 这个会话里停下来等对方回话的最近一个任务：对方回了就续它，不另起 */
  waitingTaskFor(objectKey: string): Task | null {
    const r = this.db
      .prepare(
        "SELECT * FROM tasks WHERE object_key = ? AND status = 'waiting_reply' AND session_id IS NOT NULL ORDER BY created_at DESC LIMIT 1",
      )
      .get(objectKey) as Row | undefined;
    return r ? toTask(r) : null;
  }

  /** 这条对象（如 meegle:123）上最近的一个任务，不论状态 */
  latestTaskFor(objectKey: string): Task | null {
    const r = this.db
      .prepare(
        "SELECT * FROM tasks WHERE object_key = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(objectKey) as Row | undefined;
    return r ? toTask(r) : null;
  }

  /** 这条对象（如 meegle:123、slack 会话）上的全部任务，新的在前 */
  tasksFor(objectKey: string): Task[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM tasks WHERE object_key = ? ORDER BY created_at DESC",
        )
        .all(objectKey) as Row[]
    ).map(toTask);
  }

  /**
   * 需求的主对话：挂在 meegle:<id> 上最新的那条（附属对话不算）。出计划、开发、等人回复都接着它做；
   * 更早的是以前另起会话时留下的，只当历史看
   */
  mainTaskFor(objectKey: string): Task | null {
    const list = this.tasksFor(objectKey).filter((t) => !t.side);
    return (
      list.find(
        (t) =>
          t.sessionId || t.status === "queued" || t.status === "running",
      ) ?? null
    );
  }

  /** 见过的需求：名字和了结情况 */
  stories(): Record<string, StoryInfo> {
    const rows = this.db
      .prepare("SELECT id, title, done_at FROM stories")
      .all() as Row[];
    return Object.fromEntries(
      rows.map((r) => [
        r.id as string,
        {
          title: (r.title as string | null) ?? null,
          doneAt: (r.done_at as string | null) ?? null,
        },
      ]),
    );
  }

  /** 记下需求的名字；有变化才推 */
  rememberStories(list: { id: string; title: string }[]): void {
    let changed = 0;
    for (const s of list) {
      if (!s.title) continue;
      changed += Number(
        this.db
          .prepare(
            "INSERT INTO stories (id, title) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET title = excluded.title WHERE title IS NOT excluded.title",
          )
          .run(s.id, s.title).changes,
      );
    }
    if (changed) this.emit({ type: "stories", stories: this.stories() });
  }

  /** 标记需求了结 / 撤回（doneAt 为 null）；undo 是撤回用的快照 */
  setStoryDone(id: string, doneAt: string | null, undo: unknown = null): void {
    this.db
      .prepare(
        "INSERT INTO stories (id, done_at, undo) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET done_at = excluded.done_at, undo = excluded.undo",
      )
      .run(id, doneAt, undo ? JSON.stringify(undo) : null);
    this.emit({ type: "stories", stories: this.stories() });
  }

  storyUndo<T>(id: string): T | null {
    const r = this.db
      .prepare("SELECT undo FROM stories WHERE id = ? AND done_at IS NOT NULL")
      .get(id) as Row | undefined;
    return r?.undo ? (JSON.parse(r.undo as string) as T) : null;
  }

  /** 完成了的需求又有活干（对方回了、你接着说了）：不再算完成。附属对话不影响 */
  private reviveStory(t: Task): void {
    const id = t.side ? null : storyIdOf(t);
    if (!id) return;
    const r = this.db
      .prepare(
        "UPDATE stories SET done_at = NULL, undo = NULL WHERE id = ? AND done_at IS NOT NULL",
      )
      .run(id);
    if (Number(r.changes))
      this.emit({ type: "stories", stories: this.stories() });
  }

  /** 同一需求被后来的会话接手了的旧会话：做完没过目的直接算看过，不再单独等你。会话都留着 */
  foldSupersededReviews(): number {
    return Number(
      this.db
        .prepare(
          `UPDATE tasks SET reviewed_at = COALESCE(finished_at, created_at)
           WHERE status = 'done' AND reviewed_at IS NULL AND side = 0 AND object_key GLOB 'meegle:[0-9]*'
             AND EXISTS (SELECT 1 FROM tasks n WHERE n.object_key = tasks.object_key AND n.side = 0
               AND n.created_at > tasks.created_at AND n.session_id IS NOT NULL)`,
        )
        .run().changes,
    );
  }

  /** 有没有还没勾掉的待办交给了这个任务去做 */
  isTodoWork(taskId: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM todos WHERE work_task_id = ? AND status = 'open' LIMIT 1",
      )
      .get(taskId);
  }

  /** 提示词里提到 fragment 的任务，新的在前（缺陷「让它修」派出的任务没有 objectKey，只在提示词里带着缺陷链接） */
  tasksMentioning(fragment: string, limit = 20): Task[] {
    const esc = fragment.replace(/[\\%_]/g, (c) => `\\${c}`);
    const rows = this.db
      .prepare(
        "SELECT * FROM tasks WHERE prompt LIKE ? ESCAPE '\\' ORDER BY created_at DESC LIMIT ?",
      )
      .all(`%${esc}%`, limit) as Row[];
    return rows.map(toTask);
  }

  /** 这条对象（如 meegle:123）上还没了结的最近一个任务：排队、在跑或在等你决定 */
  activeTaskFor(objectKey: string): Task | null {
    const r = this.db
      .prepare(
        "SELECT * FROM tasks WHERE object_key = ? AND status IN ('queued', 'running', 'waiting_decision') ORDER BY created_at DESC LIMIT 1",
      )
      .get(objectKey) as Row | undefined;
    return r ? toTask(r) : null;
  }

  /** 侧边栏常驻的任务：没被移除的，新的在前 */
  sidebarTasks(limit = SIDEBAR_LIMIT): Task[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM tasks WHERE dismissed_at IS NULL ORDER BY created_at DESC LIMIT ?",
        )
        .all(limit) as Row[]
    ).map(toTask);
  }

  /** 从侧边栏移除（不删任务）；排队中、进行中的不能移除 */
  dismissTask(id: string): Task {
    const t = this.getTask(id);
    if (!t) throw new Error(`任务不存在：${id}`);
    if (!SETTLED.includes(t.status))
      throw new Error("任务还在跑，先 Esc 打断再移除");
    return t.dismissedAt ? t : this.updateTask(id, { dismissedAt: now() });
  }

  /** worktree 删掉后：这个目录下的任务都从侧边栏移除（任务记录留着，历史里还能搜到）；有在跑的就整个拒绝 */
  dismissTasksIn(cwd: string): Task[] {
    const list = this.listTasks().filter(
      (t) => t.cwd === cwd || t.workspace?.path === cwd,
    );
    if (list.some((t) => !SETTLED.includes(t.status)))
      throw new Error("这个 worktree 里还有任务在跑，先取消再删");
    return list.map((t) =>
      t.dismissedAt ? t : this.updateTask(t.id, { dismissedAt: now() }),
    );
  }

  /**
   * 你手动标记完成：在等别人回话的（对方已经回过、或这事不做了），或留了事给你跟进的（顺带勾掉它记下的待办）
   */
  finishWaiting(id: string): Task {
    const t = this.getTask(id);
    if (!t) throw new Error(`任务不存在：${id}`);
    const undo: UndoState = {
      status: t.status,
      waitingFor: t.waitingFor ?? null,
      finishedAt: t.finishedAt,
      todoIds: [],
      approvalWaits: [],
    };
    if (t.status === "waiting_you") {
      const todos = this.listTodos({ status: "open" }).filter(
        (x) => x.taskId === id,
      );
      for (const d of todos) this.completeTodo(d.id);
      undo.todoIds = todos.map((d) => d.id);
      // 勾掉最后一条待办时已经顺带记为完成；快照还是记成整批勾掉的
      const after = this.getTask(id)!;
      return after.status === "done"
        ? this.updateTask(id, {}, { undo })
        : this.updateTask(
            id,
            { status: "done", finishedAt: now(), reviewedAt: now() },
            { undo },
          );
    }
    if (t.status !== "waiting_reply")
      throw new Error("任务不在等回复，也没有待你跟进的事");
    // 在等审批的：你说不等了，就别再盯
    undo.approvalWaits = this.listApprovalWaits().filter(
      (w) => w.taskId === id,
    );
    this.clearApprovalWaits(id);
    return this.updateTask(
      id,
      {
        status: "done",
        waitingFor: null,
        finishedAt: now(),
        reviewedAt: now(),
      },
      { undo },
    );
  }

  /**
   * 撤回完成：「已完成」的任务回到你记为完成之前的状态——等待回复的接着等（审批照旧盯）、
   * 待你跟进的把顺带勾掉的待办放回来、确认过完成的回到「待你处理」。
   * 没有快照的（它自己了结的、老任务）一律回到「待你处理」。
   */
  reopenTask(id: string): Task {
    const t = this.getTask(id);
    if (!t) throw new Error(`任务不存在：${id}`);
    if (t.status !== "done" || !t.reviewedAt)
      throw new Error("任务不在「已完成」，没有可撤回的");
    const r = this.db
      .prepare("SELECT undo_state FROM tasks WHERE id = ?")
      .get(id) as Row;
    const undo = r.undo_state
      ? (JSON.parse(r.undo_state as string) as UndoState)
      : null;
    if (!undo || undo.status === "done") {
      for (const todoId of undo?.todoIds ?? []) this.reopenTodo(todoId);
      // 放回待办会把任务带成「待你跟进」，这里明确回到做完、等你确认
      return this.updateTask(
        id,
        { status: "done", finishedAt: t.finishedAt, reviewedAt: null },
        { undo: null },
      );
    }
    const st = this.db.prepare(
      "INSERT OR IGNORE INTO approval_waits (task_id, business, key, url, base_version, at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const w of undo.approvalWaits)
      st.run(id, w.business, w.key, w.url, w.baseVersion, w.at);
    for (const todoId of undo.todoIds) this.reopenTodo(todoId);
    return this.updateTask(
      id,
      {
        status: undo.status,
        waitingFor: undo.waitingFor,
        finishedAt: undo.finishedAt,
        reviewedAt: null,
      },
      { undo: null },
    );
  }

  /** 做完的任务你看过了：从「待你处理」挪进「已完成」；不是做完状态或已经看过的原样返回 */
  reviewTasks(ids: string[]): Task[] {
    const out: Task[] = [];
    for (const id of ids) {
      const t = this.getTask(id);
      if (!t) continue;
      out.push(
        t.status === "done" && !t.reviewedAt
          ? this.updateTask(
              id,
              { reviewedAt: now() },
              {
                undo: {
                  status: "done",
                  waitingFor: null,
                  finishedAt: t.finishedAt,
                  todoIds: [],
                  approvalWaits: [],
                },
              },
            )
          : t,
      );
    }
    return out;
  }

  /** 做完了等你过目的任务（新的在前） */
  unreviewedTasks(): Task[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM tasks WHERE status = 'done' AND reviewed_at IS NULL ORDER BY finished_at DESC",
        )
        .all() as Row[]
    ).map(toTask);
  }

  getTask(id: string): Task | null {
    const r = this.db.prepare("SELECT * FROM tasks WHERE id = ?").get(id) as
      Row | undefined;
    return r ? toTask(r) : null;
  }

  /** 按客户端幂等键找已经建过的任务：卡顿时请求其实成功了、客户端却当失败重发，直接还它原来那条 */
  taskByClientId(clientId: string): Task | null {
    const r = this.db
      .prepare("SELECT * FROM tasks WHERE client_id = ?")
      .get(clientId) as Row | undefined;
    return r ? toTask(r) : null;
  }

  /** 挂在任务上的 claude 会话：导入已有会话时不再列、不让重复导 */
  sessionIds(): Set<string> {
    const rows = this.db
      .prepare("SELECT session_id FROM tasks WHERE session_id IS NOT NULL")
      .all() as { session_id: string }[];
    return new Set(rows.map((r) => r.session_id));
  }

  listTasks(filter?: { status?: TaskStatus[] }): Task[] {
    const statuses = filter?.status ?? [];
    const rows =
      statuses.length > 0
        ? this.db
            .prepare(
              `SELECT * FROM tasks WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY created_at DESC`,
            )
            .all(...statuses)
        : this.db.prepare("SELECT * FROM tasks ORDER BY created_at DESC").all();
    return (rows as Row[]).map(toTask);
  }

  /** 回溯用：按关键词搜任务（原话、结论、结果、触发人 / 会话名），新的在前；before 为 created_at 游标 */
  searchTasks(opts: { q?: string; before?: string; limit: number }): Task[] {
    const where: string[] = [];
    const args: (string | number)[] = [];
    const q = opts.q?.trim();
    if (q) {
      const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      where.push(
        "(prompt LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\' OR result LIKE ? ESCAPE '\\' OR trigger LIKE ? ESCAPE '\\')",
      );
      args.push(like, like, like, like);
    }
    if (opts.before) {
      where.push("created_at < ?");
      args.push(opts.before);
    }
    const sql = `SELECT * FROM tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ?`;
    return (this.db.prepare(sql).all(...args, opts.limit) as Row[]).map(toTask);
  }

  recordAction(a: NewAction): Action {
    const truncated = a.output !== null && a.output.length > OUTPUT_LIMIT;
    const output = truncated ? a.output!.slice(0, OUTPUT_LIMIT) : a.output;
    const link = output?.match(URL_RE)?.[0] ?? null;
    const r = this.db
      .prepare(
        `INSERT INTO actions (task_id, kind, tool, input_summary, input, output, output_truncated, link, blocked, block_reason, at, tool_use_id, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      )
      .get(
        a.taskId,
        a.kind,
        a.tool,
        a.inputSummary,
        a.input,
        output,
        truncated ? 1 : 0,
        link,
        a.blocked ? 1 : 0,
        a.blockReason,
        now(),
        a.toolUseId ?? null,
        a.blocked ? "blocked" : "ok",
      ) as Row;
    const action = toAction(r);
    const text = a.blocked
      ? `${a.tool}: ${a.inputSummary}（已拦截：${a.blockReason}）`
      : `${a.tool}: ${a.inputSummary}`;
    this.addActivity(a.blocked ? "blocked" : "action", a.taskId, text, link);
    return action;
  }

  /** 对外动作发起前落一条 pending，保证「做了却查不到」不会发生。 */
  startAction(a: StartAction): Action {
    const r = this.db
      .prepare(
        `INSERT INTO actions (task_id, kind, tool, input_summary, input, output, output_truncated, link, blocked, block_reason, at, tool_use_id, status)
         VALUES (?, ?, ?, ?, ?, NULL, 0, NULL, 0, NULL, ?, ?, 'pending') RETURNING *`,
      )
      .get(
        a.taskId,
        a.kind,
        a.tool,
        a.inputSummary,
        a.input,
        now(),
        a.toolUseId,
      ) as Row;
    this.addActivity("action", a.taskId, `${a.tool}: ${a.inputSummary}`);
    return toAction(r);
  }

  /** 回填 pending 动作的结果；找不到对应的 pending 返回 null。 */
  finishAction(
    toolUseId: string,
    result: { output?: string | null; error?: string | null; input?: string },
  ): Action | null {
    const row = this.db
      .prepare(
        "SELECT * FROM actions WHERE tool_use_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1",
      )
      .get(toolUseId) as Row | undefined;
    if (!row) return null;
    const raw = result.error
      ? `${result.error}${result.output ? `\n${result.output}` : ""}`
      : (result.output ?? null);
    const truncated = raw !== null && raw.length > OUTPUT_LIMIT;
    const output = truncated ? raw!.slice(0, OUTPUT_LIMIT) : raw;
    const link = output?.match(URL_RE)?.[0] ?? null;
    const status: ActionStatus = result.error ? "error" : "ok";
    const updated = this.db
      .prepare(
        "UPDATE actions SET output = ?, output_truncated = ?, link = ?, status = ?, input = COALESCE(?, input) WHERE id = ? RETURNING *",
      )
      .get(
        output,
        truncated ? 1 : 0,
        link,
        status,
        result.input ?? null,
        row.id as number,
      ) as Row;
    const action = toAction(updated);
    if (status === "error") {
      this.addActivity(
        "action_failed",
        action.taskId,
        `${action.tool}: ${action.inputSummary}（失败：${String(result.error).slice(0, 200)}）`,
        link,
      );
    }
    return action;
  }

  listActions(taskId: string): Action[] {
    return (
      this.db
        .prepare("SELECT * FROM actions WHERE task_id = ? ORDER BY id")
        .all(taskId) as Row[]
    ).map(toAction);
  }

  /**
   * skipActions：不要成功的工具动作。它们占流水的绝大多数，会把别的记录挤出 limit；
   * tasksOnly：只要任务本身的进展（派活、完成、失败……），客户端的流水页用
   */
  listActivity(opts: {
    before?: number;
    limit: number;
    skipActions?: boolean;
    tasksOnly?: boolean;
  }): ActivityItem[] {
    const rows = this.db
      .prepare(
        `${ACTIVITY_SELECT} WHERE a.id < ?${opts.skipActions ? " AND a.kind <> 'action'" : ""}${opts.tasksOnly ? " AND a.kind GLOB 'task_*'" : ""} ORDER BY a.id DESC LIMIT ?`,
      )
      .all(opts.before ?? Number.MAX_SAFE_INTEGER, opts.limit);
    return (rows as Row[]).map(toActivity);
  }

  /**
   * 还没处理的失败任务，每个任务最近那条失败流水：没重跑成功、你也没删掉或从侧边栏移除的。
   * 客户端启动只拉最近几十条流水，光靠它，隔天的失败会自己从「待你处理」里消失
   */
  openFailures(): ActivityItem[] {
    return (
      this.db
        .prepare(
          `${ACTIVITY_SELECT} WHERE t.status = 'failed' AND t.dismissed_at IS NULL AND a.dismissed = 0
             AND a.id = (SELECT MAX(x.id) FROM activity x WHERE x.task_id = t.id AND x.kind = 'task_failed')
           ORDER BY a.id DESC`,
        )
        .all() as Row[]
    ).map(toActivity);
  }

  /**
   * 从「待你处理」里删掉：不真删流水，只打标记。挂在任务上的连同这个任务更早的流水一起标，
   * 免得删了最新一条又冒出上一条；之后这个任务再出错还会提醒。返回被标记的流水。
   */
  dismissActivity(ids: number[]): ActivityItem[] {
    const changed = new Map<number, ActivityItem>();
    for (const id of ids) {
      const r = this.db
        .prepare("SELECT id, task_id FROM activity WHERE id = ?")
        .get(id) as Row | undefined;
      if (!r) continue;
      const rows = (
        r.task_id
          ? this.db
              .prepare(
                "UPDATE activity SET dismissed = 1 WHERE task_id = ? AND id <= ? AND dismissed = 0 RETURNING *",
              )
              .all(r.task_id as string, id)
          : this.db
              .prepare(
                "UPDATE activity SET dismissed = 1 WHERE id = ? AND dismissed = 0 RETURNING *",
              )
              .all(id)
      ) as Row[];
      for (const row of rows)
        changed.set(Number(row.id), toActivity(this.withSource(row)));
    }
    for (const item of changed.values()) this.emit({ type: "activity", item });
    return [...changed.values()];
  }

  /**
   * claude 当前所在的目录（钩子每次都报，它 cd 过就跟着变）。只记账不推送：钩子很频繁，界面也用不着。
   */
  setLiveCwd(taskId: string, cwd: string): void {
    this.db
      .prepare(
        "UPDATE tasks SET live_cwd = ? WHERE id = ? AND live_cwd IS NOT ?",
      )
      .run(cwd, taskId, cwd);
  }

  /**
   * 没指定 worktree 起的任务（比如 Slack 消息在默认目录开跑），claude 中途 cd 进了某个 worktree：把它挂到这个 worktree 上，侧边栏才有它。
   * 只补不改：已经有 workspace 的不动。cwd 保持原样（会话按启动目录续跑）。
   */
  adoptWorkspace(taskId: string, w: Workspace): Task | null {
    const r = this.db
      .prepare(
        "UPDATE tasks SET workspace = ? WHERE id = ? AND workspace IS NULL RETURNING id",
      )
      .get(JSON.stringify(w), taskId) as Row | undefined;
    if (!r) return null;
    const task = this.getTask(taskId)!;
    this.emit({ type: "task", task });
    return task;
  }

  /** 任务中途换了干活的 worktree（agent 自己新建的、或从主仓挪进 worktree）：改挂过去，cwd 不动（见 shouldMoveWorkspace） */
  moveWorkspace(taskId: string, w: Workspace): Task | null {
    const r = this.db
      .prepare("UPDATE tasks SET workspace = ? WHERE id = ? RETURNING id")
      .get(JSON.stringify(w), taskId) as Row | undefined;
    if (!r) return null;
    const task = this.getTask(taskId)!;
    this.emit({ type: "task", task });
    return task;
  }

  liveCwd(taskId: string): string | null {
    const r = this.db
      .prepare("SELECT live_cwd FROM tasks WHERE id = ?")
      .get(taskId) as Row | undefined;
    return (r?.live_cwd as string | null | undefined) ?? null;
  }

  getPaused(): boolean {
    const r = this.db
      .prepare("SELECT value FROM settings WHERE key = 'paused'")
      .get() as Row | undefined;
    return r?.value === "true";
  }

  setPaused(v: boolean): void {
    if (this.getPaused() === v) return;
    this.db
      .prepare(
        "INSERT INTO settings (key, value) VALUES ('paused', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(String(v));
    this.addActivity(
      v ? "paused" : "resumed",
      null,
      v ? "总开关已关闭，对外动作全部暂停" : "总开关已打开，恢复运行",
    );
  }

  private transcriptPath(taskId: string): string {
    return join(
      this.paths.transcripts,
      `${taskId.replace(/[^A-Za-z0-9-]/g, "_")}.jsonl`,
    );
  }

  appendTranscript(taskId: string, message: unknown): TranscriptEntry {
    // 先取当前条数作 seq（老任务没计数时会先数一次文件），与 readTranscript 的行号一致
    const entry: TranscriptEntry = {
      seq: this.transcriptTotal(taskId),
      at: now(),
      message,
    };
    appendFileSync(
      this.transcriptPath(taskId),
      JSON.stringify({ at: entry.at, message }) + "\n",
    );
    this.db
      .prepare(
        "UPDATE tasks SET transcript_count = transcript_count + 1 WHERE id = ?",
      )
      .run(taskId);
    this.emit({ type: "transcript", taskId, entry });
    return entry;
  }

  /** Claude 正在输出的文本：只推给客户端，不落盘 */
  streamDelta(taskId: string, text: string): void {
    if (text) this.emit({ type: "delta", taskId, text });
  }

  /** 日志条数；老任务没有计数时数一次并存下。 */
  transcriptTotal(taskId: string): number {
    const r = this.db
      .prepare("SELECT transcript_count FROM tasks WHERE id = ?")
      .get(taskId) as Row | undefined;
    const n = Number(r?.transcript_count ?? 0);
    if (n > 0 || !r) return n;
    const file = this.transcriptPath(taskId);
    if (!existsSync(file)) return 0;
    const counted = readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean).length;
    this.db
      .prepare("UPDATE tasks SET transcript_count = ? WHERE id = ?")
      .run(counted, taskId);
    return counted;
  }

  /** 这些动作在各自任务执行日志里的明确结果，按 toolUseId；读不了的日志当没找到 */
  private loggedResults(actions: Action[]): Map<string, ToolResult> {
    const byTask = new Map<string, string[]>();
    for (const a of actions)
      if (a.toolUseId)
        byTask.set(a.taskId, [...(byTask.get(a.taskId) ?? []), a.toolUseId]);
    const all = new Map<string, ToolResult>();
    for (const [taskId, ids] of byTask) {
      try {
        for (const [id, r] of findToolResults(this.transcriptPath(taskId), ids))
          all.set(id, r);
      } catch (e) {
        console.error(`[agentd] 读任务 ${taskId} 的执行日志失败`, e);
      }
    }
    return all;
  }

  /** 按行流式读取一页，不把整个文件读进内存。 */
  async readTranscript(
    taskId: string,
    opts: { offset: number; limit: number },
  ): Promise<{ entries: TranscriptEntry[]; total: number }> {
    const file = this.transcriptPath(taskId);
    const total = this.transcriptTotal(taskId);
    if (!existsSync(file)) return { entries: [], total: 0 };
    const entries: TranscriptEntry[] = [];
    // 默认 64KB 一块，十几 MB 的日志要读两百次，主线程忙时每次都得重新排队
    const input = createReadStream(file, {
      encoding: "utf8",
      highWaterMark: 4 * 1024 * 1024,
    });
    let seq = 0;
    for await (const line of readLines(input)) {
      if (!line) continue;
      if (seq >= opts.offset + opts.limit) break;
      if (seq >= opts.offset) {
        const parsed = JSON.parse(line) as { at: string; message: unknown };
        entries.push({ seq, at: parsed.at, message: parsed.message });
      }
      seq++;
    }
    return { entries, total: Math.max(total, seq) };
  }

  /** 记一个来源事件；同一 (source, key) 第二次返回 false。 */
  recordEvent(source: string, key: string, payload: unknown): boolean {
    const r = this.db
      .prepare(
        "INSERT OR IGNORE INTO events (source, key, payload, at) VALUES (?, ?, ?, ?)",
      )
      .run(source, key, JSON.stringify(payload), now());
    return Number(r.changes) > 0;
  }

  /** 这个来源事件记过没有（recordEvent 记的） */
  hasEvent(source: string, key: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM events WHERE source = ? AND key = ?")
      .get(source, key);
  }

  /**
   * 这条 Slack 消息别的频道里已经收过：Slack「把消息挪到另一个会话」时 ts 和发言人不变、只换频道，
   * 按 channel:ts 去重认不出来，会把整段对话再处理一遍。
   */
  slackSeenInOtherChannel(
    channel: string,
    ts: string,
    userId: string,
  ): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM events WHERE source = 'slack' AND key LIKE ? AND key != ? AND json_extract(payload, '$.userId') = ? LIMIT 1",
      )
      .get(`%:${ts}`, `${channel}:${ts}`, userId);
  }

  getCursor(source: string): string | null {
    const r = this.db
      .prepare("SELECT value FROM cursors WHERE source = ?")
      .get(source) as Row | undefined;
    return (r?.value as string | undefined) ?? null;
  }

  setCursor(source: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO cursors (source, value) VALUES (?, ?) ON CONFLICT(source) DO UPDATE SET value = excluded.value",
      )
      .run(source, value);
  }

  createDecision(
    d: Pick<
      Decision,
      "taskId" | "question" | "context" | "suggestion" | "replyTarget"
    > & {
      commentTarget?: MeegleCommentTarget | null;
      workspace?: Workspace | null;
      openQuestions?: OpenQuestion[];
    },
  ): Decision {
    const r = this.db
      .prepare(
        `INSERT INTO decisions (id, task_id, question, context, suggestion, reply_target, comment_target, workspace, open_questions, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?) RETURNING *`,
      )
      .get(
        randomUUID(),
        d.taskId,
        d.question,
        d.context,
        d.suggestion,
        d.replyTarget ? JSON.stringify(d.replyTarget) : null,
        d.commentTarget ? JSON.stringify(d.commentTarget) : null,
        d.workspace ? JSON.stringify(d.workspace) : null,
        d.openQuestions?.length ? JSON.stringify(d.openQuestions) : null,
        now(),
      ) as Row;
    const decision = toDecision(this.withSource(r));
    this.emit({ type: "decision", decision });
    this.addActivity("decision_requested", d.taskId, `待你决定：${d.question}`);
    return decision;
  }

  getDecision(id: string): Decision | null {
    const r = this.db
      .prepare("SELECT * FROM decisions WHERE id = ?")
      .get(id) as Row | undefined;
    return r ? toDecision(this.withSource(r)) : null;
  }

  /** 回答一个待决定；已回答过的返回 null。 */
  answerDecision(
    id: string,
    answer: NonNullable<Decision["answer"]>,
  ): Decision | null {
    const status = answer.action === "dismiss" ? "dismissed" : "answered";
    const r = this.db
      .prepare(
        "UPDATE decisions SET status = ?, answer = ?, answered_at = ? WHERE id = ? AND status = 'pending' RETURNING *",
      )
      .get(status, JSON.stringify(answer), now(), id) as Row | undefined;
    if (!r) return null;
    const decision = toDecision(this.withSource(r));
    this.emit({ type: "decision", decision });
    const verb = {
      send: "已发送你确认的回复",
      instruct: `你的指示：${answer.text ?? ""}`,
      dismiss: "已忽略",
      replied: `你已在 ${decision.commentTarget ? "Meegle" : "Slack"} 回复：${answer.text ?? ""}`,
      superseded: answer.text ?? "同一会话里有了更新的问题，这条作废",
      develop: `确认在 ${decision.workspace?.path ?? "?"} 开发`,
    }[answer.action];
    this.addActivity(
      "decision_answered",
      decision.taskId,
      `${decision.question} → ${verb}`.slice(0, 200),
    );
    return decision;
  }

  listDecisions(filter?: {
    status?: Decision["status"];
    taskId?: string;
  }): Decision[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter?.status) {
      where.push("d.status = ?");
      args.push(filter.status);
    }
    if (filter?.taskId) {
      where.push("d.task_id = ?");
      args.push(filter.taskId);
    }
    const rows = this.db
      .prepare(
        `${DECISION_SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY d.created_at DESC, d.rowid DESC`,
      )
      .all(...args);
    return (rows as Row[]).map(toDecision);
  }

  /** 同一会话（同频道、同线程）里还在等的决定，按时间先后 */
  pendingDecisionsIn(channel: string, threadTs: string | null): Decision[] {
    return this.listDecisions({ status: "pending" })
      .filter(
        (d) =>
          d.replyTarget?.channel === channel &&
          (d.replyTarget.threadTs ?? null) === threadTs,
      )
      .reverse();
  }

  /**
   * 会话里亲自发了私信：在这个 Slack 会话上挂一个等待，对方回了就续这个任务（同一会话只挂最新的那个任务）。
   * 已经过了 maxAgeMs 的等待不再算数。
   */
  addReplyWait(objectKey: string, taskId: string, sentTs: string): void {
    this.db
      .prepare(
        "INSERT INTO reply_waits (object_key, task_id, sent_ts, at) VALUES (?, ?, ?, ?) ON CONFLICT(object_key) DO UPDATE SET task_id = excluded.task_id, sent_ts = excluded.sent_ts, at = excluded.at",
      )
      .run(objectKey, taskId, sentTs, now());
  }

  /** 这个 Slack 会话上挂着的等待（任务还在、开过会话、没过期才算） */
  replyWaitFor(
    objectKey: string,
    maxAgeMs = REPLY_WAIT_MAX_AGE_MS,
  ): { task: Task; sentTs: string } | null {
    const r = this.db
      .prepare("SELECT * FROM reply_waits WHERE object_key = ?")
      .get(objectKey) as Row | undefined;
    if (!r) return null;
    let task = this.getTask(r.task_id as string);
    // 需求的回复一律进主对话：登记它的旧会话已经被后来的接手了，就叫醒接手的那条
    if (task && !task.side && task.objectKey?.startsWith("meegle:")) {
      const main = this.mainTaskFor(task.objectKey);
      if (main && main.createdAt > task.createdAt) task = main;
    }
    if (!task || Date.now() - Date.parse(r.at as string) > maxAgeMs) {
      this.clearReplyWait(objectKey);
      return null;
    }
    // 刚接手、还在排队没开会话的也算：回复先攒着等它（见 poller 的 waitBusy），不另起任务
    return task.sessionId || task.status === "queued" || task.status === "running"
      ? { task, sentTs: r.sent_ts as string }
      : null;
  }

  /** 这个任务有没有挂在某个 Slack 会话上等回复（有的话对方回了会续它） */
  hasReplyWait(taskId: string): boolean {
    return !!this.db
      .prepare("SELECT 1 FROM reply_waits WHERE task_id = ? LIMIT 1")
      .get(taskId);
  }

  /** 挂着等待的全部会话 key（不判过期，取用时再用 replyWaitFor 过滤） */
  replyWaitKeys(): string[] {
    return (
      this.db.prepare("SELECT object_key FROM reply_waits").all() as Row[]
    ).map((r) => r.object_key as string);
  }

  /** 这件事换了任务接着做：旧任务在等的回复转给新任务，对方回了叫醒的是正在做事的那个 */
  moveReplyWaits(fromTaskId: string, toTaskId: string): void {
    this.db
      .prepare("UPDATE reply_waits SET task_id = ? WHERE task_id = ?")
      .run(toTaskId, fromTaskId);
  }

  /** 清掉这个等待，连同同一条消息登记在别的 key 上的（顶层私信会同时挂在私信和它的线程上） */
  clearReplyWait(objectKey: string): void {
    const r = this.db
      .prepare("SELECT task_id, sent_ts FROM reply_waits WHERE object_key = ?")
      .get(objectKey) as Row | undefined;
    if (!r) return;
    this.db
      .prepare(
        "DELETE FROM reply_waits WHERE object_key = ? OR (task_id = ? AND sent_ts = ?)",
      )
      .run(objectKey, r.task_id as string, r.sent_ts as string);
  }

  /** 任务登记要等的审批（同一任务再登记同一对象会覆盖） */
  addApprovalWaits(
    taskId: string,
    waits: Omit<ApprovalWait, "taskId" | "at">[],
  ): void {
    const st = this.db.prepare(
      "INSERT INTO approval_waits (task_id, business, key, url, base_version, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(task_id, business, key) DO UPDATE SET url = excluded.url, base_version = excluded.base_version, at = excluded.at",
    );
    for (const w of waits)
      st.run(taskId, w.business, w.key, w.url, w.baseVersion, now());
  }

  /** 全部挂着的审批等待 */
  listApprovalWaits(): ApprovalWait[] {
    return (
      this.db.prepare("SELECT * FROM approval_waits ORDER BY at").all() as Row[]
    ).map((r) => ({
      taskId: r.task_id as string,
      business: r.business as string,
      key: r.key as string,
      url: (r.url as string | null) ?? null,
      baseVersion: (r.base_version as number | null) ?? null,
      at: r.at as string,
    }));
  }

  clearApprovalWaits(taskId: string): void {
    this.db.prepare("DELETE FROM approval_waits WHERE task_id = ?").run(taskId);
  }

  /** 任务登记要盯的 MR（再登记同一个会覆盖，重新盯） */
  addMrWaits(
    taskId: string,
    waits: Omit<MrWait, "taskId" | "reported" | "at">[],
  ): void {
    const st = this.db.prepare(
      "INSERT OR REPLACE INTO mr_waits (task_id, url, deploys, apps, item_ids, at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const w of waits)
      st.run(
        taskId,
        w.url,
        JSON.stringify(w.deploys),
        JSON.stringify(w.apps),
        JSON.stringify(w.itemIds),
        now(),
      );
  }

  listMrWaits(): MrWait[] {
    return (
      this.db.prepare("SELECT * FROM mr_waits ORDER BY at").all() as Row[]
    ).map((r) => ({
      taskId: r.task_id as string,
      url: r.url as string,
      deploys: JSON.parse(r.deploys as string) as MrWait["deploys"],
      apps: JSON.parse(r.apps as string) as string[],
      itemIds: JSON.parse(r.item_ids as string) as string[],
      reported: JSON.parse(r.reported as string) as string[],
      at: r.at as string,
    }));
  }

  setMrReported(taskId: string, url: string, reported: string[]): void {
    this.db
      .prepare("UPDATE mr_waits SET reported = ? WHERE task_id = ? AND url = ?")
      .run(JSON.stringify(reported), taskId, url);
  }

  /** 不盯了；不给 url 就清掉这个任务的全部 */
  clearMrWaits(taskId: string, url?: string): void {
    if (url === undefined)
      this.db.prepare("DELETE FROM mr_waits WHERE task_id = ?").run(taskId);
    else
      this.db
        .prepare("DELETE FROM mr_waits WHERE task_id = ? AND url = ?")
        .run(taskId, url);
  }

  /** 记下 agentd 以你的身份发出的 Slack 消息，免得被当成「你亲自回复了」 */
  markOwnPost(channel: string, ts: string): void {
    this.recordEvent("slack-own", `${channel}:${ts}`, { channel, ts });
  }

  isOwnPost(channel: string, ts: string): boolean {
    return Boolean(
      this.db
        .prepare("SELECT 1 FROM events WHERE source = 'slack-own' AND key = ?")
        .get(`${channel}:${ts}`),
    );
  }

  pendingDecisionCount(): number {
    const r = this.db
      .prepare("SELECT COUNT(*) AS n FROM decisions WHERE status = 'pending'")
      .get() as Row;
    return Number(r.n);
  }

  createTodo(
    d: Pick<
      Todo,
      "taskId" | "title" | "detail" | "link" | "due" | "replyTarget"
    > & { remindAt?: string | null },
  ): Todo {
    const r = this.db
      .prepare(
        `INSERT INTO todos (id, task_id, title, detail, link, due, reply_target, remind_at, story_id, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?) RETURNING *`,
      )
      .get(
        randomUUID(),
        d.taskId,
        d.title,
        d.detail,
        d.link,
        d.due,
        d.replyTarget ? JSON.stringify(d.replyTarget) : null,
        d.remindAt ?? null,
        storyOfNewTodo(d.taskId ? this.getTask(d.taskId) : null, todoText(d)),
        now(),
      ) as Row;
    const todo = this.getTodo(r.id as string)!;
    this.emit({ type: "todo", todo });
    this.addActivity("todo_added", d.taskId, `待办：${d.title}`, d.link);
    return todo;
  }

  /** 同一会话（任务的 objectKey 相同）里还没勾掉的待办，按记下的先后排 */
  openTodosForObject(objectKey: string): Todo[] {
    const rows = this.db
      .prepare(
        `${TODO_SELECT} WHERE d.status = 'open' AND t.object_key = ? ORDER BY d.created_at`,
      )
      .all(objectKey) as Row[];
    return rows.map(toTodo);
  }

  /** 整条改写待办的标题和说明（同一件事有了新进展时，用最新的完整版本替换，不往后追加） */
  rewriteTodo(
    id: string,
    d: Pick<Todo, "title" | "detail"> & { due?: string | null },
    /** 谁改写的：正是在做这条待办的执行任务时，同样算交还给你 */
    by?: string | null,
  ): Todo | null {
    const old = this.getTodo(id);
    if (!old) return null;
    const r = this.db
      // 手动记的待办没挂任务，只靠正文里的需求链接认出是哪件事；改写常把链接丢掉，所以谁改写就归到谁名下，不然会再冒出一条「跟进」
      // 它在原会话里、或在执行这条待办的任务里又改写了它：这件事还得你来，不再算交给它接着做
      .prepare(
        "UPDATE todos SET title = ?, detail = ?, due = COALESCE(?, due), task_id = COALESCE(task_id, ?), story_id = ?, rewritten_by = ?, rewritten_at = ?, work_task_id = CASE WHEN work_task_id = task_id OR work_task_id = ? THEN NULL ELSE work_task_id END WHERE id = ? AND status = 'open' RETURNING *",
      )
      .get(
        d.title,
        d.detail,
        d.due ?? null,
        by ?? null,
        this.storyAfterRewrite(old, d, by),
        by ?? null,
        now(),
        by ?? null,
        id,
      ) as Row | undefined;
    if (!r) return null;
    const todo = this.getTodo(id)!;
    this.emit({ type: "todo", todo });
    return todo;
  }

  /**
   * 改写后属于哪个需求：说明会被整段换掉，链接常跟着没了，所以原来认定的留着。
   * 只有留下它、改写它的都不是需求对话（一段私信里换了话题），新内容又点名了别的需求，才跟着换
   */
  private storyAfterRewrite(
    old: Todo,
    d: Pick<Todo, "title" | "detail">,
    by?: string | null,
  ): string | null {
    const storyOf = (id: string | null | undefined) => {
      const t = id ? this.getTask(id) : null;
      return t ? storyIdOf(t) : null;
    };
    const kept = old.storyId ?? namedStoryIn(todoText(old));
    const named = namedStoryIn(todoText({ ...d, link: old.link }));
    const writer = storyOf(by);
    return (
      storyOf(old.taskId) ??
      (writer ? (kept ?? writer) : (named ?? kept))
    );
  }

  /** 这个任务从 since 起改写过待办没有（改写的可能是别的对话留下的） */
  rewroteTodoSince(taskId: string, since: string): boolean {
    return !!this.db
      .prepare(
        "SELECT 1 FROM todos WHERE rewritten_by = ? AND rewritten_at >= ? LIMIT 1",
      )
      .get(taskId, since);
  }

  /** 记下这条待办交给了哪个执行任务 */
  setTodoWork(id: string, taskId: string): Todo | null {
    const r = this.db
      .prepare("UPDATE todos SET work_task_id = ? WHERE id = ? RETURNING id")
      .get(taskId, id) as Row | undefined;
    if (!r) return null;
    const todo = this.getTodo(id)!;
    this.emit({ type: "todo", todo });
    return todo;
  }

  /** 记下待办里 release MR 的上线进度；没变就不推送 */
  setTodoRelease(id: string, watch: ReleaseWatch | null): Todo | null {
    const json = watch ? JSON.stringify(watch) : null;
    const r = this.db
      .prepare(
        "UPDATE todos SET release_watch = ? WHERE id = ? AND release_watch IS NOT ? RETURNING id",
      )
      .get(json, id, json) as Row | undefined;
    if (!r) return null;
    const todo = this.getTodo(id)!;
    this.emit({ type: "todo", todo });
    return todo;
  }

  /** 改提醒时间（null 取消提醒）；清掉「已提醒」，到新时间再提醒一次 */
  setTodoRemind(id: string, remindAt: string | null): Todo | null {
    const r = this.db
      .prepare(
        "UPDATE todos SET remind_at = ?, reminded_at = NULL WHERE id = ? AND status = 'open' RETURNING id",
      )
      .get(remindAt, id) as Row | undefined;
    if (!r) return null;
    const todo = this.getTodo(id)!;
    this.emit({ type: "todo", todo });
    return todo;
  }

  /** 到点的提醒：记下已提醒并推送（App 据此弹通知），每条只提醒一次。agentd 停着时错过的，启动后补上 */
  fireDueReminders(at = now()): Todo[] {
    const rows = this.db
      .prepare(
        "UPDATE todos SET reminded_at = ? WHERE status = 'open' AND remind_at IS NOT NULL AND reminded_at IS NULL AND remind_at <= ? RETURNING id",
      )
      .all(at, at) as Row[];
    return rows.map((r) => {
      const todo = this.getTodo(r.id as string)!;
      this.emit({ type: "todo", todo });
      this.addActivity(
        "todo_reminded",
        todo.taskId,
        `待办提醒：${todo.title}`,
        todo.link,
      );
      return todo;
    });
  }

  /** 撤销勾掉 */
  reopenTodo(id: string): Todo | null {
    const r = this.db
      .prepare(
        "UPDATE todos SET status = 'open', done_at = NULL WHERE id = ? AND status = 'done' RETURNING id",
      )
      .get(id) as Row | undefined;
    if (!r) return null;
    const todo = this.getTodo(id)!;
    this.emit({ type: "todo", todo });
    this.addActivity("todo_reopened", todo.taskId, `撤销完成：${todo.title}`);
    // 撤销了它留给你的事：任务退回「待你跟进」
    const task = todo.taskId ? this.getTask(todo.taskId) : null;
    if (task?.status === "done")
      this.updateTask(task.id, { status: "waiting_you" });
    return todo;
  }

  getTodo(id: string): Todo | null {
    const r = this.db.prepare(`${TODO_SELECT} WHERE d.id = ?`).get(id) as
      Row | undefined;
    return r ? toTodo(r) : null;
  }

  /** 未完成的按截止日期（没有的排后）再按创建时间；已完成的按完成时间倒序 */
  listTodos(filter?: { status?: Todo["status"] }): Todo[] {
    const order =
      "ORDER BY d.status = 'done', COALESCE(d.due, d.remind_at) IS NULL, COALESCE(d.due, d.remind_at), d.done_at DESC, d.created_at";
    const rows = filter?.status
      ? this.db
          .prepare(`${TODO_SELECT} WHERE d.status = ? ${order}`)
          .all(filter.status)
      : this.db.prepare(`${TODO_SELECT} ${order}`).all();
    return (rows as Row[]).map(toTodo);
  }

  /** 勾掉一条待办；已经勾过的返回 null */
  completeTodo(id: string): Todo | null {
    const r = this.db
      .prepare(
        "UPDATE todos SET status = 'done', done_at = ? WHERE id = ? AND status = 'open' RETURNING *",
      )
      .get(now(), id) as Row | undefined;
    if (!r) return null;
    const todo = this.getTodo(id)!;
    this.emit({ type: "todo", todo });
    this.addActivity("todo_done", todo.taskId, `完成待办：${todo.title}`);
    // 它留给你跟进的事都勾掉了：任务才算真正做完
    const task = todo.taskId ? this.getTask(todo.taskId) : null;
    if (
      task?.status === "waiting_you" &&
      !this.listTodos({ status: "open" }).some((x) => x.taskId === task.id)
    )
      this.updateTask(
        task.id,
        { status: "done", finishedAt: now(), reviewedAt: now() },
        {
          undo: {
            status: "waiting_you",
            waitingFor: task.waitingFor ?? null,
            finishedAt: task.finishedAt,
            todoIds: [id],
            approvalWaits: [],
          },
        },
      );
    // 待办交给它做、做完你勾掉了：它那次执行也算你看过了
    const work = todo.work ? this.getTask(todo.work.taskId) : null;
    if (work?.status === "done" && !work.reviewedAt)
      this.updateTask(work.id, { reviewedAt: now() });
    return todo;
  }

  /** 记下这个会话对应哪个 worktree，后续消息沿用 */
  bindWorktree(objectKey: string, path: string): void {
    this.db
      .prepare(
        "INSERT INTO object_worktrees (object_key, path, at) VALUES (?, ?, ?) ON CONFLICT(object_key) DO UPDATE SET path = excluded.path, at = excluded.at",
      )
      .run(objectKey, path, now());
  }

  boundWorktree(objectKey: string): string | null {
    const r = this.db
      .prepare("SELECT path FROM object_worktrees WHERE object_key = ?")
      .get(objectKey) as Row | undefined;
    return (r?.path as string | undefined) ?? null;
  }

  /** 正在排队或运行、工作目录就是这里的任务（开发前查占用） */
  activeTasksIn(cwd: string): Task[] {
    return this.listTasks({ status: ["queued", "running"] }).filter(
      (t) => t.cwd === cwd,
    );
  }

  /**
   * 决定回答后让任务带着新的话重新排队（续同一个 session）。
   * summary：这一轮因为什么又跑起来（如 Slack 新消息）；不给就留着上一轮的，这一轮做完会被新的总结盖掉。
   */
  /** Slack 任务改为回复到另一条消息（同一私信里后来发的那条）：换掉 trigger 里的消息、回复线程和链接 */
  retargetSlackTrigger(
    taskId: string,
    to: Pick<SlackTrigger, "ts" | "replyThreadTs" | "permalink">,
  ): void {
    const t = this.getTask(taskId)?.trigger;
    if (!t) return;
    this.db
      .prepare("UPDATE tasks SET trigger = ? WHERE id = ?")
      .run(JSON.stringify({ ...t, ...to }), taskId);
  }

  /**
   * 让任务在自己的会话里接着做另一段活：换到 worktree（会话文件得先搬到新目录下）、放开精简环境。
   * 不改状态，之后用 requeueWithPrompt 排队
   */
  moveTask(
    taskId: string,
    o: { workspace?: Workspace; fullEnv?: boolean },
  ): Task {
    if (o.workspace)
      this.db
        .prepare("UPDATE tasks SET cwd = ?, workspace = ? WHERE id = ?")
        .run(o.workspace.path, JSON.stringify(o.workspace), taskId);
    if (o.fullEnv)
      this.db
        .prepare("UPDATE tasks SET full_env = 1 WHERE id = ?")
        .run(taskId);
    const task = this.getTask(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    this.emit({ type: "task", task });
    return task;
  }

  requeueWithPrompt(
    taskId: string,
    prompt: string,
    summary?: string,
    wokenBy: WokenBy | null = null,
  ): Task {
    return this.updateTask(taskId, {
      status: "queued",
      resumePrompt: prompt,
      error: null,
      finishedAt: null,
      wokenBy,
      ...(summary === undefined ? {} : { summary }),
    });
  }

  /**
   * 启动时收拾上次没跑完的任务：还在排队或运行的，加上 interrupted 里上次退出时被打断的（已记为中断失败）。
   * resume 判为可以续跑的重新排队：开过 claude 会话的带上 note 续同一个会话，没开过的从头跑；其余记为中断失败。
   */
  recoverInterrupted(
    opts: {
      interrupted?: string[];
      resume?: (t: Task) => boolean;
      note?: string | ((t: Task) => string);
    } = {},
  ): { resumed: Task[]; failed: Task[] } {
    const pending = (
      this.db
        .prepare("SELECT * FROM actions WHERE status = 'pending'")
        .all() as Row[]
    ).map(toAction);
    // 还是「已发起」的不一定是被重启打断的：被权限拒绝的调用没有回调，结果只在执行日志里，先去那里找
    const results = this.loggedResults(pending);
    for (const a of pending) {
      const logged = a.toolUseId ? results.get(a.toolUseId) : undefined;
      if (logged && this.finishAction(a.toolUseId!, logged)) continue;
      this.db
        .prepare("UPDATE actions SET status = 'unknown' WHERE id = ?")
        .run(a.id);
      this.addActivity(
        "action_failed",
        a.taskId,
        `${a.tool}: ${a.inputSummary}（结果未知：agentd 中断）`,
      );
    }
    const stuck = new Map(
      this.listTasks({ status: ["running", "queued"] }).map((t) => [t.id, t]),
    );
    for (const id of opts.interrupted ?? []) {
      const t = this.getTask(id);
      // 只认上次退出时被打断的：之后已经有别的结果（你取消了、它做完了）就不动
      if (t && t.status === "failed" && t.error === INTERRUPTED_ERROR)
        stuck.set(id, t);
    }
    const resumed: Task[] = [];
    const failed: Task[] = [];
    for (const t of [...stuck.values()].sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    )) {
      if (!opts.resume?.(t)) {
        failed.push(
          t.status === "failed"
            ? t.pendingConfirm
              ? this.updateTask(t.id, { pendingConfirm: null })
              : t
            : this.updateTask(t.id, {
                status: "failed",
                error: INTERRUPTED_ERROR,
                finishedAt: now(),
              }),
        );
        continue;
      }
      // 排队中还没开跑的原样留着（可能带着你刚答完的决定）；跑到一半的续同一个会话
      const started = t.status !== "queued";
      const note =
        typeof opts.note === "function" ? opts.note(t) : opts.note;
      resumed.push(
        this.updateTask(t.id, {
          status: "queued",
          error: null,
          finishedAt: null,
          // 还留着的 resumePrompt 是上一轮没送到会话的话（送到才清），并在说明后面一起续
          ...(started && t.sessionId
            ? {
                resumePrompt: note
                  ? withUndelivered(note, t.resumePrompt)
                  : t.resumePrompt,
              }
            : {}),
        }),
      );
    }
    return { resumed, failed };
  }

  /** 新的在前 */
  listLearned(filter?: { status?: Learned["status"] }): Learned[] {
    const rows = filter?.status
      ? this.db
          .prepare(
            "SELECT * FROM learned WHERE status = ? ORDER BY created_at DESC, rowid DESC",
          )
          .all(filter.status)
      : this.db
          .prepare("SELECT * FROM learned ORDER BY created_at DESC, rowid DESC")
          .all();
    return (rows as Row[]).map(toLearned);
  }

  getLearned(id: string): Learned | null {
    const r = this.db.prepare("SELECT * FROM learned WHERE id = ?").get(id) as
      Row | undefined;
    return r ? toLearned(r) : null;
  }

  addLearned(
    l: Pick<Learned, "kind" | "title" | "body" | "origin">,
  ): Learned {
    const at = now();
    const r = this.db
      .prepare(
        `INSERT INTO learned (id, kind, title, body, status, origin, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'active', ?, ?, ?) RETURNING *`,
      )
      .get(
        randomUUID(),
        l.kind,
        l.title,
        l.body,
        JSON.stringify(l.origin),
        at,
        at,
      ) as Row;
    return toLearned(r);
  }

  /** 不存在返回 null */
  updateLearned(
    id: string,
    patch: Partial<Pick<Learned, "title" | "body" | "status" | "origin">>,
  ): Learned | null {
    const cur = this.getLearned(id);
    if (!cur) return null;
    const next = { ...cur, ...patch };
    this.db
      .prepare(
        "UPDATE learned SET title = ?, body = ?, status = ?, origin = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        next.title,
        next.body,
        next.status,
        JSON.stringify(next.origin),
        now(),
        id,
      );
    return this.getLearned(id);
  }

  /** 被取用了一次（不算修改） */
  touchLearned(id: string): void {
    this.db
      .prepare(
        "UPDATE learned SET uses = uses + 1, last_used_at = ? WHERE id = ?",
      )
      .run(now(), id);
  }

  /** 同一个 key 只收一次；dueAt 是毫秒时间戳 */
  addLearnSignal(payload: LearnPayload, key: string, dueAt: number): boolean {
    const r = this.db
      .prepare(
        "INSERT OR IGNORE INTO learn_signals (key, payload, due_at) VALUES (?, ?, ?)",
      )
      .run(key, JSON.stringify(payload), dueAt);
    return Number(r.changes) > 0;
  }

  dueLearnSignals(at: number, limit = 20): LearnSignal[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM learn_signals WHERE payload IS NOT NULL AND due_at <= ? ORDER BY due_at, id LIMIT ?",
      )
      .all(at, limit) as Row[];
    return rows.map((r) => ({
      id: Number(r.id),
      key: r.key as string,
      payload: JSON.parse(r.payload as string) as LearnPayload,
      attempts: Number(r.attempts),
    }));
  }

  finishLearnSignal(id: number): void {
    this.db
      .prepare("UPDATE learn_signals SET payload = NULL WHERE id = ?")
      .run(id);
  }

  retryLearnSignal(id: number, attempts: number, dueAt: number): void {
    this.db
      .prepare("UPDATE learn_signals SET attempts = ?, due_at = ? WHERE id = ?")
      .run(attempts, dueAt, id);
  }
}
