import { query } from "@anthropic-ai/claude-agent-sdk";
import { dmWaitKeys, sentMessage } from "../slack/dm-wait.js";
import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import type { Task } from "@personal-agent/protocol";
import type { Config } from "../config.js";
import { classify } from "../guard/classify.js";
import { gitHookEnv } from "../guard/githooks.js";
import {
  WORKTREE_TOOLS,
  evaluate,
  type GuardContext,
  type GuardDecision,
} from "../guard/guard.js";
import { INTERRUPTED_ERROR } from "../ledger/ledger.js";
import { commentTaskInDev } from "../meegle/comments.js";
import type { Ledger } from "../ledger/ledger.js";
import { agentToolServer } from "../agent/server.js";
import {
  ALREADY_REPLIED,
  noteReply,
  prepareReply,
  ReplyLimiter,
  type AgentToolContext,
  type SlackPoster,
} from "../agent/tools.js";
import {
  isSourceReply,
  leanSlack,
  sourceArgs,
  type LeanSlack,
} from "../slack/plugin.js";
import { replyTargetOf } from "../slack/reply-target.js";
import { systemRules } from "../learning/prompt.js";
import { endTurn } from "./turn-end.js";

export interface HookMeta {
  toolUseId?: string;
  /** SDK 告诉我们的当前目录（会跟随 Bash 的 cd） */
  cwd?: string;
}
export type PreHook = (
  tool: string,
  input: unknown,
  meta: HookMeta,
) => Promise<GuardDecision>;
export type PostHook = (
  tool: string,
  input: unknown,
  output: unknown,
  meta: HookMeta,
) => Promise<void>;
export type PostFailureHook = (
  tool: string,
  input: unknown,
  error: string,
  meta: HookMeta,
) => Promise<void>;

/** 关机时中止任务用的 reason：任务记为中断失败，而不是用户取消。 */
export const SHUTDOWN = "agentd-shutdown";

export interface RunnerQueryOptions {
  cwd: string;
  model: string;
  resume?: string;
  abortController: AbortController;
  appendSystemPrompt: string;
  env: Record<string, string>;
  /** 进程内 MCP 服务（agent 工具），原样交给 SDK */
  mcpServers?: Record<string, unknown>;
  /** 自定义子 agent（SDK 的 AgentDefinition），原样交给 SDK */
  agents?: Record<string, AgentSpec>;
  /** 精简环境，见 isLean */
  lean?: boolean;
  /** 精简环境里挂 Slack 插件；没装为 null */
  leanSlack?: LeanSlack | null;
  preToolUse: PreHook;
  postToolUse: PostHook;
  postToolUseFailure: PostFailureHook;
}

export interface AgentSpec {
  description: string;
  prompt: string;
  model?: string;
}

/** 读代码、分析代码的子 agent 名 */
export const CODE_ANALYST = "code-analyst";

/**
 * 主线可以跑便宜的模型（例如 Slack 分诊用 sonnet），读代码、分析代码交给这个子 agent，
 * 它固定用 config.model（写代码的模型）。
 */
export function codeAnalyst(model: string): Record<string, AgentSpec> {
  return {
    [CODE_ANALYST]: {
      description:
        "读代码、查代码、分析代码（字段/文案/逻辑从哪来、为什么这样、要改哪里怎么改）时用它。把问题、仓库或 worktree 路径、要查的环境（分支）交代清楚。只读，不改文件。",
      prompt: [
        "你负责读代码、分析代码，回答交给你的问题。",
        "- 只读：不准改文件、不准 checkout、不准提交；查远端用 git fetch / git grep / git show。",
        "- 结论先行，每条结论附上依据：仓库/路径（必要时行号或代码片段）。查不到确定答案就直说查不到，不要猜。",
      ].join("\n"),
      model,
    },
  };
}

/** 精简环境里的内置工具：够读消息、查代码、交给子 agent；agent 自己的工具走 MCP，不受影响 */
export const LEAN_TOOLS = ["Bash", "Read", "Grep", "Glob", "Agent"] as const;

