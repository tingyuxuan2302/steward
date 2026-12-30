// 工具调用的结果（会话日志里的 tool_result）→ 对话里能看的文字和 diff
import type { ChatDiff } from "./views/ChatTools";

type Obj = Record<string, unknown>;
const str = (v: unknown) => (typeof v === "string" ? v : "");
const obj = (v: unknown): Obj | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;

/** 展开后最多显示多少，再长的在对话里看也没意义 */
export const OUTPUT_MAX_CHARS = 60_000;
export const DIFF_MAX_LINES = 600;

/** 命令输出里的颜色、光标控制序列 */
export const plain = (s: string) =>
  s
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, "")
    .replace(/\r\n/g, "\n");

/** tool_result 里的文字；图片、工具引用这类画不出来的写个占位 */
export function resultText(block: unknown): string {
  const content = obj(block)?.content;
  const raw = Array.isArray(content)
    ? content
        .map((b) => {
          const o = obj(b);
          return o?.type === "text" ? str(o.text) : o?.type === "image" ? "［图片］" : o?.type === "tool_reference" ? str(o.tool_name) : "";
        })
        .filter(Boolean)
        .join("\n")
    : str(content);
  const text = plain(raw).replace(/<\/?tool_use_error>/g, "").replace(/^\n+|\s+$/g, "");
  return text.length > OUTPUT_MAX_CHARS ? `${text.slice(0, OUTPUT_MAX_CHARS)}\n…（太长，后面 ${text.length - OUTPUT_MAX_CHARS} 个字没显示）` : text;
}

function linesOf(hunks: unknown): string[] {
  if (!Array.isArray(hunks)) return [];
  const out: string[] = [];
  hunks.forEach((h, i) => {
    if (i > 0) out.push("⋯");
    const lines = obj(h)?.lines;
    if (Array.isArray(lines)) out.push(...lines.map(str));
  });
  return out;
}

const toDiff = (file: string, lines: string[]): ChatDiff => ({
  file,
  add: lines.filter((l) => l.startsWith("+")).length,
  del: lines.filter((l) => l.startsWith("-")).length,
  lines: lines.length > DIFF_MAX_LINES ? [...lines.slice(0, DIFF_MAX_LINES), `⋯ 还有 ${lines.length - DIFF_MAX_LINES} 行没显示`] : lines,
});

/** 这一步改了哪些文件：Edit / Write 的补丁，或 Bash 命令顺带改到的 */
export function resultDiffs(toolUseResult: unknown): ChatDiff[] {
  const r = obj(toolUseResult);
  if (!r) return [];
  const own = linesOf(r.structuredPatch);
  if (own.length) return [toDiff(str(r.filePath), own)];
  // 新建文件没有补丁，内容整份算新增
  if (r.type === "create" && typeof r.content === "string")
    return [toDiff(str(r.filePath), r.content.replace(/\n$/, "").split("\n").map((l) => `+${l}`))];
  const files = obj(r.bashEditDiff)?.files;
  if (!Array.isArray(files)) return [];
  return files
    .map((f) => toDiff(str(obj(f)?.filePath), linesOf(obj(f)?.hunks)))
    .filter((d) => d.lines.length > 0);
}
