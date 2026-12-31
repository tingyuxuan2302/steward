// 在伪终端里跑交互式 claude：你在客户端看到的就是它真实的终端，可以随时接着打字。
// 护栏与记账走 claude 的 HTTP 钩子（打回 agentd），agent 工具走 HTTP MCP，执行日志读 claude 自己的会话 jsonl。
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PendingConfirm, Task, Workspace } from "@personal-agent/protocol";
import { ReplyLimiter, type AgentToolContext } from "../agent/tools.js";
import { gitHookEnv } from "../guard/githooks.js";
import { WORKTREE_TOOLS } from "../guard/guard.js";
import { INTERRUPTED_ERROR } from "../ledger/ledger.js";
import {
  askOutput,
  denyOutput,
  HOOK_EVENTS,
  allowOutput,
  hookTimeout,
  type HookHub,
  type HookInput,
} from "../pty/hooks.js";
import { leanSlack, type LeanSlack } from "../slack/plugin.js";
import {
  DEFAULT_SIZE,
  type PtySpawn,
  type Terminals,
} from "../pty/terminals.js";
import {
  fileSize,
  sessionFile as defaultSessionFile,
  TranscriptTail,
} from "../pty/transcript.js";
import { systemRules } from "../learning/prompt.js";
import { EDITED_NOTE, worthLearning } from "../learning/learner.js";
import {
  codeAnalyst,
  isLean,
  LEAN_TOOLS,
  SHUTDOWN,
  toolHooks,
  type AgentSpec,
  type RunnerDeps,
} from "./runner.js";
import { formContent, formFields, formOutput } from "./mcp-form.js";
import { endTurn } from "./turn-end.js";
import { pendingBackground, type PendingBackground } from "./background.js";
import { killProcs, snapshotDescendants } from "../pty/process-tree.js";
import { supersedeForNewTurn } from "../decisions.js";

export interface TerminalRunnerDeps extends Pick<
  RunnerDeps,
  | "ledger"
  | "config"
  | "currentBranch"
  | "hooksDir"
  | "slack"
  | "replyLimiter"
  | "slackPlugin"
  | "meegle"
> {
  terminals: Terminals;
  hub: HookHub;
  spawn: PtySpawn;
  /** agentd 本机地址：钩子和 MCP 打到这里，例如 http://127.0.0.1:47615 */
  baseUrl: string;
  /** claude 会话文件的位置（测试里换掉） */
  sessionFile?: (cwd: string, sessionId: string) => string;
  /** 起来后多久还没提交 prompt 就算卡住（默认 90 秒） */
  startupTimeoutMs?: number;
  /** 停在「会话起不来」界面时，隔多久替你按一次 Retry now（默认 20 秒） */
  blockedRetryMs?: number;
  /** 终端有新输出后隔多久看一眼画面上有没有等你回答的框（默认 400 毫秒） */
  dialogCheckMs?: number;
  /** 停在「会话起不来」界面时最多等多久，过了还起不来才算失败（默认 10 分钟） */
  blockedMaxMs?: number;
  /** 定了 /goal 时，Stop 之后最多等多久核对结果（默认 60 秒） */
  goalCheckMs?: number;
  /** 续跑前压缩会话（测试里换掉）；失败返回原因 */
  compact?: (o: CompactOptions) => Promise<string | null>;
  /** 停止等后台时查、结束 claude 起的子进程（测试里换掉） */
  processes?: {
    snapshot: typeof snapshotDescendants;
    kill: typeof killProcs;
  };
  /** 你在对话里接着说、但得先压缩：任务交给队列马上开跑（不占着发送请求等，取消和关机也管得到）；不给就直接跑 */
  startNow?: (t: Task) => void;
}

export interface CompactOptions {
  claudePath: string;
  cwd: string;
  sessionId: string;
  model: string;
  env: Record<string, string>;
  /** 取消任务、agentd 退出时停掉压缩 */
  signal?: AbortSignal;
}

/**
 * 模型的上下文总量（和客户端 contextWindowOf 一致）：带 [1m] 的 100 万；Haiku 20 万；其余 40 万
 */
export function contextWindowOf(model: string | null | undefined): number {
  const m = (model ?? "").toLowerCase();
  return m.includes("[1m]")
    ? 1_000_000
    : m.includes("haiku")
      ? 200_000
      : 400_000;
}

/** 续跑一个会话前，上下文用到总量的这个比例就先压缩：同一件事一直在一个会话里做，不因为太长另起 */
export const COMPACT_RATIO = 0.5;

export function needsCompact(
  t: Pick<Task, "sessionId" | "contextTokens" | "model">,
): boolean {
  return (
    !!t.sessionId &&
    (t.contextTokens ?? 0) >= contextWindowOf(t.model) * COMPACT_RATIO
  );
}

/** 用无头模式在会话上跑一次 /compact：会话文件里写进压缩边界，之后 --resume 读到的就是压缩后的上下文 */
export const compactSession = (o: CompactOptions): Promise<string | null> =>
  new Promise((resolve) => {
    execFile(
      o.claudePath,
      ["-p", "--resume", o.sessionId, "--model", o.model, "/compact"],
      {
        cwd: o.cwd,
        env: o.env,
        timeout: 10 * 60_000,
        maxBuffer: 8 << 20,
        signal: o.signal,
      },
      (err, _out, stderr) =>
        resolve(
          err ? (String(stderr).trim() || err.message).slice(0, 300) : null,
        ),
    );
  });

type Outcome =
  | { kind: "stop" }
  /** output：还没开始执行就退出时，它在终端里留下的最后几行（多半就是起不来的原因） */
  | { kind: "exit"; code: number; output: string }
  | { kind: "abort"; reason: unknown }
  | { kind: "stuck"; blocked: boolean };

interface Live {
  /** 你用 /goal 定了目标、还没达成：这时 Stop 不代表做完，claude 核对完目标多半会接着干 */
  goalActive: boolean;
  /** 目标没达成时收到的 Stop：先压着，核对结果出来再决定收不收尾 */
  heldStop: { finish: () => void; timer: ReturnType<typeof setTimeout> } | null;
  /** 刚打进终端的斜杠命令还没见到动静：可能开了个面板（/usage、/mcp），下一句话之前要先关掉 */
  panelMaybeOpen: boolean;
  /** 画面上确实开着命令面板 */
  panel: boolean;
  tail: TranscriptTail;
  /** 你按 Esc 停止等后台，正在关 claude：退出时按「你打断了这一轮」收尾，不算意外退出 */
  stopping: boolean;
  /** 这一轮在等的结果；轮与轮之间（你在终端里接着聊）为 null */
  turn: ((o: Outcome) => void) | null;
  promptSeen: boolean;
  /** 这一轮要交给会话的 resumePrompt：claude 真收到（UserPromptSubmit）才从任务上清掉，起不来就留着给重新运行 / 重启续跑 */
  undelivered: string | null;
  /** 这一轮你提交 prompt 的时间：会话日志里早于它的「已打断」是旧的（续跑从头重读），不算 */
  promptAt: string | null;
  /** 起来后停在「会话起不来」界面（拉不到组织配置，多半是网络/代理拦了），正在替你按重试 */
  startupBlocked: boolean;
  /** 本次起进程时预期的会话文件和起读位置 */
  expected: { file: string; offset: number } | null;
  idle: ReturnType<typeof setTimeout> | null;
  /** 你在这一轮进行中换了模型：这一轮结束后带新模型重起 claude；在那之前会话日志里的旧模型不算数 */
  restartForModel: boolean;
  /** 本次 claude 进程的启动时间：更早发起的后台活已经随旧进程没了 */
  spawnedAt: number;
  /** 上一轮结束时还没回来的后台活（含挂了太久的）：它们没结束就不自动关终端（关了终端它们也就没了） */
  background: PendingBackground[];
  /** 你在确认卡上改过的那条消息：claude 照着改后的原文重发时直接放行，不再问一遍 */
  approvedEdit: {
    tool: string;
    field: string;
    value: string;
    rest: string;
  } | null;
  /** MCP 要你填的表单，按弹出的先后：第一张摆在确认卡上，答完换下一张。钩子一直挂着等 answer */
  forms: {
    confirm: PendingConfirm;
    answer: (output: unknown) => void;
    /** 没等到你答就断了（claude 不等了、终端退了） */
    drop: () => void;
  }[];
}

/** 读会话日志算没回来的后台活；读不到当没有 */
function backgroundOf(path: unknown, sinceMs: number): PendingBackground[] {
  if (typeof path !== "string" || !path) return [];
  try {
    return pendingBackground(readFileSync(path, "utf8"), Date.now(), sinceMs);
  } catch {
    return [];
  }
}