/**
 * Slack 分诊任务（还没落到 worktree 开发的）跑精简环境：不加载全局配置（CLAUDE.md、记忆、插件）、
 * 不挂 skill 和别的 MCP（装了 Slack 插件的只挂它，回消息要用，见 leanSlack），内置工具只留 LEAN_TOOLS。完整环境一启动就要 6 万多 token，精简后 1 万出头。
 */
export function isLean(
  task: Pick<Task, "source" | "workspace" | "fullEnv">,
): boolean {
  return task.source === "slack" && !task.workspace && !task.fullEnv;
}

export type QueryFn = (args: {
  prompt: string;
  options: RunnerQueryOptions;
}) => AsyncIterable<unknown>;

export interface RunnerDeps {
  ledger: Ledger;
  config: Config;
  query: QueryFn;
  currentBranch: GuardContext["currentBranch"];
  /** git 钩子兜底目录（installGitHooks 生成） */
  hooksDir: string;
  /** Slack（未配置 token 时为 null）与我的用户 ID */
  slack?: { poster: SlackPoster; me: string } | null;
  replyLimiter?: ReplyLimiter;
  /** 开着的 Slack 插件（slackPluginKey）：有就用它回来源会话；没有照旧用 reply_slack */
  slackPlugin?: string | null;
  /** 自动回 Meegle 评论用；没接 Meegle 为空 */
  meegle?: AgentToolContext["meegle"];
}

/** 把 RunnerQueryOptions 映射到真实 Agent SDK（签名见 SDK_NOTES.md）。 */
export const sdkQuery: QueryFn = ({ prompt, options }) => {
  const pre: HookCallback = async (input, toolUseId) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const d = await options.preToolUse(input.tool_name, input.tool_input, {
      toolUseId: input.tool_use_id ?? toolUseId,
      cwd: input.cwd,
    });
    if (d.allow)
      return d.updatedInput
        ? {
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "allow",
              updatedInput: d.updatedInput,
            },
          }
        : {};
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: d.reason,
      },
    };
  };
  const post: HookCallback = async (input, toolUseId) => {
    if (input.hook_event_name === "PostToolUse")
      await options.postToolUse(
        input.tool_name,
        input.tool_input,
        input.tool_response,
        { toolUseId: input.tool_use_id ?? toolUseId, cwd: input.cwd },
      );
    return {};
  };
  const failure: HookCallback = async (input, toolUseId) => {
    if (input.hook_event_name === "PostToolUseFailure")
      await options.postToolUseFailure(
        input.tool_name,
        input.tool_input,
        input.error,
        { toolUseId: input.tool_use_id ?? toolUseId, cwd: input.cwd },
      );
    return {};
  };
  return query({
    prompt,
    options: {
      cwd: options.cwd,
      model: options.model,
      resume: options.resume,
      abortController: options.abortController,
      env: options.env,
      // 进程内 MCP 服务由 agentToolServer 生成，类型即 SDK 的 McpSdkServerConfigWithInstance
      mcpServers: options.mcpServers as never,
      agents: options.agents,
      ...(options.lean
        ? {
            settingSources: ["project"],
            ...(options.leanSlack
              ? { settings: options.leanSlack.settings }
              : { strictMcpConfig: true }),
            tools: [...LEAN_TOOLS],
            skills: [],
          }
        : { settingSources: ["user", "project"] }),
      // worktree 由派活时指定：不给 agent 进出 worktree 的工具（护栏里也拦）
      disallowedTools: [
        ...WORKTREE_TOOLS,
        ...(options.leanSlack?.disallowedTools ?? []),
      ],
      // SDK 是非交互模式，CLI 会忽略全局「Chrome 默认开启」，必须显式传 --chrome 才会挂上 claude-in-chrome
      ...(options.lean ? {} : { extraArgs: { chrome: null } }),
      // 逐字输出：SDK 额外吐 stream_event，runner 只转推给客户端、不进日志
      includePartialMessages: true,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: options.appendSystemPrompt,
      },
      hooks: {
        PreToolUse: [{ hooks: [pre], timeout: 30 }],
        PostToolUse: [{ hooks: [post], timeout: 30 }],
        PostToolUseFailure: [{ hooks: [failure], timeout: 30 }],
      },
    },
  });
};

const now = () => new Date().toISOString();

/** 文本增量合并推送的间隔：逐 token 推送太碎，客户端也渲染不过来 */
export const DELTA_FLUSH_MS = 80;

