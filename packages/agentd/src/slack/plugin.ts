// Claude 的 Slack 插件：用它发的消息，Slack 会标「via Claude」。回来源会话默认也走它；没装插件的机器照旧用 reply_slack。
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ReplyTarget } from "@personal-agent/protocol";
import { SEND_TOOL } from "./dm-wait.js";

export const PLUGIN_SEND = "mcp__plugin_slack_slack__slack_send_message";

function readJson(path: string): Record<string, unknown> | null {
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return j && typeof j === "object" ? (j as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Claude Code 里开着的 Slack 插件（settings.json enabledPlugins 的键，如 slack@slack）；没有为 null */
export function slackPluginKey(
  claudeDir: string = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
): string | null {
  const enabled = readJson(join(claudeDir, "settings.json"))?.enabledPlugins;
  if (!enabled || typeof enabled !== "object") return null;
  return (
    Object.entries(enabled).find(
      ([key, on]) => on === true && key.startsWith("slack@"),
    )?.[0] ?? null
  );
}

/** 精简环境里用不上的 Slack 插件工具：不关掉的话光工具说明就要 3 万多 token */
const LEAN_SLACK_OFF = [
  "slack_add_list_comment",
  "slack_add_list_record",
  "slack_add_reaction",
  "slack_complete_file_upload",
  "slack_create_canvas",
  "slack_create_conversation",
  "slack_create_list",
  "slack_get_file_upload_url",
  "slack_get_reactions",
  "slack_list_channel_members",
  "slack_list_user_channels",
  "slack_read_canvas",
  "slack_read_file",
  "slack_read_list",
  "slack_read_list_comments",
  "slack_read_user_profile",
  "slack_schedule_message",
  "slack_search_channels",
  "slack_search_emojis",
  "slack_search_public",
  "slack_search_public_and_private",
  "slack_send_message_draft",
  "slack_update_canvas",
  "slack_update_list",
  "slack_update_list_comment",
  "slack_update_list_record",
].map((t) => `mcp__plugin_slack_slack__${t}`);

/** cwd 往上各级 .mcp.json 里的服务名（claude 也是这么一路找上去的） */
function projectMcpServers(cwd: string): string[] {
  const names = new Set<string>();
  for (let dir = cwd; ; dir = dirname(dir)) {
    const servers = readJson(join(dir, ".mcp.json"))?.mcpServers;
    if (servers && typeof servers === "object")
      for (const n of Object.keys(servers)) names.add(n);
    if (dirname(dir) === dir) return [...names];
  }
}

export interface LeanSlack {
  settings: {
    enabledPlugins: Record<string, boolean>;
    disabledMcpjsonServers: string[];
  };
  disallowedTools: string[];
  env: Record<string, string>;
}

/**
 * 精简环境只多挂一个 Slack 插件。--strict-mcp-config 会把插件的 MCP 一起挡掉，所以不能用它，
 * 改成逐个关：claude.ai 连接器用环境变量关，项目 .mcp.json 按名字关。
 */
export function leanSlack(plugin: string, cwd: string): LeanSlack {
  return {
    settings: {
      enabledPlugins: { [plugin]: true },
      disabledMcpjsonServers: projectMcpServers(cwd),
    },
    disallowedTools: LEAN_SLACK_OFF,
    env: { ENABLE_CLAUDEAI_MCP_SERVERS: "false" },
  };
}

const PLAIN_ARGS = new Set(["channel_id", "message", "thread_ts", "unfurl_app_links"]);

/**
 * 这次插件调用是不是「回本任务的来源会话」：频道和线程都要对上。
 * 带了别的参数（比如 reply_broadcast 同时发到频道）就不算，照发给别人处理。
 */
export function isSourceReply(
  tool: string,
  input: unknown,
  target: ReplyTarget | null,
): input is { channel_id: string; message: string; thread_ts?: string } {
  if (!target || !SEND_TOOL.test(tool) || !input || typeof input !== "object")
    return false;
  const o = input as Record<string, unknown>;
  return (
    typeof o.message === "string" &&
    o.channel_id === target.channel &&
    (o.thread_ts || null) === (target.threadTs ?? null) &&
    Object.keys(o).every((k) => PLAIN_ARGS.has(k))
  );
}

/** 回来源会话要填的参数，给 agent 看 */
export const sourceArgs = (t: ReplyTarget): string =>
  `channel_id 填 ${t.channel}，${t.threadTs ? `thread_ts 填 ${t.threadTs}` : "不填 thread_ts"}`;

/** 附加系统提示：来源会话怎么回。剧本和各处任务说明里写的 reply_slack 都由这里改指插件 */
export function sourceReplyRules(t: ReplyTarget): string {
  return [
    "回本任务的 Slack 来源会话：",
    `- 用 Slack 插件的 slack_send_message，${sourceArgs(t)}，其余参数不要带。任务说明里写的「用 reply_slack 回」都指这样发，不要调 reply_slack。`,
    "- 发到这个会话不用用户确认；开头 @ 提问的人、每小时条数上限、用户本人回过就不再发，agentd 都会自动处理。发送被拒时照拒绝原因做。",
    "- 插件工具不在、没授权或报错时，不要换别的途径发：用 request_decision 把拟好的回复放进 suggestion，并说明是 Slack 插件不可用。",
  ].join("\n");
}
