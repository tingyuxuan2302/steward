// 从任务执行日志里找某次工具调用的结果：权限拒绝不触发 PostToolUse / PostToolUseFailure，
// 账本里会一直是「已发起」，但 claude 把结果写进了会话日志。
import { existsSync, readFileSync } from "node:fs";

export interface ToolResult {
  output: string | null;
  error: string | null;
}

/** 会话在结果返回前就断了，claude 续会话时补的占位：到底生效没有仍然不知道 */
const NO_OUTCOME = /^\s*\[(?:Tool call interrupted|Request interrupted by user)/;

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((b) => (b as { text?: unknown } | null)?.text)
          .filter((t) => typeof t === "string")
          .join("\n")
      : "";

/** 日志的一行里有没有这次调用的明确结果 */
function resultIn(line: string, toolUseId: string): ToolResult | null {
  let m: Record<string, unknown> | undefined;
  try {
    m = (JSON.parse(line) as { message?: Record<string, unknown> }).message;
  } catch {
    return null;
  }
  if (m?.type !== "user" || m.toolDenialKind === "interrupted") return null;
  const content = (m.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return null;
  for (const b of content as Record<string, unknown>[]) {
    if (b?.type !== "tool_result" || b.tool_use_id !== toolUseId) continue;
    const text = textOf(b.content);
    if (NO_OUTCOME.test(text)) return null;
    if (b.is_error === true) return { output: null, error: text || "工具报错" };
    return {
      output:
        typeof b.content === "string"
          ? b.content
          : JSON.stringify(b.content ?? null),
      error: null,
    };
  }
  return null;
}

/** 在执行日志里找这些调用的明确结果；日志可能上百 MB，按字节找到 id 所在行才解析 */
export function findToolResults(
  file: string,
  toolUseIds: string[],
): Map<string, ToolResult> {
  const found = new Map<string, ToolResult>();
  if (!toolUseIds.length || !existsSync(file)) return found;
  const buf = readFileSync(file);
  for (const id of toolUseIds) {
    let at = buf.indexOf(id);
    while (at !== -1) {
      const start = buf.lastIndexOf(10, at) + 1;
      const nl = buf.indexOf(10, at);
      const end = nl === -1 ? buf.length : nl;
      const r = resultIn(buf.toString("utf8", start, end), id);
      if (r) {
        found.set(id, r);
        break;
      }
      at = buf.indexOf(id, end);
    }
  }
  return found;
}