/** stream_event 里的文本增量（只要正文，不要思考和工具参数）；不是文本增量返回 null */
function textDelta(m: Record<string, unknown>): string | null {
  const ev = m.event as
    { type?: string; delta?: { type?: string; text?: unknown } } | undefined;
  if (ev?.type !== "content_block_delta" || ev.delta?.type !== "text_delta")
    return null;
  return typeof ev.delta.text === "string" ? ev.delta.text : null;
}

function stringify(v: unknown): string {
  if (typeof v === "string") return v;
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return String(v);
  }
}


const REPLY_CHECK_MS = 20_000;

/** 护栏 + 记账：执行前判定并记「已发起」，执行后回填结果。SDK runner 与终端 runner 共用。 */
export function toolHooks(
  task: Task,
  deps: Pick<
    RunnerDeps,
    | "ledger"
    | "config"
    | "currentBranch"
    | "slack"
    | "replyLimiter"
    | "slackPlugin"
  >,
  opts: { canAsk?: boolean } = {},
): { preToolUse: PreHook; postToolUse: PostHook; postToolUseFailure: PostFailureHook } {
  const { ledger, config } = deps;
  const limiter = deps.replyLimiter ?? new ReplyLimiter(20);
  /** 来源会话；没装 Slack 插件为 null（回复走 reply_slack，这里不管） */
  const source = () =>
    deps.slackPlugin ? replyTargetOf(ledger.getTask(task.id) ?? task) : null;
  /** 用插件回来源会话：reply_slack 的那套检查照做，并换成真正要发的正文 */
  const checkReply = async (
    input: { message: string },
    target: NonNullable<ReturnType<typeof source>>,
  ): Promise<GuardDecision> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const text = await Promise.race([
        prepareReply(
          {
            task: ledger.getTask(task.id) ?? task,
            ledger,
            slack: deps.slack?.poster ?? null,
            me: deps.slack?.me ?? null,
            limiter,
            repos: config.repos,
          },
          input.message,
          target,
        ),
        // 钩子自己 30 秒超时，超了 claude 会当没有护栏直接发，得赶在它前面拒掉
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("读 Slack 会话超时，过一会再发一次")),
            REPLY_CHECK_MS,
          );
        }),
      ]);
      return text === null
        ? { allow: false, reason: ALREADY_REPLIED }
        : { allow: true, updatedInput: { ...input, message: text } };
    } catch (e) {
      return {
        allow: false,
        reason: e instanceof Error ? e.message : String(e),
      };
    } finally {
      clearTimeout(timer);
    }
  };
  const guardCtx = (meta: HookMeta): GuardContext => ({
    paused: ledger.getPaused(),
    protectedBranches: config.protectedBranches,
    cwd: meta.cwd ?? task.cwd,
    currentBranch: deps.currentBranch,
    canAsk: opts.canAsk,
    badged: Boolean(deps.slackPlugin),
    meegleReadOnly: task.source === "meegle" && !commentTaskInDev(ledger, task.id),
    classifyOptions: {
      writeCommandPatterns: config.writeCommandPatterns.map(
        (p) => new RegExp(p),
      ),
    },
  });
  const classifyOpts = () => ({
    writeCommandPatterns: config.writeCommandPatterns.map((p) => new RegExp(p)),
  });

  const preToolUse: PreHook = async (tool, input, meta) => {
    let d: GuardDecision;
    try {
      const target = source();
      const reply = isSourceReply(tool, input, target) ? input : null;
      d = await evaluate(tool, input, {
        ...guardCtx(meta),
        sourceVia: target && sourceArgs(target),
        sourceReply: reply !== null,
      });
      if (d.allow && reply) d = await checkReply(reply, target!);
      if (d.allow && d.updatedInput) input = d.updatedInput;
    } catch (e) {
      d = {
        allow: false,
        reason: `护栏出错：${e instanceof Error ? e.message : String(e)}`,
      };
    }
    try {
      const c = classify(tool, input, classifyOpts());
      if (!d.allow) {
        ledger.recordAction({
          taskId: task.id,
          toolUseId: meta.toolUseId ?? null,
          kind: c.kind ?? "bash",
          tool,
          inputSummary: c.summary,
          input: stringify(input),
          output: null,
          blocked: true,
          blockReason: d.reason,
        });
      } else if (c.external && !d.ask) {
        // 要你确认的先不记「已发起」：你拒了就没执行；你同意了执行后由 post 阶段补记
        ledger.startAction({
          taskId: task.id,
          toolUseId: meta.toolUseId ?? randomUUID(),
          kind: c.kind!,
          tool,
          inputSummary: c.summary,
          input: stringify(input),
        });
      }
    } catch (e) {
      // 记不了账就不放行：宁可拦错，不可漏记
      console.error(
        `[agentd] 记账失败，拒绝 ${tool}：${e instanceof Error ? e.message : String(e)}`,
      );
      return {
        allow: false,
        reason: `记账失败：${e instanceof Error ? e.message : String(e)}`,
      };
    }
    return d;
  };

  const finish = (
    tool: string,
    input: unknown,
    meta: HookMeta,
    result: { output?: string; error?: string },
  ) => {
    try {
      const c = classify(tool, input, classifyOpts());
      if (!c.external) return;
      const done = meta.toolUseId
        ? ledger.finishAction(meta.toolUseId, {
            ...result,
            input: stringify(input),
          })
        : null;
      if (!done) {
        // 没有对应的「已发起」记录（例如 pre 阶段没拿到 tool_use_id）：补记一条
        const a = ledger.startAction({
          taskId: task.id,
          toolUseId: meta.toolUseId ?? randomUUID(),
          kind: c.kind!,
          tool,
          inputSummary: c.summary,
          input: stringify(input),
        });
        ledger.finishAction(a.toolUseId!, result);
      }
    } catch (e) {
      console.error(
        `[agentd] 回填动作结果失败（${tool}）：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  };
  const postToolUse: PostHook = async (tool, input, output, meta) => {
    finish(tool, input, meta, { output: stringify(output) });
    noteSentDm(task.id, tool, input, output);
  };
  /** 亲自发了私信：挂上等回复，对方回了接着这个会话；这一轮结束时任务记为「等待回复」 */
  const noteSentDm = (taskId: string, tool: string, input: unknown, output: unknown) => {
    try {
      const dm = sentMessage(tool, input, output);
      if (!dm) return;
      const t = source();
      if (
        t &&
        dm.channel === t.channel &&
        (dm.threadTs ?? null) === (t.threadTs ?? null)
      ) {
        // 回的是来源会话：和 reply_slack 一样登记，不把任务记成「等待回复」（要等由 agent 自己调 wait_for_reply）
        noteReply(
          { ledger, task: ledger.getTask(taskId) ?? task },
          dm,
          String((input as { message?: unknown }).message ?? ""),
        );
        return;
      }
      // 频道里发的也要记成代发，不然会被当成你亲手写的
      ledger.markOwnPost(dm.channel, dm.ts);
      if (!dm.channel.startsWith("D")) return;
      for (const key of dmWaitKeys(dm)) ledger.addReplyWait(key, taskId, dm.ts);
      if (!ledger.getTask(taskId)?.waitingFor)
        ledger.updateTask(taskId, { waitingFor: "Slack 私信的回复" });
    } catch (e) {
      console.error(
        `[agentd] 登记私信等回复失败（${tool}）：${e instanceof Error ? e.message : String(e)}`,
      );
    }
  };
  const postToolUseFailure: PostFailureHook = async (
    tool,
    input,
    error,
    meta,
  ) => finish(tool, input, meta, { error });

  return { preToolUse, postToolUse, postToolUseFailure };
}

export async function runTask(
  task: Task,
  deps: RunnerDeps,
  abort: AbortController,
): Promise<Task> {
  const { ledger, config } = deps;
  ledger.updateTask(task.id, { status: "running", startedAt: now(), waitingFor: null });

  const { preToolUse, postToolUse, postToolUseFailure } = toolHooks(task, deps);

  const markAborted = () =>
    abort.signal.reason === SHUTDOWN
      ? ledger.updateTask(task.id, {
          status: "failed",
          error: INTERRUPTED_ERROR,
          finishedAt: now(),
        })
      : ledger.updateTask(task.id, {
          status: "cancelled",
          error: "已取消",
          finishedAt: now(),
        });

  let finished = false;
  let pendingDelta = "";
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const flushDelta = () => {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = null;
    if (pendingDelta) ledger.streamDelta(task.id, pendingDelta);
    pendingDelta = "";
  };
  try {
    const prompt = task.resumePrompt ?? task.prompt;
    // resumePrompt 等会话真起来（收到它的第一条消息）再清：起不来时它还留在任务上，重新运行 / 重启续跑会带上，不丢
    let delivered = !task.resumePrompt;
    const model =
      ledger.getTask(task.id)?.model ?? task.trigger?.model ?? config.model;
    ledger.updateTask(task.id, { model });
    const tools = agentToolServer({
      task,
      ledger,
      slack: deps.slack?.poster ?? null,
      me: deps.slack?.me ?? null,
      limiter: deps.replyLimiter ?? new ReplyLimiter(20),
      repos: config.repos,
      meegle: deps.meegle,
    });
    const lean = isLean(task);
    const slack =
      lean && deps.slackPlugin ? leanSlack(deps.slackPlugin, task.cwd) : null;
    const stream = deps.query({
      prompt,
      options: {
        cwd: task.cwd,
        model,
        mcpServers: { agent: tools },
        agents: codeAnalyst(config.model),
        lean,
        leanSlack: slack,
        resume: task.sessionId ?? undefined,
        abortController: abort,
        appendSystemPrompt: systemRules(ledger, task, Boolean(deps.slackPlugin)),
        env: {
          ...(process.env as Record<string, string>),
          ...gitHookEnv(deps.hooksDir, config.protectedBranches),
          ...slack?.env,
        },
        preToolUse,
        postToolUse,
        postToolUseFailure,
      },
    });
    for await (const raw of stream) {
      const m = raw as Record<string, unknown>;
      if (!delivered) {
        delivered = true;
        if (ledger.getTask(task.id)?.resumePrompt === prompt)
          ledger.updateTask(task.id, { resumePrompt: null });
      }
      if (m.type === "stream_event") {
        // 子 agent 的输出不推：详情页只展示主线
        const text = m.parent_tool_use_id ? null : textDelta(m);
        if (text) {
          pendingDelta += text;
          flushTimer ??= setTimeout(flushDelta, DELTA_FLUSH_MS);
        }
        continue;
      }
      // 完整消息进日志前先把攒着的增量推掉，保证客户端先收到增量、再收到替换它的完整消息
      flushDelta();
      ledger.appendTranscript(task.id, raw);
      // 实际用的模型（别名会解析成完整 id）
      if (
        m.type === "system" &&
        m.subtype === "init" &&
        typeof m.model === "string" &&
        m.model !== ledger.getTask(task.id)?.model
      )
        ledger.updateTask(task.id, { model: m.model });
      if (
        m.type === "system" &&
        m.subtype === "init" &&
        typeof m.session_id === "string"
      ) {
        ledger.updateTask(task.id, { sessionId: m.session_id });
      }

      if (m.type === "result") {
        const cost =
          typeof m.total_cost_usd === "number" ? m.total_cost_usd : null;
        finished = true;
        if (m.subtype === "success") {
          const result = typeof m.result === "string" ? m.result : "";
          endTurn(ledger, task.id, result, { costUsd: cost });
        } else {
          const errors = Array.isArray(m.errors)
            ? (m.errors as unknown[]).map(String).join("；")
            : "";
          ledger.updateTask(task.id, {
            status: "failed",
            error: errors || String(m.subtype),
            costUsd: cost,
            finishedAt: now(),
          });
        }
      }
    }
    if (!finished) {
      if (abort.signal.aborted) markAborted();
      else
        ledger.updateTask(task.id, {
          status: "failed",
          error: "执行结束但没有结果",
          finishedAt: now(),
        });
    }
  } catch (e) {
    if (abort.signal.aborted) markAborted();
    else
      ledger.updateTask(task.id, {
        status: "failed",
        error: e instanceof Error ? e.message : String(e),
        finishedAt: now(),
      });
  }
  if (flushTimer) clearTimeout(flushTimer);
  return ledger.getTask(task.id)!;
}