/** 会话日志里一条 assistant 消息实际用的模型；合成的消息（<synthetic>）不算 */
export function modelOf(m: unknown): string | null {
  const msg = m as { type?: unknown; message?: { model?: unknown } } | null;
  if (msg?.type !== "assistant") return null;
  const model = msg.message?.model;
  return typeof model === "string" && model && !model.startsWith("<")
    ? model
    : null;
}

/** 一条 assistant 消息发出时的上下文大小：输入（含缓存读写）+ 输出；不是 assistant 或没有 usage 返回 null */
export function contextTokensOf(m: unknown): number | null {
  const msg = m as {
    type?: unknown;
    message?: { usage?: Record<string, unknown> };
  } | null;
  if (msg?.type !== "assistant") return null;
  const u = msg.message?.usage;
  if (!u) return null;
  const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
  const total =
    n("input_tokens") +
    n("cache_creation_input_tokens") +
    n("cache_read_input_tokens") +
    n("output_tokens");
  return total > 0 ? total : null;
}

const now = () => new Date().toISOString();

/** 你按 Esc 打断时 claude 写进会话日志的那条 user 消息（打断工具调用时是「…for tool use]」） */
export function isInterrupt(m: Record<string, unknown>): boolean {
  if (m.type !== "user") return false;
  const content = (m.message as { content?: unknown } | undefined)?.content;
  const texts =
    typeof content === "string"
      ? [content]
      : Array.isArray(content)
        ? content
            .filter((b) => b && (b as { type?: unknown }).type === "text")
            .map((b) => String((b as { text?: unknown }).text ?? ""))
        : [];
  return texts.some((t) => t.trim().startsWith("[Request interrupted by user"));
}

/**
 * API 出错把这一轮掐断（断连、限流、超长等）：claude 往会话日志写一条 isApiErrorMessage 的假回复、不触发 Stop。
 * 是这种消息返回错误文字，否则 null
 */
export function apiErrorOf(m: Record<string, unknown>): string | null {
  if (m.type !== "assistant" || m.isApiErrorMessage !== true) return null;
  const content = (m.message as { content?: unknown } | undefined)?.content;
  const text = Array.isArray(content)
    ? content
        .filter((b) => b && (b as { type?: unknown }).type === "text")
        .map((b) => String((b as { text?: unknown }).text ?? ""))
        .join("\n")
        .trim()
    : typeof content === "string"
      ? content.trim()
      : "";
  return text || "API Error";
}

/**
 * 不是你说的话，但 claude 同样会触发 UserPromptSubmit：后台活跑完的通知、别的 claude 会话发来的消息。
 * 它们会让会话接着跑，但不代表你处理过还挂着的卡片
 */
export const isSystemPrompt = (prompt: string): boolean =>
  /^\s*(?:Another Claude session sent a message:\s*)?<(?:task-notification|cross-session-message)\b/.test(
    prompt,
  );

const CONFIRM_DETAIL_LIMIT = 2000;

/** 确认卡上给你看的内容：Bash 看命令，其余把参数逐项列出来 */
export function confirmDetail(input: unknown): string {
  let text: string;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const o = input as Record<string, unknown>;
    text =
      typeof o.command === "string"
        ? o.command
        : Object.entries(o)
            .map(
              ([k, v]) =>
                `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`,
            )
            .join("\n");
  } else text = input === undefined ? "" : JSON.stringify(input);
  return text.length > CONFIRM_DETAIL_LIMIT
    ? `${text.slice(0, CONFIRM_DETAIL_LIMIT)}…`
    : text;
}

/** 发消息类工具（send_slack_message、Slack 插件的 slack_send_message）：正文可以在确认卡上改了再发 */
const EDITABLE_SEND =
  /^(mcp__agent__send_slack_message|mcp__.*slack.*__slack_send_message)$/;

/** 确认卡上能改的正文：只有发 Slack 消息的 message；其余参数（发给谁）一并给人看 */
export function confirmEdit(
  tool: string,
  input: unknown,
): { field: string; value: string; rest: string } | null {
  if (!EDITABLE_SEND.test(tool)) return null;
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  if (typeof o.message !== "string") return null;
  const { message, ...rest } = o;
  return { field: "message", value: message, rest: confirmDetail(rest) };
}

/** 比对重发的正文时不计较首尾空白和换行风格 */
const sameText = (a: string, b: string) =>
  a.replace(/\r\n/g, "\n").trim() === b.replace(/\r\n/g, "\n").trim();

/** 去掉终端控制序列，只留文字，用来认启动时的确认框 */
export const stripAnsi = (s: string) =>
  s
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, " ")
    // 切字符集（ESC ( B）和零散控制符：漏掉会被当成屏幕上的字，攒几次就误以为框关了
    .replace(/\x1b[ -/]+[0-~]/g, "")
    .replace(/\x1b[@-_]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1a]/g, "");

/**
 * 启动时 claude 可能弹的确认框，agentd 替你选「是」：目录是 agentd 自己定的（核验过的 worktree 或配置的默认目录）。
 * 选项都是「No, exit」在前，往下一格回车。
 */
export const STARTUP_DIALOGS: { id: string; match: RegExp }[] = [
  { id: "trust", match: /trust\s*this\s*folder/i },
  {
    id: "bypass",
    match: /Bypass\s*Permissions\s*mode[\s\S]*Yes,?\s*I\s*accept/i,
  },
];

/** 本地命令有了输出后，隔这么久还没开跑就算完 */
const LOCAL_SETTLE_MS = 1500;
/** 按 Esc 关面板后，等 claude 重画输入框 */
const PANEL_CLOSE_MS = 600;

/** 替你答完启动确认框后，给 claude 换画面留的时间 */
const AUTO_ANSWER_GRACE_MS = 3000;

/**
 * 启动时拉不到组织配置的界面（「Claude Code can't start this session yet … reply came from a network proxy」）：
 * 不是要你答的确认框，是网络/代理偶发拦了 api.anthropic.com。claude 自己会退避重试，但间隔越拉越长、最后停下等人按。
 */
export const STARTUP_BLOCKED = /can'?t\s*start\s*this\s*session\s*yet/i;
export const STARTUP_BLOCKED_ERROR =
  "claude 会话起不来：拉不到组织配置（多半是网络或代理拦了 api.anthropic.com），重试了一阵还是不行。网络恢复后会自动重跑，也可以点「重新运行」";
export const STUCK_ERROR =
  "claude 起来了但一直没有开始执行，多半停在某个界面上：展开下面的画面看它停在哪，或点「重新运行」";

/** 还没开始执行就退出：把它留下的话带上，对话里直接看得到原因 */
export function startupExitError(code: number, output: string): string {
  return `claude 没起来就退出了（exit ${code}）${output ? `：${output}` : "，没有留下任何输出"}`;
}

