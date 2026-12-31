// 列出本机 claude 存过的会话（~/.claude/projects/*/<id>.jsonl），给「/resume 接一个已有会话」挑。
// 只读文件头尾：头里找起会话的目录和第一句话，尾里找标题，几 MB 的会话也不整份读。
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ClaudeSession } from "@personal-agent/protocol";
import { keepLine } from "./pty/transcript.js";

const HEAD = 256 * 1024;
const TAIL = 128 * 1024;

/** 会话 id 就是文件名：uuid */
const SESSION_FILE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;

/**
 * 最近改过的会话，新的在前。owned 里的（已经挂在任务上的）不列；
 * 没有一句你说的话的（只起了没聊、子 agent 的）也不列。
 */
export async function listClaudeSessions(opts: {
  owned: Set<string>;
  limit?: number;
  home?: string;
}): Promise<ClaudeSession[]> {
  const root = join(opts.home ?? homedir(), ".claude", "projects");
  const limit = opts.limit ?? 40;
  const dirs = await readdir(root).catch(() => [] as string[]);
  const files: { path: string; id: string; mtime: number }[] = [];
  await Promise.all(
    dirs.map(async (d) => {
      const names = await readdir(join(root, d)).catch(() => [] as string[]);
      await Promise.all(
        names
          .filter((n) => SESSION_FILE.test(n))
          .map(async (n) => {
            const id = n.slice(0, -".jsonl".length);
            if (opts.owned.has(id)) return;
            const path = join(root, d, n);
            const s = await stat(path).catch(() => null);
            if (s?.isFile()) files.push({ path, id, mtime: s.mtimeMs });
          }),
      );
    }),
  );
  files.sort((a, b) => b.mtime - a.mtime);
  const out: ClaudeSession[] = [];
  for (const f of files) {
    if (out.length >= limit) break;
    const info = readInfo(f.path);
    if (!info) continue;
    out.push({
      id: f.id,
      cwd: info.cwd,
      title: info.title ?? info.firstPrompt,
      firstPrompt: info.firstPrompt,
      updatedAt: new Date(f.mtime).toISOString(),
    });
  }
  return out;
}

/** 找一个会话文件：不知道它在哪个项目目录下，挨个看 */
export async function findClaudeSession(
  id: string,
  home = homedir(),
): Promise<{ path: string; cwd: string; title: string } | null> {
  if (!SESSION_FILE.test(`${id}.jsonl`)) return null;
  const root = join(home, ".claude", "projects");
  for (const d of await readdir(root).catch(() => [] as string[])) {
    const path = join(root, d, `${id}.jsonl`);
    const s = await stat(path).catch(() => null);
    if (!s?.isFile()) continue;
    const info = readInfo(path);
    if (info)
      return { path, cwd: info.cwd, title: info.title ?? info.firstPrompt };
  }
  return null;
}

function readInfo(
  path: string,
): { cwd: string; firstPrompt: string; title: string | null } | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    const head = readAt(fd, 0, Math.min(size, HEAD));
    let cwd: string | null = null;
    let firstPrompt: string | null = null;
    for (const o of lines(head, size > HEAD)) {
      if (!cwd && typeof o.cwd === "string" && o.isSidechain !== true)
        cwd = o.cwd;
      if (
        !firstPrompt &&
        keepLine(o) &&
        o.type === "user" &&
        o.isMeta !== true &&
        o.isCompactSummary !== true
      )
        firstPrompt = promptText(o);
      if (cwd && firstPrompt) break;
    }
    if (!cwd || !firstPrompt) return null;
    // 标题：你起的（/rename）优先，其次 claude 自己起的；都在后面追加，取最后一条
    const tailStart = Math.max(0, size - TAIL);
    const tail =
      tailStart === 0 ? head : readAt(fd, tailStart, size - tailStart);
    let custom: string | null = null;
    let ai: string | null = null;
    for (const o of lines(tail, false, tailStart > 0)) {
      if (o.type === "custom-title" && typeof o.customTitle === "string")
        custom = o.customTitle;
      if (o.type === "ai-title" && typeof o.aiTitle === "string")
        ai = o.aiTitle;
    }
    return { cwd, firstPrompt, title: custom ?? ai };
  } finally {
    closeSync(fd);
  }
}

function readAt(fd: number, pos: number, len: number): string {
  const buf = Buffer.alloc(len);
  readSync(fd, buf, 0, len, pos);
  return buf.toString("utf8");
}

/** 截出来的一段按行解析：开头/结尾可能是半行，丢掉 */
function* lines(
  text: string,
  cutEnd: boolean,
  cutStart = false,
): Generator<Record<string, unknown>> {
  const ls = text.split("\n");
  if (cutStart) ls.shift();
  if (cutEnd) ls.pop();
  for (const l of ls) {
    if (!l.trim()) continue;
    try {
      const o = JSON.parse(l);
      if (o && typeof o === "object") yield o as Record<string, unknown>;
    } catch {
      // 坏行跳过
    }
  }
}

/** 你说的第一句话：跳过 claude 自己塞进来的命令回显、钩子输出 */
function promptText(o: Record<string, unknown>): string | null {
  const m = o.message as { content?: unknown } | undefined;
  const c = m?.content;
  let text = "";
  if (typeof c === "string") text = c;
  else if (Array.isArray(c))
    text = c
      .map((b) =>
        b && typeof b === "object" && (b as { type?: unknown }).type === "text"
          ? String((b as { text?: unknown }).text ?? "")
          : "",
      )
      .join(" ");
  text = text.replace(/\s+/g, " ").trim();
  if (!text || text.startsWith("<")) return null;
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

/** 导入时把会话里已有的消息补进任务的执行日志，对话页能看到之前聊了什么 */
export function readSessionMessages(path: string): Record<string, unknown>[] {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return [];
  }
  try {
    const size = fstatSync(fd).size;
    const text = readAt(fd, 0, size);
    return [...lines(text, false)].filter(keepLine);
  } finally {
    closeSync(fd);
  }
}
