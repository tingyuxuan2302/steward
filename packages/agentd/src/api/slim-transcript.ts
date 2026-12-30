// 执行日志发给客户端前瘦身：截图的 base64 占了九成体积（tool_result 和 toolUseResult 各存一份），界面只写「［图片］」。
// 只动发出去的那份，磁盘上的日志保持原样。
import type { TranscriptEntry } from "@personal-agent/protocol";

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** claude 给每条消息附的元数据，界面不用，条数一多比正文还大 */
const META = [
  "wireToolInputs",
  "uuid",
  "parentUuid",
  "sessionId",
  "session_id",
  "cwd",
  "gitBranch",
  "requestId",
];

/** 图片只留类型，嵌在 tool_result 里的也一样 */
function slimBlock(b: unknown): unknown {
  if (!isObj(b)) return b;
  if (b.type === "image") return { type: "image" };
  if (b.type === "thinking") return { type: b.type, thinking: b.thinking };
  if (b.type === "tool_result" && Array.isArray(b.content))
    return { ...b, content: b.content.map(slimBlock) };
  return b;
}

/** 只留客户端画 diff 要用的字段（app/tool-result.ts 的 resultDiffs） */
function slimToolUseResult(r: unknown): unknown {
  if (!isObj(r)) return undefined;
  const out: Obj = {};
  if (Array.isArray(r.structuredPatch)) out.structuredPatch = r.structuredPatch;
  if (r.type === "create" && typeof r.content === "string") {
    out.type = r.type;
    out.content = r.content;
  }
  if (isObj(r.bashEditDiff)) out.bashEditDiff = { files: r.bashEditDiff.files };
  if (!Object.keys(out).length) return undefined;
  return { filePath: r.filePath, ...out };
}

export function slimEntry(e: TranscriptEntry): TranscriptEntry {
  if (!isObj(e.message)) return e;
  const m: Obj = { ...e.message };
  for (const k of META) delete m[k];
  if ("toolUseResult" in m) m.toolUseResult = slimToolUseResult(m.toolUseResult);
  if (isObj(m.message)) {
    const { usage: _, ...msg } = m.message;
    if (Array.isArray(msg.content)) msg.content = msg.content.map(slimBlock);
    m.message = msg;
  }
  return { ...e, message: m };
}