/** 启动阶段的输出里最后几行有字的，拿来说明为什么没起来 */
export function lastLines(raw: string, n = 6): string {
  const lines = stripAnsi(raw)
    .split(/[\r\n]+/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    // 边框、转圈这类没有字的不要
    .filter((l) => /[\p{L}\p{N}]/u.test(l));
  return lines.slice(-n).join("\n").slice(-1000);
}

/** 框的底栏最后一项：权限确认、表单是 cancel，斜杠命令的面板还有 close / exit / go back。「esc to interrupt」是正在跑，不算 */
const DIALOG_FOOTER = /esc\s+to\s+(?:cancel|close|exit|go\s+back)/gi;

/** 输入框旁边的开工提示「[ Start ] enter to start · → to comment · esc to close」：不挡输入，不是框 */
const START_HINT = /(?:\[\s*Start\s*\]\s*)?enter\s*to\s*start\b[^\r\n]*?esc\s*to\s*close/gi;

/** 用来认框的屏幕文字：开工提示整条去掉，既不当成框的底栏，也不当成框关掉后重画的内容 */
const dialogScreen = (raw: string) => stripAnsi(raw).replace(START_HINT, " ");

/** 屏幕上最后一条底栏的起止位置 */
function lastFooter(screen: string): { at: number; end: number } | null {
  const m = [...screen.matchAll(DIALOG_FOOTER)].pop();
  return m ? { at: m.index, end: m.index + m[0].length } : null;
}

/** 框还开着时 claude 照样在刷的东西：转圈符号和计时（「⏺」「3」「1m 20s…」），不代表框关了 */
const dropTicks = (s: string) => s.replace(/[\s\d⏺·•✢✳✶✻✽∗*…]|(?<=\d)[hms]/gu, "");

/** 框里的字太长就省掉中间：开头说明是什么框，末尾是要点的选项，都得留着 */
const clipDialog = (text: string) =>
  text.length > 1000 ? `${text.slice(0, 400)}…\n…${text.slice(-600)}` : text;

/**
 * 终端此刻停在要你答的框上（工具权限确认、MCP 要你填的表单、启动时的确认）：这时打进去的字和回车都落在框里。
 * 认法：框的底栏「… · esc to cancel」是屏幕上最后画出来的东西（后面只会有计时在刷）；框关掉后 claude 会接着重画输入区。
 * 返回框里的文字，没停在框上返回 null。
 */
export function terminalDialog(
  raw: string,
): { from: string | null; text: string } | null {
  const screen = dialogScreen(raw);
  const footer = lastFooter(screen);
  if (!footer || dropTicks(screen.slice(footer.end)).length > 12) return null;
  const { at } = footer;
  // 只看最后一个框：框顶都是一条横线
  const box = screen.slice(0, at).split(/─{3,}/).pop() ?? "";
  const mcp = /MCP server\s*[“"]([^”"]+)[”"]\s*requests your input/i.exec(box);
  // 底栏那行（按键说明）不要
  const cut = box.search(/[\r\n][^\r\n]*$/);
  const lines: string[] = [];
  for (const l of (cut >= 0 ? box.slice(0, cut) : "").split(/[\r\n]+/)) {
    const t = l.replace(/\s+/g, " ").trim();
    if (!t || t === lines[lines.length - 1]) continue;
    if (mcp && t.includes("requests your input")) continue;
    lines.push(t);
  }
  const text = lines.join("\n");
  return {
    from: mcp ? mcp[1] : null,
    text: clipDialog(text),
  };
}

/** 命令面板开着时，对话里那张卡片的说明 */
export const PANEL_TEXT = "命令面板开着：在下面的画面里看或操作，直接发下一句话会先关掉它";

/** 斜杠命令的面板（/usage、/mcp、/config）顶边是一条「▔」，关掉后会重画输入框下面的「⏵⏵」。都没看到返回 null */
export function panelOpen(raw: string): boolean | null {
  const screen = stripAnsi(raw);
  const top = screen.lastIndexOf("▔▔▔▔▔▔▔▔");
  const input = screen.lastIndexOf("⏵⏵");
  return top < 0 && input < 0 ? null : top > input;
}

/** 停在框上时不收话：给你看的说明 */
export function pendingDialog(
  raw: string,
  /** 之前记下的框：计时刷久了，回放里已经没有框的画面，以它为准 */
  known: { from: string | null; text: string } | null = null,
): string | null {
  const d =
    terminalDialog(raw) ??
    (lastFooter(dialogScreen(raw)) ? null : known);
  if (!d) return null;
  return d.from
    ? `MCP「${d.from}」弹了个表单在等你填，话打不进去：在输入框上面的卡片里答完或取消，再发`
    : "有个确认框在等你回答，话打不进去：在输入框上面的卡片里答完或取消，再发";
}

/**
 * 不往下传的环境变量：agentd 自己若是从 Claude Code 里起的，会带着父会话的标记，
 * 子 claude 看到后把自己当成附属会话，不写会话 jsonl，执行日志就读不到。
 */
const INHERITED_SESSION_ENV =
  /^(CLAUDECODE$|CLAUDE_CODE_|CLAUDE_PID$|CLAUDE_AGENT_SDK|CLAUDE_EFFORT$)/;

/** 给子 claude 的环境：去掉父会话的标记，其余照传 */
export function childEnv(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && !INHERITED_SESSION_ENV.test(k)) env[k] = v;
  }
  return { ...env, ...extra };
}

/** 多行文字用括号粘贴发进去，免得中间的换行被当成提交 */
export const bracketed = (text: string) => `\x1b[200~${text}\x1b[201~`;

export function claudeArgs(o: {
  sessionId: string;
  resume: boolean;
  model: string;
  settings: unknown;
  mcp: unknown;
  rules: string;
  /** 自定义子 agent（--agents） */
  agents?: Record<string, AgentSpec>;
  /** 精简环境，见 isLean */
  lean?: boolean;
  /** 精简环境里挂 Slack 插件；没装为 null */
  leanSlack?: LeanSlack | null;
  /** 不给就只起会话、停在输入框等你（换模型后重起） */
  prompt: string | null;
}): string[] {
  return [
    ...(o.resume ? ["--resume", o.sessionId] : ["--session-id", o.sessionId]),
    "--model",
    o.model,
    "--dangerously-skip-permissions",
    "--settings",
    JSON.stringify({ ...(o.settings as object), ...o.leanSlack?.settings }),
    "--mcp-config",
    JSON.stringify(o.mcp),
    "--append-system-prompt",
    o.rules,
    "--disallowedTools",
    [...WORKTREE_TOOLS, ...(o.leanSlack?.disallowedTools ?? [])].join(","),
    ...(o.agents ? ["--agents", JSON.stringify(o.agents)] : []),
    ...(o.lean
      ? [
          "--setting-sources",
          "project",
          ...(o.leanSlack ? [] : ["--strict-mcp-config"]),
          "--tools",
          LEAN_TOOLS.join(","),
          "--disable-slash-commands",
        ]
      : ["--chrome"]),
    // --disallowedTools 等是可变参数：prompt 必须放在 -- 之后，否则会被吃掉
    ...(o.prompt === null ? [] : ["--", o.prompt]),
  ];
}

/** 斜杠命令（不含 /Users/… 这种路径） */
export const isSlash = (text: string) => /^\/[\w:-]+(\s|$)/.test(text.trim());
const isCompact = (text: string | null) => /^\/compact(\s|$)/.test(text?.trim() ?? "");

/** 会话日志里斜杠命令在本地跑完的输出（/context、/compact 等）：这类命令不触发 UserPromptSubmit 和 Stop */
export function isLocalOutput(m: Record<string, unknown>): boolean {
  const c =
    m.type === "system" && m.subtype === "local_command"
      ? m.content
      : m.type === "user"
        ? (m.message as { content?: unknown } | undefined)?.content
        : null;
  return typeof c === "string" && /^\s*<local-command-std(out|err)>/.test(c);
}

/** 一句话的去重键：同一个任务里同样的话只学一次 */
const chatKey = (taskId: string, text: string) =>
  `chat:${taskId}:${createHash("sha1").update(text.trim()).digest("hex")}`;

export class TerminalRunner {
  private live = new Map<string, Live>();
  /** 正在压缩上下文、压完就续跑的任务 */
  private compacting = new Set<string>();
  /** agentd 正在退出：终端是我们关的，不算任务失败 */
  private closing = false;

  constructor(private deps: TerminalRunnerDeps) {}

  /** 客户端在终端里打字：转给进程，并推迟空闲回收 */
  input(taskId: string, data: string): boolean {
    const ok = this.deps.terminals.write(taskId, data);
    if (ok) this.scheduleIdle(taskId);
    return ok;
  }

  /**
   * 任务换了模型（已写进任务）。claude 的 /model 会顺带改掉你全局的默认模型，所以不往终端里打，
   * 而是带新模型 --resume 重起进程：
   * - 终端没开着：下次起进程时生效
   * - 这一轮还在跑：跑完再重起
   * - 开着且空闲：马上重起，会话接着用
   */
  async switchModel(
    taskId: string,
  ): Promise<"next-run" | "after-turn" | "restarted"> {
    const l = this.live.get(taskId);
    if (!l || !this.deps.terminals.alive(taskId)) return "next-run";
    if (this.busy(taskId, l)) {
      l.restartForModel = true;
      return "after-turn";
    }
    await this.restartIdle(taskId);
    return "restarted";
  }

