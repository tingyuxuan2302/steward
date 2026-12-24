// 审批系统查不了时的兜底：到一个能查对象状态的内部系统里，看审批涉及的对象现在什么样。
//
// 是哪个系统由 config.yaml 的 approval.objects 定：server 是本机 Claude Code 配好的 HTTP MCP
//（~/.claude.json 的 mcpServers，带固定 Authorization），tool 是按 { business, keys } 批量查的工具。
// 不用握手，一次 tools/call 就行。
// 审批中的对象 progress.pending 为 true；新建的在审批中没有 baseVersion，通过后才有；改动通过后 baseVersion 加一。
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ApprovalObjects } from "../config.js";
import { approvalObjects } from "./settings.js";

export interface ObjectItem {
  key: string;
  /** 还有审批中的改动 */
  pending: boolean;
  /** 对象当前版本；新建还没通过时没有 */
  baseVersion: number | null;
  /** 同步到各环境：已同步数 / 总数（审批中时总数为 0） */
  synced: number;
  total: number;
}

/** 按业务批量查对象；查不到的（不存在或看不到）不出现在结果里 */
export type ObjectQuery = (
  business: string,
  keys: string[],
) => Promise<Map<string, ObjectItem>>;

interface McpServer {
  url: string;
  headers?: Record<string, string>;
}

/** ~/.claude.json 里叫 name 的 MCP 配置：顶层 mcpServers，没有就找各项目下的 */
export function findMcpServer(o: unknown, name: string): McpServer | null {
  if (!o || typeof o !== "object") return null;
  const servers = (o as { mcpServers?: Record<string, McpServer> }).mcpServers;
  const s = servers?.[name];
  if (s && typeof s.url === "string") return s;
  for (const v of Object.values(o)) {
    const r = findMcpServer(v, name);
    if (r) return r;
  }
  return null;
}

/** 把查询工具的返回整理成 key → 状态 */
export function parseChangeList(result: unknown): Map<string, ObjectItem> {
  const out = new Map<string, ObjectItem>();
  const items = (result as { items?: unknown[] } | null)?.items ?? [];
  for (const raw of items) {
    const it = raw as {
      key?: string;
      baseVersion?: number;
      progress?: {
        pending?: boolean;
        summary?: { total?: number; counts?: Record<string, number> };
      };
    };
    if (!it.key) continue;
    out.set(it.key, {
      key: it.key,
      pending: it.progress?.pending === true,
      baseVersion: typeof it.baseVersion === "number" ? it.baseVersion : null,
      synced: it.progress?.summary?.counts?.synced ?? 0,
      total: it.progress?.summary?.total ?? 0,
    });
  }
  return out;
}

/** MCP 的回包可能是 JSON，也可能是 SSE（data: 行） */
function rpcResult(body: string): unknown {
  const lines = body.trimStart().startsWith("{")
    ? [body]
    : body
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5));
  for (const l of lines) {
    const msg = JSON.parse(l) as {
      result?: {
        structuredContent?: unknown;
        content?: { text?: string }[];
        isError?: boolean;
      };
      error?: { message?: string };
    };
    if (msg.error) throw new Error(msg.error.message ?? "对象状态查询失败");
    if (!msg.result) continue;
    const text = msg.result.content?.map((c) => c.text ?? "").join("") ?? "";
    if (msg.result.isError) throw new Error(text || "对象状态查询失败");
    return msg.result.structuredContent ?? JSON.parse(text);
  }
  throw new Error("对象状态查询没有返回结果");
}

export function objectClient(
  opts: {
    configFile?: string;
    fetch?: typeof fetch;
    /** 不传用 config.yaml 的 approval.objects */
    source?: Pick<ApprovalObjects, "server" | "tool">;
  } = {},
): ObjectQuery {
  const file = opts.configFile ?? join(homedir(), ".claude.json");
  const doFetch = opts.fetch ?? fetch;
  return async (business, keys) => {
    const source = opts.source ?? approvalObjects();
    if (!source) throw new Error("config.yaml 里没配 approval.objects");
    // 每次现读：token 在 Claude Code 里换了不用重启 agentd
    const server = findMcpServer(
      JSON.parse(await readFile(file, "utf8")),
      source.server,
    );
    if (!server)
      throw new Error(
        `本机 Claude Code 没有配置 ${source.server} MCP（~/.claude.json）`,
      );
    const res = await doFetch(server.url, {
      method: "POST",
      headers: {
        ...server.headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: source.tool,
          arguments: { business, keys },
        },
      }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`${source.server} 返回 HTTP ${res.status}`);
    return parseChangeList(rpcResult(await res.text()));
  };
}
