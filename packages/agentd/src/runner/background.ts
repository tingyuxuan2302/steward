// 一轮结束时，会话里还有没回来的后台活（后台命令、后台子 agent）：claude 会在它们跑完时自己接着做，这时任务不算做完。
// 发起：tool_result 里「running in background with ID: x」「moved to the background (ID: x)」「agentId: x」「Monitor started (task x」；
// 回来：<task-notification> 里的 <task-id>x</task-id> 带 completed / failed / killed / stopped 状态。
// 不算的：dev server 这类常驻服务（永远不会回来，算上任务就永远「在执行中」）；
// 本次 claude 进程启动之前发起的（进程没了，它们也跟着没了）；用 TaskStop 停掉的（没有结束通知）；
// 你又发过话、且已经挂了 2 小时以上的标成 stale：可能是漏网的常驻服务，也可能真的还在跑，分不清，
// 所以不再占着「执行中」，但也不当它没有（见 turn-end.ts）。你中途插一句话，之前的监控照样算在跑。

const LAUNCH = [
  /running in background with ID: ([A-Za-z0-9]+)/,
  /moved to the background \(ID: ([A-Za-z0-9]+)\)/,
  /Async agent launched[\s\S]*?agentId: ([A-Za-z0-9]+)/,
  /Monitor started \(task ([A-Za-z0-9]+)/,
];
const MONITOR_EXPIRES = /Monitor started \(task [A-Za-z0-9]+, expires in (\d+)([hms])/;
const NOTIFY =
  /<task-notification>[\s\S]*?<task-id>([A-Za-z0-9]+)<\/task-id>[\s\S]*?<status>(\w+)<\/status>/g;
/** TaskStop 的结果：停掉的后台活不会再有 <task-notification> */
const STOPPED = /Successfully stopped task: ([A-Za-z0-9]+)/;
/** 你又发过话之后，之前发起的后台活从发起算超过这么久就标成 stale */
const PRIOR_MAX_MS = 2 * 3600_000;
const FINAL = new Set([
  "completed",
  "failed",
  "killed",
  "stopped",
  "cancelled",
]);

export interface PendingBackground {
  id: string;
  /** 发起时写的说明（description）；没写为 null */
  label: string | null;
  /** 挂了 2 小时以上、你又发过话：分不清是真没跑完还是漏网的常驻服务 */
  stale?: true;
}

const textOf = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content))
    return content
      .map((c) =>
        textOf(
          (c as { text?: unknown; content?: unknown })?.text ??
            (c as { content?: unknown })?.content,
        ),
      )
      .join("\n");
  return "";
};

const labelOf = (input: unknown): string | null => {
  // 只用发起时写的说明（Bash / Agent 都有 description）；命令原文读不出在干什么，不拿来当说明
  const d = (input as { description?: unknown } | null)?.description;
  if (typeof d !== "string" || !d.trim()) return null;
  const line = d.trim().split("\n")[0];
  return line.length > 40 ? `${line.slice(0, 40)}…` : line;
};

/** 常驻服务：npm/yarn/pnpm/bun/vp 的 dev、serve、start、preview，vite / next dev，python -m http.server，nsh run / dev（带热更新的 app 进程，关掉才结束） */
const SERVICE =
  /(?:^|[\s;&|(])(?:(?:npm|yarn|pnpm|bun|bunx|npx|vp)(?:\s+(?:run|vp|x))?|vite|next|nuxt|astro|storybook)\s+(?:dev|serve|start|preview)\b|http\.server|storybook\s+dev|(?:^|[\s;&|(])nsh\s+(?:run|dev)\b/;

const isService = (input: unknown): boolean => {
  const c = (input as { command?: unknown } | null)?.command;
  return typeof c === "string" && SERVICE.test(c);
};

/** 你本人发的话（不是工具结果、不是后台活回来的通知） */
const isUserPrompt = (o: {
  type?: unknown;
  isMeta?: unknown;
  isCompactSummary?: unknown;
  message?: { content?: unknown };
}): boolean => {
  // 会话压缩后插进来的摘要也是 user 消息，但不是你发的话
  if (o.type !== "user" || o.isMeta === true || o.isCompactSummary === true)
    return false;
  const c = o.message?.content;
  const text =
    typeof c === "string"
      ? c
      : Array.isArray(c) && c.every((x) => x?.type === "text")
        ? textOf(c)
        : "";
  return !!text.trim() && !text.includes("<task-notification>");
};

/** 读会话 jsonl 全文，返回发起了、还没回来的后台活（只看主线，子 agent 自己的后台不算）；sinceMs 是本次 claude 进程的启动时间 */
export function pendingBackground(
  jsonl: string,
  nowMs: number = Date.now(),
  sinceMs = 0,
): PendingBackground[] {
  const inputs = new Map<string, unknown>();
  const launched = new Map<string, PendingBackground & { at: number }>();
  const done = new Set<string>();
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    if (line.includes("<task-notification>"))
      for (const m of line.matchAll(NOTIFY))
        if (FINAL.has(m[2])) done.add(m[1]);
    let o: {
      type?: unknown;
      timestamp?: unknown;
      isSidechain?: unknown;
      isMeta?: unknown;
      isCompactSummary?: unknown;
      message?: { content?: unknown };
    };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.isSidechain === true) continue;
    const at = typeof o.timestamp === "string" ? Date.parse(o.timestamp) : NaN;
    if (isUserPrompt(o))
      for (const b of launched.values())
        if (b.at + PRIOR_MAX_MS < nowMs) b.stale = true;
    if (!Array.isArray(o.message?.content)) continue;
    for (const c of o.message.content as {
      type?: string;
      id?: string;
      input?: unknown;
      tool_use_id?: string;
      content?: unknown;
    }[]) {
      if (o.type === "assistant" && c.type === "tool_use" && c.id)
        inputs.set(c.id, c.input);
      if (o.type !== "user" || c.type !== "tool_result") continue;
      const text = textOf(c.content);
      const stopped = text.match(STOPPED);
      if (stopped) done.add(stopped[1]);
      if (at < sinceMs) continue;
      if (isService(inputs.get(c.tool_use_id ?? ""))) continue;
      // Monitor 到点自己失效（「expires in 15m」）：过了期限还没见到结束通知，也不再等它
      const exp = text.match(MONITOR_EXPIRES);
      if (exp) {
        const ms = Number(exp[1]) * (exp[2] === "h" ? 3600_000 : exp[2] === "s" ? 1000 : 60_000);
        if (at + ms < nowMs) continue;
      }
      for (const re of LAUNCH) {
        const m = text.match(re);
        if (m)
          launched.set(m[1], {
            id: m[1],
            label: labelOf(inputs.get(c.tool_use_id ?? "")),
            at,
          });
      }
    }
  }
  return [...launched.values()]
    .filter((b) => !done.has(b.id))
    .map(({ id, label, stale }) => ({ id, label, ...(stale && { stale }) }));
}