  /**
   * 终端关了（空闲回收、agentd 重启过）想接着聊：带钩子 --resume 重起这个会话，停在输入框等你。
   * 别在 shell 里自己 claude --resume：那样 agentd 收不到钩子，不知道它在跑，也不管护栏和记账。
   */
  async reopen(
    taskId: string,
    note = "—— 接着这个会话 ——",
  ): Promise<"already" | "reopened"> {
    const { ledger, terminals } = this.deps;
    const task = ledger.getTask(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    if (terminals.alive(taskId)) return "already";
    if (task.status === "running" || task.status === "queued")
      throw new Error("任务正在排队或运行，等它这一轮结束");
    if (!task.sessionId) throw new Error("这个任务没有 claude 会话可接");
    terminals.note(taskId, note);
    const error = await this.restartIdle(taskId);
    if (!terminals.alive(taskId))
      throw new Error(error ?? "claude 一起来就退出了");
    return "reopened";
  }

  /**
   * 对话模式里发一句话：终端开着就当成你在输入框里打字回车（这一轮还在跑时 claude 会排在后面处理）；
   * 终端关了就带着这句话另起一轮、--resume 同一个会话。排队中、或者没有 claude 会话的任务不收。
   * 上下文快满了要先压缩（几十秒）：话先记在任务上就返回，压缩和续跑在后面做；压缩期间再说的并进同一轮。
   */
  /** fromAgentd：agentd 自己拼的话（派需求等，里面有别人写的内容），不能当成你说的去学 */
  async say(
    taskId: string,
    text: string,
    o: { fromAgentd?: boolean } = {},
  ): Promise<"sent" | "resumed"> {
    if (o.fromAgentd) this.agentSaid.add(chatKey(taskId, text));
    const { ledger, terminals } = this.deps;
    const task = ledger.getTask(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    if (this.compacting.has(taskId)) {
      ledger.updateTask(taskId, {
        resumePrompt: task.resumePrompt
          ? `${task.resumePrompt}\n\n${text}`
          : text,
      });
      return "resumed";
    }
    // 两轮之间接着说、上下文又快满了：先压缩，再带着这句话续会话。
    // 压缩要关掉终端，还有后台活没结束时不做，话直接打进终端
    const l = this.live.get(taskId);
    if (l?.stopping) throw new Error("正在停后台任务，停好了再发一次");
    if (
      needsCompact(task) &&
      !(l?.background.length && terminals.alive(taskId)) &&
      !isCompact(text) &&
      !(l && this.busy(taskId, l)) &&
      task.status !== "running" &&
      task.status !== "queued"
    )
      return this.resumeWith(taskId, text);
    if (terminals.alive(taskId)) {
      // 上一条斜杠命令开的面板还占着输入框：先关掉。在跑的时候不按，Esc 会打断它
      if (l?.panelMaybeOpen && !this.busy(taskId, l)) {
        this.input(taskId, "\x1b");
        await new Promise((r) => setTimeout(r, PANEL_CLOSE_MS));
        l.panelMaybeOpen = false;
        if (l.panel) ledger.updateTask(taskId, { terminalDialog: null });
        l.panel = false;
      }
      const dialog = pendingDialog(
        terminals.replay(taskId),
        ledger.getTask(taskId)?.terminalDialog,
      );
      if (dialog) throw new Error(dialog);
      this.input(taskId, bracketed(text));
      await new Promise((r) => setTimeout(r, 150));
      if (l) l.panelMaybeOpen = isSlash(text);
      this.input(taskId, "\r");
      return "sent";
    }
    if (task.status === "running" || task.status === "queued")
      throw new Error("任务正在排队或启动，等它开起来再说");
    if (!task.sessionId) throw new Error("这个任务没有 claude 会话可接");
    return this.resumeWith(taskId, text);
  }

  /**
   * 带着这句话另起一轮（和队列里的任务走同一条路）：话先记在任务上，claude 真收到才清；
   * 起不来、卡在启动界面、断网都会记成任务失败，原因和没送到的话都留着，对话里看得到、点得了「重新运行」。
   */
  private resumeWith(taskId: string, text: string): "resumed" {
    const { ledger } = this.deps;
    supersedeForNewTurn(ledger, taskId);
    this.noteChat(taskId, text);
    const next = ledger.requeueWithPrompt(taskId, text);
    if (this.deps.startNow) this.deps.startNow(next);
    else void this.run(next, new AbortController());
    return "resumed";
  }

  /**
   * 任务换到另一个目录接着在同一个会话里做：claude 的会话记录按目录存，把会话文件（连同子 agent 的记录）
   * 复制到新目录名下，--resume 才找得到；空闲的终端还在旧目录，关掉，下一轮在新目录起
   */
  async relocate(
    taskId: string,
    o: { workspace?: Workspace; fullEnv?: boolean; devModel?: boolean },
  ): Promise<Task> {
    const { ledger, terminals, config } = this.deps;
    const task = ledger.getTask(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    const l = this.live.get(taskId);
    if (
      (l && this.busy(taskId, l)) ||
      task.status === "running" ||
      task.status === "queued"
    )
      throw new Error("它还在做：等这一轮停下再接着做");
    const moving = !!o.workspace && o.workspace.path !== task.cwd;
    // 要真动手干活：剧本给分诊指定的模型（例如 sonnet）换回默认模型；你自己换过的不动
    const tm = task.trigger?.model;
    const model =
      o.devModel && tm && (task.model ?? tm) === tm && tm !== config.model
        ? config.model
        : null;
    if (model) ledger.updateTask(taskId, { model });
    // 换环境（目录、工具、模型）都要重起 claude
    if (terminals.alive(taskId) && (moving || o.fullEnv || model))
      await terminals.kill(taskId);
    if (moving && task.sessionId) {
      const file = this.deps.sessionFile ?? defaultSessionFile;
      const from = file(task.cwd, task.sessionId);
      const to = file(o.workspace!.path, task.sessionId);
      if (existsSync(from) && !existsSync(to)) {
        mkdirSync(dirname(to), { recursive: true });
        cpSync(from, to);
        const sub = from.replace(/\.jsonl$/, "");
        if (existsSync(sub))
          cpSync(sub, to.replace(/\.jsonl$/, ""), { recursive: true });
      }
      terminals.note(taskId, `—— 换到 ${o.workspace!.path} 接着这个会话 ——`);
    }
    return ledger.moveTask(taskId, {
      ...(moving ? { workspace: o.workspace } : {}),
      ...(o.fullEnv ? { fullEnv: true } : {}),
    });
  }

  /** 会话上下文过半：关掉空闲的终端，在外面压缩完再续；压缩失败就照常续（claude 自己到顶也会压缩） */
  private async compactIfFull(id: string, signal: AbortSignal): Promise<void> {
    const t = this.deps.ledger.getTask(id);
    if (!t || !needsCompact(t) || signal.aborted) return;
    // 你自己发的就是 /compact：别压两遍
    if (isCompact(t.resumePrompt)) return;
    this.compacting.add(id);
    if (t.status === "queued")
      this.deps.ledger.updateTask(id, { queuedFor: "compacting" });
    try {
      await this.compact(id, t, signal);
    } finally {
      this.compacting.delete(id);
    }
  }

  private async compact(
    id: string,
    t: Task,
    signal: AbortSignal,
  ): Promise<void> {
    const { ledger, config, terminals } = this.deps;
    if (terminals.alive(id)) await terminals.kill(id);
    const k = Math.round((t.contextTokens ?? 0) / 1000);
    terminals.note(id, `—— 上下文已用 ${k}k，先压缩再接着做 ——`);
    const error = await (this.deps.compact ?? compactSession)({
      claudePath: config.claudePath,
      cwd: t.cwd,
      sessionId: t.sessionId!,
      model: t.model ?? config.model,
      env: childEnv(process.env, {
        ...gitHookEnv(this.deps.hooksDir, config.protectedBranches),
      }),
      signal,
    });
    if (signal.aborted) return;
    if (error) terminals.note(id, `—— 压缩没成功，直接接着做：${error} ——`);
    else ledger.updateTask(id, { contextTokens: null });
  }

  /** 开着、这一轮已经跑完在等你接着说话的任务终端（agentd 退出前记下，重启后重新打开） */
  idleTerminals(): string[] {
    const { ledger, terminals } = this.deps;
    return terminals.aliveIds().filter((id) => {
      const t = ledger.getTask(id);
      if (!t?.sessionId) return false;
      const l = this.live.get(id);
      return !(l
        ? this.busy(id, l)
        : t.status === "running" || t.status === "queued");
    });
  }

  private busy(taskId: string, l: Live): boolean {
    const status = this.deps.ledger.getTask(taskId)?.status;
    return !!l.turn || status === "running" || status === "queued";
  }

  /** 结束空闲的 claude，带任务当前的模型 --resume 重起，停在输入框等你；起不来返回原因 */
  private async restartIdle(id: string): Promise<string | null> {
    const { ledger, terminals } = this.deps;
    const old = this.live.get(id);
    if (old) old.restartForModel = false;
    const task = ledger.getTask(id);
    if (!task?.sessionId) return null;
    if (old && this.busy(id, old)) {
      old.restartForModel = true;
      return null;
    }
    await terminals.kill(id);
    // 等进程退出的这段时间里又开了一轮：那一轮会自己起进程
    if (this.live.has(id) || terminals.alive(id)) return null;
    const live = this.newLive(id);
    this.live.set(id, live);
    const token = this.register(task, live);
    const error = this.spawnClaude(task, live, token, null);
    if (error) terminals.note(id, error);
    else this.scheduleIdle(id);
    return error;
  }

  private newLive(id: string): Live {
    const { ledger } = this.deps;
    const live: Live = {
      goalActive: false,
      heldStop: null,
      panelMaybeOpen: false,
      panel: false,
      stopping: false,
      tail: new TranscriptTail((m) => {
        ledger.appendTranscript(id, m);
        if (isLocalOutput(m)) {
          live.panelMaybeOpen = false;
          // /goal 这类先有输出、紧接着就开跑：等一下，没开跑才算完
          if (live.turn && !live.promptSeen)
            setTimeout(() => this.settleLocal(id, live), LOCAL_SETTLE_MS).unref?.();
        }
        // 你在终端里自己 /model 换过也跟得上；等着换模型时旧模型的回复不算数
        const model = modelOf(m);
        if (
          model &&
          !live.restartForModel &&
          ledger.getTask(id)?.model !== model
        )
          ledger.updateTask(id, { model });
        const contextTokens = contextTokensOf(m);
        if (
          contextTokens !== null &&
          ledger.getTask(id)?.contextTokens !== contextTokens
        )
          ledger.updateTask(id, { contextTokens });
        // 你在终端里按 Esc 打断：claude 只往会话日志写一条「[Request interrupted by user…]」，不触发 Stop，
        // 这里替它收尾，不然任务一直挂在「执行中」
        if (
          isInterrupt(m) &&
          live.promptAt &&
          String(m.timestamp ?? "") >= live.promptAt &&
          ledger.getTask(id)?.status === "running"
        )
          this.finishRound(id, live, "", [], true);
        // API 出错掐断了这一轮：同样不触发 Stop（StopFailure 钩子也会兜一次，先到的收尾）
        const apiError = apiErrorOf(m);
        if (
          apiError &&
          live.promptAt &&
          String(m.timestamp ?? "") >= live.promptAt &&
          ledger.getTask(id)?.status === "running"
        )
          this.failRound(id, live, apiError);
      }, undefined, (g) => this.onGoal(id, live, g)),
      turn: null,
      promptSeen: false,
      undelivered: null,
      promptAt: null,
      startupBlocked: false,
      expected: null,
      idle: null,
      restartForModel: false,
      approvedEdit: null,
      forms: [],
      spawnedAt: Date.now(),
      background: [],
    };
    return live;
  }

  /** 目标核对结果：达成了才放行压着的收尾；没达成就接着干，已经收尾了的拉回执行中 */
  private onGoal(id: string, l: Live, g: { met: boolean; set: boolean }): void {
    l.goalActive = !g.met;
    if (g.set) return;
    const held = l.heldStop;
    this.dropHeldStop(l);
    if (g.met) return held?.finish();
    const { ledger, terminals } = this.deps;
    const t = ledger.getTask(id);
    if (l.turn || !t || t.status === "running" || !terminals.alive(id)) return;
    if (l.idle) clearTimeout(l.idle);
    l.idle = null;
    ledger.updateTask(id, { status: "running", finishedAt: null, error: null });
  }

  private dropHeldStop(l: Live): void {
    if (l.heldStop) clearTimeout(l.heldStop.timer);
    l.heldStop = null;
  }

  /** 续跑带的是本地命令：没有 Stop 钩子，命令跑完（或开了面板）就收尾，结果保留上一轮的 */
  private settleLocal(id: string, l: Live): void {
    if (!l.turn || l.promptSeen) return;
    const { ledger } = this.deps;
    const t = ledger.getTask(id);
    if (l.undelivered !== null && t?.resumePrompt === l.undelivered)
      ledger.updateTask(id, { resumePrompt: null });
    l.undelivered = null;
    l.promptSeen = true;
    this.finishRound(id, l, t?.result ?? "", []);
  }

  /** 关掉某个任务的终端（结束 claude 进程） */
  close(taskId: string): Promise<void> {
    return this.deps.terminals.kill(taskId);
  }

  /**
   * 打断正在跑的这一轮：往终端发 Esc。claude 还没收到这一轮的话（刚启动、卡在启动界面）或终端没开着时，
   * Esc 不起作用，返回 false，由调用方取消任务。
   */
  interrupt(taskId: string): boolean {
    const l = this.live.get(taskId);
    if (l?.turn && !l.promptSeen) return false;
    return this.input(taskId, "\x1b");
  }

  /**
   * 停止等后台：这一轮已经说完，Esc 对 claude 不起作用，只能关掉它，连同它起的后台命令。
   * 会话留着，之后发消息会 --resume 接着聊。
   */
  async stopBackground(taskId: string): Promise<void> {
    const { ledger, terminals } = this.deps;
    const l = this.live.get(taskId);
    if (l?.stopping) return;
    const waiting = () => {
      const t = ledger.getTask(taskId);
      return t?.status === "running" && !!t.waitingBackground && !l?.turn;
    };
    const pid = terminals.pid(taskId);
    if (!l || pid === null || !waiting())
      throw new Error("它没在等后台任务，看一眼现在在做什么");
    const { snapshot, kill } = this.deps.processes ?? {
      snapshot: snapshotDescendants,
      kill: killProcs,
    };
    // 先记下子进程：claude 退了就认不出哪些是它起的了
    const procs = await snapshot(pid);
    if (l.stopping) return;
    if (this.live.get(taskId) !== l || !waiting())
      throw new Error("后台任务刚回来，它已经接着做了");
    l.stopping = true;
    terminals.note(taskId, "—— 你停止了等待，后台任务一起停掉 ——");
    await terminals.kill(taskId);
    const left = await kill(procs);
    if (left.length)
      throw new Error(
        `有 ${left.length} 个后台进程没停掉（pid ${left.map((p) => p.pid).join("、")}）`,
      );
  }

  private scheduleIdle(taskId: string): void {
    const l = this.live.get(taskId);
    if (!l) return;
    if (l.idle) clearTimeout(l.idle);
    l.idle = null;
    // 这一轮还在跑、或在等后台活回来时不回收
    if (l.turn || l.background.length) return;
    l.idle = setTimeout(
      () => void this.deps.terminals.kill(taskId),
      this.deps.config.terminalIdleMinutes * 60_000,
    );
    l.idle.unref?.();
  }

  /** 你对它说的话：可能是在纠正它，交给 learner 去看 */
  /** agentd 自己打进终端、还没见到钩子回来的话 */
  private agentSaid = new Set<string>();

  private noteChat(taskId: string, text: string): void {
    const key = chatKey(taskId, text);
    if (this.agentSaid.delete(key) || !worthLearning(text)) return;
    const { ledger } = this.deps;
    ledger.addLearnSignal(
      {
        kind: "chat",
        taskId,
        text: text.trim(),
        before: ledger.getTask(taskId)?.result ?? null,
      },
      key,
      Date.now(),
    );
  }

  private toolContext(taskId: string): AgentToolContext {
    const { ledger, config } = this.deps;
    const task = ledger.getTask(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    return {
      task,
      ledger,
      slack: this.deps.slack?.poster ?? null,
      me: this.deps.slack?.me ?? null,
      limiter: this.deps.replyLimiter ?? new ReplyLimiter(20),
      repos: config.repos,
      meegle: this.deps.meegle,
    };
  }

  /** 后台活回来了、claude 又动起来了（调工具、收到新消息）：不再是「在等后台」 */
  private clearBackgroundWait(taskId: string): void {
    if (this.deps.ledger.getTask(taskId)?.waitingBackground)
      this.deps.ledger.updateTask(taskId, { waitingBackground: null });
  }

  /** 确认框没了（点过了、这一轮结束）；给了 toolUseId 时只清这一次调用的 */
  private clearConfirm(taskId: string, toolUseId?: string): void {
    const p = this.deps.ledger.getTask(taskId)?.pendingConfirm;
    if (!p) return;
    if (toolUseId && p.toolUseId && p.toolUseId !== toolUseId) return;
    this.deps.ledger.updateTask(taskId, { pendingConfirm: null });
    this.showForm(taskId);
  }

  /** agentd 重启前没答的 MCP 表单：卡片还在，claude 还没重新提交，现在答了没人收 */
  private orphanForm(taskId: string): PendingConfirm | null {
    const p = this.deps.ledger.getTask(taskId)?.pendingConfirm;
    if (!p?.form) return null;
    const waiting = this.live
      .get(taskId)
      ?.forms.some((f) => f.confirm.toolUseId === p.toolUseId);
    return waiting ? null : p;
  }

  /** 确认卡空着（或摆的是重启前留下的）就摆上下一张 MCP 表单 */
  private showForm(taskId: string): void {
    const next = this.live.get(taskId)?.forms[0];
    if (
      next &&
      (!this.deps.ledger.getTask(taskId)?.pendingConfirm ||
        this.orphanForm(taskId))
    )
      this.deps.ledger.updateTask(taskId, { pendingConfirm: next.confirm });
  }

  /** MCP 要你填表单：摆到对话里，挂着等你答；画不了的（要开网页的、字段类型不认识的）回空，claude 照旧在终端里弹 */
  private askForm(
    id: string,
    l: Live,
    i: HookInput,
    signal?: AbortSignal,
  ): Promise<unknown> | unknown {
    const fields =
      (i.mode ?? "form") === "form" ? formFields(i.requested_schema) : null;
    const from = i.mcp_server_name || "MCP";
    if (!fields || signal?.aborted) {
      console.error(
        `[agentd] MCP「${from}」的表单没能摆进对话，落回终端（任务 ${id}）：${fields ? "claude 已断开" : `画不了 mode=${i.mode} schema=${JSON.stringify(i.requested_schema)?.slice(0, 2000)}`}`,
      );
      return {};
    }
    const detail = i.message ?? "";
    // 重启前没答的同一张表单又提交上来了：沿用原来的卡片，你填到一半的还在，也不再通知一遍
    const old = this.orphanForm(id);
    const same =
      old?.tool === from &&
      old.detail === detail &&
      JSON.stringify(old.form?.fields) === JSON.stringify(fields)
        ? old
        : null;
    return new Promise((resolve) => {
      const form: Live["forms"][number] = {
        confirm: {
          tool: from,
          toolUseId: same?.toolUseId ?? `form-${randomUUID()}`,
          reason: `MCP「${from}」要你确认后才会继续`,
          detail,
          form: { from, fields },
          at: same?.at ?? now(),
        },
        answer: (output) => {
          l.forms = l.forms.filter((f) => f !== form);
          resolve(output);
          this.clearConfirm(id, form.confirm.toolUseId!);
        },
        drop: () => {
          // agentd 退出：卡片留着，下次启动接着等你答
          if (!this.closing) return form.answer({});
          l.forms = l.forms.filter((f) => f !== form);
          resolve({});
        },
      };
      l.forms.push(form);
      signal?.addEventListener("abort", () => form.drop(), { once: true });
      this.showForm(id);
    });
  }

  /**
   * 回答终端里的确认框：允许选第 1 项（Yes），拒绝按 Esc（No）。
   * 没有在等的确认框时不往终端里打字，免得按键落进输入框。
   */
  confirm(
    taskId: string,
    allow: boolean,
    edited?: string,
    form?: { id: string; values: Record<string, unknown> },
  ): void {
    const { ledger, terminals } = this.deps;
    const task = ledger.getTask(taskId);
    if (!task) throw new Error(`任务不存在：${taskId}`);
    const p = task.pendingConfirm;
    if (!p) throw new Error("没有在等你确认的操作");
    if (this.orphanForm(taskId))
      throw new Error(
        "agentd 刚重启过，Claude 还在重新提交这张表单，等它连上再点一次",
      );
    if (!terminals.alive(taskId)) {
      ledger.updateTask(taskId, { pendingConfirm: null });
      throw new Error("终端已经关了，确认框不在了");
    }
    if (p.form || form) {
      // 对着哪张表单答的必须对得上：免得刚换了一张，把上一张的同意按到它头上
      const f = this.live
        .get(taskId)
        ?.forms.find((x) => x.confirm.toolUseId === p.toolUseId);
      if (!f || !p.form || form?.id !== p.toolUseId)
        throw new Error("这张表单已经不在了，看一眼现在等你确认的是什么");
      f.answer(
        allow
          ? formOutput("accept", formContent(p.form, form.values))
          : formOutput("decline"),
      );
      return;
    }
    const edit = p.edit;
    const changed =
      allow && edit && edited !== undefined && !sameText(edited, edit.value);
    if (changed && !edited.trim()) throw new Error("消息不能为空");
    if (!changed) {
      terminals.write(taskId, allow ? "1" : "\x1b");
      ledger.updateTask(taskId, { pendingConfirm: null });
      this.showForm(taskId);
      this.scheduleIdle(taskId);
      return;
    }
    // 你改了正文：终端里的确认框只能放行原参数，所以先拒掉，再让 claude 照你改的原文重发；
    // 记下改后的原文，重发时护栏直接放行，不再问你一遍
    const l = this.live.get(taskId);
    if (l)
      l.approvedEdit = {
        tool: p.tool,
        field: edit.field,
        value: edited,
        rest: edit.rest,
      };
    terminals.write(taskId, "\x1b");
    ledger.updateTask(taskId, { pendingConfirm: null });
    ledger.addLearnSignal(
      { kind: "edit", taskId, before: edit.value, after: edited },
      `edit:${taskId}:${p.toolUseId ?? now()}`,
      Date.now(),
    );
    const tool = p.tool.replace(/^mcp__.*__/, "");
    const text = [
      `${EDITED_NOTE}请重新调用 ${tool}，除 ${edit.field} 外的参数不变（${edit.rest.replace(/\n/g, "；")}），${edit.field} 一字不改地用下面这段：`,
      "",
      edited,
    ].join("\n");
    setTimeout(() => {
      if (!terminals.alive(taskId)) return;
      this.input(taskId, bracketed(text));
      setTimeout(() => this.input(taskId, "\r"), 150);
    }, 400).unref?.();
  }

  /** 这个任务的钩子处理：护栏、记账、轮次开始与结束 */
  private register(task: Task, l: Live): string {
    const { ledger } = this.deps;
    const id = task.id;
    const { preToolUse, postToolUse, postToolUseFailure } = toolHooks(
      task,
      this.deps,
      { canAsk: true },
    );
    const meta = (i: HookInput) => ({ toolUseId: i.tool_use_id, cwd: i.cwd });
    return this.deps.hub.register(
      id,
      {
        PreToolUse: async (i) => {
          this.clearBackgroundWait(id);
          const d = await preToolUse(
            String(i.tool_name ?? ""),
            i.tool_input,
            meta(i),
          );
          if (!d.allow) return denyOutput(d.reason);
          if (!d.ask) return d.updatedInput ? allowOutput(d.updatedInput) : {};
          const tool = String(i.tool_name ?? "");
          const edit = confirmEdit(tool, i.tool_input);
          // 照你在确认卡上改的原文重发：直接放行（换了收件人或内容对不上就照常问）
          const ok = l.approvedEdit;
          if (
            ok &&
            edit &&
            ok.tool === tool &&
            ok.rest === edit.rest &&
            sameText(ok.value, edit.value)
          ) {
            l.approvedEdit = null;
            return {};
          }
          // claude 会在终端里弹确认框：记下来，对话视图和今日页才知道它在等你
          ledger.updateTask(id, {
            pendingConfirm: {
              tool: String(i.tool_name ?? ""),
              toolUseId: i.tool_use_id ?? null,
              reason: d.ask,
              detail: confirmDetail(i.tool_input),
              edit,
              at: now(),
            },
          });
          return askOutput(d.ask);
        },
        PostToolUse: (i) => {
          this.clearConfirm(id, i.tool_use_id);
          return postToolUse(
            String(i.tool_name ?? ""),
            i.tool_input,
            i.tool_response,
            meta(i),
          ).then(() => ({}));
        },
        PostToolUseFailure: (i) => {
          this.clearConfirm(id, i.tool_use_id);
          return postToolUseFailure(
            String(i.tool_name ?? ""),
            i.tool_input,
            String(i.error ?? ""),
            meta(i),
          ).then(() => ({}));
        },
        Elicitation: (i, signal) => this.askForm(id, l, i, signal),
        UserPromptSubmit: (i) => {
          // 起会话、续跑时 agentd 交代的第一句不算；之后进来的才是你在终端 / 对话框里说的
          if (l.promptSeen && l.undelivered === null)
            this.noteChat(id, i.prompt ?? "");
          l.promptSeen = true;
          l.panelMaybeOpen = false;
          this.dropHeldStop(l);
          if (l.undelivered !== null) {
            if (ledger.getTask(id)?.resumePrompt === l.undelivered)
              ledger.updateTask(id, { resumePrompt: null });
            l.undelivered = null;
          }
          l.promptAt = now();
          const bySystem = isSystemPrompt(i.prompt ?? "");
          // MCP 表单不清：还挂着的、重启前留下等 claude 重新提交的，都等你答
          if (!bySystem && !ledger.getTask(id)?.pendingConfirm?.form)
            this.clearConfirm(id);
          this.clearBackgroundWait(id);
          if (i.session_id && i.session_id !== ledger.getTask(id)?.sessionId)
            ledger.updateTask(id, { sessionId: i.session_id });
          if (i.transcript_path)
            l.tail.follow(
              i.transcript_path,
              l.expected?.file === i.transcript_path ? l.expected.offset : 0,
            );
          if (l.idle) clearTimeout(l.idle);
          l.idle = null;
          // 两轮之间你在终端里接着说了话（对话框里发的也是打进终端）：任务回到执行中，
          // 上一轮留给你的卡片作废——你已经在对话里推进了，它还要你定会重新问。
          // 后台活回来等系统消息叫醒的不算你推进，卡片留着等你答
          const t = ledger.getTask(id);
          if (!l.turn && t && t.status !== "running") {
            ledger.updateTask(id, {
              status: "running",
              finishedAt: null,
              error: null,
              waitingFor: null,
            });
            if (!bySystem) supersedeForNewTurn(ledger, id);
          }
          return {};
        },
        Stop: (i) => {
          l.tail.flush();
          const result =
            typeof i.last_assistant_message === "string"
              ? i.last_assistant_message.trim()
              : "";
          const finish = () =>
            this.finishRound(id, l, result, backgroundOf(i.transcript_path, l.spawnedAt));
          this.dropHeldStop(l);
          if (!l.goalActive) finish();
          else {
            // 迟迟没有核对结果（目标被清掉、核对出错）：照常收尾
            const timer = setTimeout(() => {
              l.heldStop = null;
              finish();
            }, this.deps.goalCheckMs ?? 60_000);
            timer.unref?.();
            l.heldStop = { finish, timer };
          }
          return {};
        },
        StopFailure: (i) => {
          l.tail.flush();
          if (ledger.getTask(id)?.status !== "running") return {};
          const msg =
            typeof i.last_assistant_message === "string" &&
            i.last_assistant_message.trim()
              ? i.last_assistant_message.trim()
              : `API Error${i.error ? `：${i.error}` : ""}`;
          this.failRound(id, l, msg);
          return {};
        },
      },
      () => this.toolContext(id),
    );
  }

  /** 一轮结束（Stop 钩子，或你按 Esc 打断）：记下结果，放开 run() 在等的这一轮 */
  private finishRound(
    id: string,
    l: Live,
    result: string,
    background: PendingBackground[],
    interrupted = false,
  ): void {
    this.dropHeldStop(l);
    this.clearConfirm(id);
    l.background = background;
    endTurn(this.deps.ledger, id, result, {}, background, interrupted);
    this.releaseRound(id, l);
  }

  /** 一轮被 API 错误掐断：任务记为失败，你在对话里接着说话会回到执行中 */
  private failRound(id: string, l: Live, error: string): void {
    this.dropHeldStop(l);
    this.clearConfirm(id);
    l.background = [];
    this.deps.ledger.updateTask(id, {
      status: "failed",
      error,
      waitingBackground: null,
      finishedAt: now(),
    });
    this.releaseRound(id, l);
  }

  /** 放开 run() 在等的这一轮，进入空闲计时 */
  private releaseRound(id: string, l: Live): void {
    const turn = l.turn;
    l.turn = null;
    turn?.({ kind: "stop" });
    // 后台子 agent 的表单可能还挂着：收尾时确认卡清掉了，再摆上
    this.showForm(id);
    this.scheduleIdle(id);
    // 这一轮中途换了模型：等钩子回完再重起
    if (l.restartForModel)
      setTimeout(() => void this.restartIdle(id), 500).unref?.();
  }

  async run(task: Task, abort: AbortController): Promise<Task> {
    const { ledger, config, terminals } = this.deps;
    const id = task.id;
    // 上下文快满了：先压缩再接着做（要在标成执行中之前：关掉空闲终端时执行中的任务会被当成意外退出）
    await this.compactIfFull(id, abort.signal);
    if (abort.signal.aborted) return this.markAborted(id, abort.signal.reason);
    // 压缩期间你可能又补了几句，以任务上最新的为准
    task = ledger.getTask(id) ?? task;
    ledger.updateTask(id, {
      status: "running",
      startedAt: now(),
      error: null,
      waitingFor: null,
    });
    const prompt = task.resumePrompt ?? task.prompt;

    let l = this.live.get(id);
    if (!l || !terminals.alive(id)) {
      l = this.newLive(id);
      this.live.set(id, l);
    }
    const live = l;
    if (live.idle) clearTimeout(live.idle);
    live.idle = null;
    const token = this.register(ledger.getTask(id) ?? task, live);

    const outcome = new Promise<Outcome>((resolve) => {
      live.turn = resolve;
    });
    const finishTurn = (o: Outcome) => {
      const turn = live.turn;
      live.turn = null;
      turn?.(o);
    };
    const onAbort = () =>
      finishTurn({ kind: "abort", reason: abort.signal.reason });
    if (abort.signal.aborted) onAbort();
    else abort.signal.addEventListener("abort", onAbort, { once: true });

    live.promptSeen = false;
    live.undelivered = task.resumePrompt;
    live.startupBlocked = false;
    if (terminals.alive(id)) {
      // 终端还开着（上一轮做完在等）：直接把新的话打进去
      terminals.write(id, bracketed(prompt));
      setTimeout(() => terminals.write(id, "\r"), 150);
    } else {
      if (terminals.info(id))
        terminals.note(
          id,
          task.sessionId !== null
            ? "—— agentd 续跑这个会话 ——"
            : "—— agentd 重新开始 ——",
        );
      const error = this.spawnClaude(task, live, token, prompt);
      if (error) {
        abort.signal.removeEventListener("abort", onAbort);
        return ledger.updateTask(id, {
          status: "failed",
          error,
          finishedAt: now(),
        });
      }
    }
    // 到点还没提交 prompt 就算卡住；停在「会话起不来」界面时在替你重试，放宽到 blockedMaxMs
    const startedAt = Date.now();
    const blockedMaxMs = this.deps.blockedMaxMs ?? 10 * 60_000;
    // /compact 压完才有动静，长会话要几分钟
    const timeoutMs = isCompact(prompt)
      ? blockedMaxMs
      : (this.deps.startupTimeoutMs ?? 90_000);
    let startup: ReturnType<typeof setTimeout>;
    const checkStartup = () => {
      if (live.promptSeen) return;
      if (live.startupBlocked && Date.now() - startedAt < blockedMaxMs) {
        startup = setTimeout(checkStartup, Math.min(timeoutMs, 15_000));
        startup.unref?.();
        return;
      }
      finishTurn({ kind: "stuck", blocked: live.startupBlocked });
    };
    startup = setTimeout(checkStartup, timeoutMs);
    startup.unref?.();

    const o = await outcome;
    clearTimeout(startup);
    abort.signal.removeEventListener("abort", onAbort);

    if (o.kind === "abort") {
      await terminals.kill(id);
      live.tail.stop();
      this.markAborted(id, o.reason);
    } else if (o.kind === "exit") {
      live.tail.stop();
      const t = ledger.getTask(id);
      if (t && t.status === "running")
        ledger.updateTask(id, {
          status: "failed",
          error: live.promptSeen
            ? `claude 退出了（exit ${o.code}），没有给出结果`
            : startupExitError(o.code, o.output),
          finishedAt: now(),
        });
    } else if (o.kind === "stuck") {
      // 终端留着给你看卡在哪，空闲时间到了再回收
      ledger.updateTask(id, {
        status: "failed",
        error: o.blocked ? STARTUP_BLOCKED_ERROR : STUCK_ERROR,
        finishedAt: now(),
      });
      this.scheduleIdle(id);
    }
    return ledger.getTask(id)!;
  }

  private markAborted(id: string, reason: unknown): Task {
    const p = this.deps.ledger.getTask(id)?.pendingConfirm;
    return this.deps.ledger.updateTask(id, {
      ...(reason === SHUTDOWN
        ? {
            status: "failed",
            error: INTERRUPTED_ERROR,
            // 没答的 MCP 表单留着，重启后接着等你答
            pendingConfirm: p?.form ? p : null,
          }
        : { status: "cancelled", error: "已取消" }),
      finishedAt: now(),
    });
  }

  /**
   * 在伪终端里起 claude：新会话或 --resume 接着上次的；prompt 为 null 时只起来停在输入框。
   * 用的模型写回任务（客户端据此显示）。起不来时收拾干净，返回错误说明。
   */
  private spawnClaude(
    task: Task,
    live: Live,
    token: string,
    prompt: string | null,
  ): string | null {
    const { ledger, config, terminals } = this.deps;
    const id = task.id;
    const current = ledger.getTask(id) ?? task;
    const sessionId = current.sessionId ?? randomUUID();
    const resume = current.sessionId !== null;
    if (!resume) ledger.updateTask(id, { sessionId });
    const model = current.model ?? current.trigger?.model ?? config.model;
    if (current.model !== model) ledger.updateTask(id, { model });
    const file = (this.deps.sessionFile ?? defaultSessionFile)(
      task.cwd,
      sessionId,
    );
    live.expected = { file, offset: fileSize(file) };
    live.tail.follow(file, live.expected.offset);

    const base = this.deps.baseUrl;
    const auth = { Authorization: `Bearer ${token}` };
    const settings = {
      hooks: Object.fromEntries(
        HOOK_EVENTS.map((ev) => [
          ev,
          [
            {
              hooks: [
                {
                  type: "http",
                  url: `${base}/hooks/${id}/${ev}`,
                  headers: auth,
                  timeout: hookTimeout(ev),
                },
              ],
            },
          ],
        ]),
      ),
    };
    const mcp = {
      mcpServers: {
        agent: { type: "http", url: `${base}/mcp/${id}`, headers: auth },
      },
    };
    const rules = systemRules(
      ledger,
      current,
      Boolean(this.deps.slackPlugin),
    );
    const lean = isLean(current);
    const slack =
      lean && this.deps.slackPlugin
        ? leanSlack(this.deps.slackPlugin, task.cwd)
        : null;
    const args = claudeArgs({
      sessionId,
      resume,
      model,
      settings,
      mcp,
      rules,
      agents: codeAnalyst(config.model),
      lean,
      leanSlack: slack,
      prompt,
    });
    const env = childEnv(process.env, {
      ...gitHookEnv(this.deps.hooksDir, config.protectedBranches),
      TERM: "xterm-256color",
      COLORTERM: "truecolor",
      ...slack?.env,
    });
    // 起会话的目录（比如当时的 worktree）已经删了：claude 进不去目录会一声不吭地退出。
    // 会话记录按这个目录存，换目录 --resume 找不到，所以建个空目录接着会话
    if (resume && !existsSync(task.cwd)) {
      try {
        mkdirSync(task.cwd, { recursive: true });
        terminals.note(
          id,
          `—— 起会话的目录已经删了，建了个空目录 ${task.cwd} 接着会话 ——`,
        );
      } catch {
        // 建不了就照常起，起不来会在下面记一笔
      }
    }
    let proc;
    try {
      proc = this.deps.spawn(config.claudePath, args, {
        cwd: task.cwd,
        env,
        ...DEFAULT_SIZE,
      });
    } catch (e) {
      this.deps.hub.unregister(id);
      live.tail.stop();
      this.live.delete(id);
      return `启动 claude 失败：${e instanceof Error ? e.message : String(e)}`;
    }
    terminals.attach(id, proc);
    // 启动时的确认框：每种只答一次，开始执行后不再看
    const answered = new Set<string>();
    let screen = "";
    let printed = false;
    let retrying: ReturnType<typeof setInterval> | null = null;
    const stopRetrying = () => {
      if (retrying) clearInterval(retrying);
      retrying = null;
    };
    // 终端画面上的框：攒一小会儿再看最后的画面，变了才记进任务
    let raw = "";
    let dialogCheck: ReturnType<typeof setTimeout> | null = null;
    /** 最近一次替你答启动确认框的时间：刚答完、画面还没换时不摆卡片，免得闪一下又没了 */
    let autoAnsweredAt = 0;
    const syncDialog = (d: { from: string | null; text: string } | null) => {
      const before = ledger.getTask(id)?.terminalDialog ?? null;
      if (!d && !before) return;
      if (d && before && d.from === before.from && d.text === before.text)
        return;
      ledger.updateTask(id, {
        terminalDialog: d ? { ...d, at: new Date().toISOString() } : null,
      });
    };
    const scheduleDialogCheck = () => {
      dialogCheck = setTimeout(() => {
        dialogCheck = null;
        if (this.live.get(id) !== live) return;
        // 命令面板：发过斜杠命令、还没见到动静时才看
        const slash = live.undelivered !== null && isSlash(live.undelivered);
        live.panel =
          (live.panelMaybeOpen || slash) && (panelOpen(raw) ?? live.panel);
        // 面板里动画、计时刷个不停，不拿画面文字当说明，免得卡片跟着跳
        const d = live.panel
          ? { from: null, text: PANEL_TEXT }
          : terminalDialog(raw);
        // 过了这几秒框还在，说明没答掉：照常摆出来给你
        if (
          d &&
          Date.now() - autoAnsweredAt < AUTO_ANSWER_GRACE_MS &&
          STARTUP_DIALOGS.some((s) => s.match.test(stripAnsi(raw)))
        )
          return scheduleDialogCheck();
        syncDialog(d);
        // 续跑带的命令开了个面板停在那：不会再有动静了，别等到超时算失败
        if (live.panel && slash) {
          this.settleLocal(id, live);
          live.panelMaybeOpen = true;
        }
      }, this.deps.dialogCheckMs ?? 400);
      dialogCheck.unref?.();
    };
    proc.onData((data) => {
      printed = true;
      // 计时一秒刷几次，攒久了会把框顶出去：只有计时的输出不留
      if (dropTicks(stripAnsi(data))) raw = (raw + data).slice(-8000);
      if (!dialogCheck) scheduleDialogCheck();
      if (live.promptSeen) return stopRetrying();
      screen = (screen + stripAnsi(data)).slice(-6000);
      // 会话起不来：光标默认停在「Retry now」，隔一阵按一次回车，网络恢复就接着跑
      if (!retrying && STARTUP_BLOCKED.test(screen)) {
        live.startupBlocked = true;
        terminals.note(
          id,
          "—— 拉不到组织配置，会话起不来：agentd 会隔一阵替你按重试 ——",
        );
        retrying = setInterval(() => {
          if (live.promptSeen) return stopRetrying();
          proc.write("\r");
        }, this.deps.blockedRetryMs ?? 20_000);
        retrying.unref?.();
      }
      for (const d of STARTUP_DIALOGS) {
        if (answered.has(d.id) || !d.match.test(screen)) continue;
        answered.add(d.id);
        autoAnsweredAt = Date.now();
        screen = "";
        setTimeout(() => proc.write("\x1b[B\r"), 300);
      }
    });
    proc.onExit((e) => {
      stopRetrying();
      // 压着收尾时终端退了：这一轮其实已经说完，照常收尾
      const held = live.heldStop;
      this.dropHeldStop(live);
      if (held && !this.closing) held.finish();
      for (const f of [...live.forms]) f.drop();
      if (dialogCheck) clearTimeout(dialogCheck);
      dialogCheck = null;
      syncDialog(null);
      this.deps.hub.unregister(id);
      live.tail.stop();
      if (live.idle) clearTimeout(live.idle);
      if (this.live.get(id) === live) this.live.delete(id);
      if (!printed)
        terminals.note(id, `—— claude 没起来就退出了（exit ${e.exitCode}）——`);
      const turn = live.turn;
      live.turn = null;
      if (live.stopping && !this.closing && ledger.getTask(id)?.status === "running")
        this.finishRound(id, live, ledger.getTask(id)?.result ?? "", [], true);
      else if (turn) turn({ kind: "exit", code: e.exitCode, output: live.promptSeen ? "" : lastLines(raw) });
      else if (!this.closing && ledger.getTask(id)?.status === "running")
        // agentd 退出时不动它：这一轮已说完在等后台活、或你接着聊的那一轮，不在队列里，
        // 留着「在跑」，下次启动 recoverInterrupted 就会续上。
        // 两轮之间你接着聊的那一轮还没结束，终端就退了
        ledger.updateTask(id, {
          status: "failed",
          error: `终端已退出（exit ${e.exitCode}）`,
          finishedAt: now(),
        });
    });
    return null;
  }

  /** agentd 退出：结束所有终端 */
  shutdown(): Promise<void> {
    this.closing = true;
    return this.deps.terminals.killAll();
  }
}
