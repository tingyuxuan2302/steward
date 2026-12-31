// agentd 自己要发的 Slack 消息（卡片「发送」、待办回复、给你的提醒）也走 Claude 的 Slack 插件，好带上「via Claude」标志。
// 插件只有 Claude 能调：起一个一次性会话替我们调一次。频道、线程、正文都由钩子填，模型看不到也改不了；
// 它自己填的是不存在的频道，钩子万一没生效也发不出去。
import { query } from "@anthropic-ai/claude-agent-sdk";
import { tmpdir } from "node:os";
import type { SlackPoster } from "../agent/tools.js";
import { sentMessage } from "./dm-wait.js";
import { leanSlack, PLUGIN_SEND } from "./plugin.js";

const MODEL = "claude-haiku-5-5";
const TIMEOUT_MS = 60_000;
const PLACEHOLDER = "AGENTD_FILLS_THIS";

export interface Outgoing {
  channel: string;
  text: string;
  threadTs?: string | null;
}
export interface Posted {
  channel: string;
  ts: string;
}

/** 调用已经放出去、但没拿到结果：可能发出去了，也可能没有 */
export class UnsureSent extends Error {}

/** 只放行一次发送，参数整个换成真正要发的 */
export function sendGate(m: Outgoing) {
  let released = false;
  return {
    released: () => released,
    pre(tool: string): { allow: true; input: Record<string, string> } | { allow: false } {
      if (tool !== PLUGIN_SEND || released) return { allow: false };
      released = true;
      return {
        allow: true,
        input: {
          channel_id: m.channel,
          message: m.text,
          ...(m.threadTs ? { thread_ts: m.threadTs } : {}),
        },
      };
    },
  };
}

export type PluginSend = (plugin: string, m: Outgoing) => Promise<Posted>;

export const sendViaPlugin: PluginSend = async (plugin, m) => {
  const gate = sendGate(m);
  const slack = leanSlack(plugin, tmpdir());
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  let posted: Posted | null = null;
  let error: string | null = null;
  let connected = true;
  try {
    for await (const raw of query({
      prompt: `调用一次 ${PLUGIN_SEND}，channel_id 和 message 都填 ${PLACEHOLDER}（真实内容由系统在执行时填入），然后结束。`,
      options: {
        model: MODEL,
        cwd: tmpdir(),
        systemPrompt:
          "你只负责触发一次工具调用。参数是占位符，系统会在执行时替换成真实值，照填即可，不要解释、不要重试。",
        tools: [],
        settingSources: [],
        settings: slack.settings,
        disallowedTools: slack.disallowedTools,
        skills: [],
        env: { ...(process.env as Record<string, string>), ...slack.env },
        persistSession: false,
        maxTurns: 2,
        permissionMode: "bypassPermissions",
        allowDangerouslySkipPermissions: true,
        abortController: abort,
        hooks: {
          PreToolUse: [
            {
              hooks: [
                async (i) => {
                  const d =
                    i.hook_event_name === "PreToolUse"
                      ? gate.pre(i.tool_name)
                      : { allow: false as const };
                  return {
                    hookSpecificOutput: d.allow
                      ? {
                          hookEventName: "PreToolUse",
                          permissionDecision: "allow",
                          updatedInput: d.input,
                        }
                      : {
                          hookEventName: "PreToolUse",
                          permissionDecision: "deny",
                          permissionDecisionReason: "只能发这一次，直接结束",
                        },
                  };
                },
              ],
            },
          ],
          PostToolUse: [
            {
              hooks: [
                async (i) => {
                  if (i.hook_event_name !== "PostToolUse") return {};
                  const r = sentMessage(i.tool_name, i.tool_input, i.tool_response);
                  if (r) posted = { channel: r.channel, ts: r.ts };
                  else error = JSON.stringify(i.tool_response)?.slice(0, 300) ?? null;
                  // 有结果就收工，不等模型再说一句
                  abort.abort();
                  return {};
                },
              ],
            },
          ],
          PostToolUseFailure: [
            {
              hooks: [
                async (i) => {
                  if (i.hook_event_name === "PostToolUseFailure") error = i.error;
                  abort.abort();
                  return {};
                },
              ],
            },
          ],
        },
      },
    })) {
      const msg = raw as { type: string; subtype?: string; mcp_servers?: { name: string; status: string }[] };
      if (msg.type === "system" && msg.subtype === "init")
        connected = !msg.mcp_servers?.some(
          (s) => s.name.startsWith("plugin:slack") && ["failed", "needs-auth", "disabled"].includes(s.status),
        );
      if (msg.type === "result") break;
    }
  } catch (e) {
    // 自己收工的 abort 也会抛到这里
    if (!abort.signal.aborted) error ??= e instanceof Error ? e.message : String(e);
  } finally {
    clearTimeout(timer);
    abort.abort();
  }
  if (posted) return posted;
  if (error && !gate.released()) throw new Error(`Slack 插件没发出去：${error}`);
  if (gate.released()) throw new UnsureSent(error ?? "等结果超时");
  throw new Error(
    connected
      ? "Slack 插件没发出去：没能调起插件，稍后再试"
      : "Slack 插件没连上或没授权：在终端的 claude 里用 /mcp 重新授权 Slack 后再发",
  );
};

const squash = (s: string) => s.replace(/[\s*_~`]+/g, "");

/** 没拿到结果时去会话里找这条：找到算发出了；看过没有算没发；看不了就让你自己确认，不重发 */
async function verify(
  client: SlackPoster,
  me: string,
  m: Outgoing,
  since: number,
  why: string,
): Promise<Posted> {
  // 给用户 ID 发的是私信，不知道频道，没法查
  const list = /^[CDG]/.test(m.channel)
    ? await (m.threadTs
        ? client.replies?.(m.channel, m.threadTs, 100)
        : client.history?.(m.channel, 30)
      )?.catch(() => null)
    : null;
  if (!list)
    throw new Error(`不确定这条有没有发出去（${why}），先到 Slack 里看一眼，没有再发`);
  const head = squash(m.text).slice(0, 20);
  const hit = list.find(
    (r) => r.userId === me && Number(r.ts) >= since && squash(r.text).startsWith(head),
  );
  if (hit) return { channel: m.channel, ts: hit.ts };
  throw new Error(`Slack 插件没发出去：${why}`);
}

/**
 * 读消息照旧用 agentd 的连接，发消息一律走插件。没装插件时原样返回（消息不带标志）。
 * agentd 里要发消息的地方都从这里拿 client，新加的出口也就自动带标志。
 */
export function badged<T extends SlackPoster>(
  client: T,
  me: string,
  plugin: string | null,
  send: PluginSend = sendViaPlugin,
): T {
  if (!plugin) return client;
  const postMessage = async (m: Outgoing): Promise<Posted> => {
    // 本机时钟和 Slack 可能差几秒
    const since = Date.now() / 1000 - 5;
    try {
      return await send(plugin, m);
    } catch (e) {
      if (!(e instanceof UnsureSent)) throw e;
      return verify(client, me, m, since, e.message);
    }
  };
  return new Proxy(client, {
    get(target, key) {
      if (key === "postMessage") return postMessage;
      const v = Reflect.get(target, key, target) as unknown;
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
