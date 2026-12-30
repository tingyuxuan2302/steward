// 常驻的 `slackctl listen --mentions-or-dms`：实时收私信与 @我。进程退出后按退避重启。
import type { ChildProcess } from "node:child_process";
import { spawn as nodeSpawn } from "node:child_process";
import { LineSplitter } from "../lines.js";
import type { SlackMessage } from "./client.js";

export const SLACKCTL_LOGIN = "slackctl auth import-desktop";

export type ListenerEvent =
  | { kind: "connected"; me: string; team: string }
  | { kind: "reconnected" }
  | { kind: "message"; message: SlackMessage }
  /** 我自己在某个会话里发了言（用来收掉那里的待决定） */
  | { kind: "own"; channel: string }
  /** login：登录失效时要跑的重新登录命令 */
  | { kind: "error"; detail: string; login?: string };

export interface ListenerDeps {
  spawn?: () => Pick<ChildProcess, "stdout" | "on" | "kill">;
  onEvent: (e: ListenerEvent) => void;
  schedule?: (fn: () => void, ms: number) => void;
}

export function listenerSpawn(bin: string) {
  return () =>
    nodeSpawn(bin, ["listen", "--mentions-or-dms", "--include-bots=false"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
}

type Json = Record<string, unknown>;
const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));

export class SlackctlListener {
  private child: Pick<ChildProcess, "stdout" | "on" | "kill"> | null = null;
  private stopped = false;
  private attempt = 0;

  constructor(private deps: ListenerDeps) {}

  start(): void {
    this.stopped = false;
    const child = this.deps.spawn!();
    this.child = child;
    const splitter = new LineSplitter();
    child.stdout!.on("data", (chunk: Buffer | string) => {
      for (const line of splitter.push(chunk)) this.handle(line);
    });
    child.stdout!.on("end", () => {
      for (const line of splitter.end()) this.handle(line);
    });
    child.on("exit", () => {
      this.child = null;
      if (this.stopped) return;
      const delay = Math.min(5000 * 2 ** this.attempt, 300_000);
      this.attempt++;
      (this.deps.schedule ?? ((fn, ms) => void setTimeout(fn, ms)))(() => {
        if (!this.stopped) this.start();
      }, delay);
    });
  }

  stop(): void {
    this.stopped = true;
    this.child?.kill();
  }

  private handle(line: string): void {
    let d: Json;
    try {
      d = JSON.parse(line) as Json;
    } catch {
      return;
    }
    const type = str(d.type);
    if (type === "_connected") {
      this.attempt = 0;
      const self = (d.self ?? {}) as Json;
      this.deps.onEvent({
        kind: "connected",
        me: str(self.id),
        team: str(self.team_name),
      });
    } else if (type === "_reconnected") {
      this.deps.onEvent({ kind: "reconnected" });
    } else if (type === "_auth_error") {
      this.deps.onEvent({
        kind: "error",
        detail: `slackctl 登录失效：${str(d.error)}，运行 ${SLACKCTL_LOGIN}`,
        login: SLACKCTL_LOGIN,
      });
    } else if (type === "_connect_error") {
      this.deps.onEvent({
        kind: "error",
        detail: `slackctl 实时连接被拒：${str(d.error)}，改为每分钟搜索`,
      });
    } else if (type === "message" && d.from_self) {
      this.deps.onEvent({ kind: "own", channel: str(d.channel) });
    } else if (type === "message") {
      const ts = str(d.ts);
      const thread = str(d.thread_ts);
      this.deps.onEvent({
        kind: "message",
        message: {
          channel: str(d.channel),
          channelName: "",
          // 群私信（mpim）也算私信：is_dm 只标一对一，漏了它会把群聊每条顶层消息当成独立会话，一句话起一个任务
          isDm:
            Boolean(d.is_dm || d.is_mpim) ||
            d.channel_type === "im" ||
            d.channel_type === "mpim",
          ts,
          threadTs: thread && thread !== ts ? thread : null,
          userId: str(d.user),
          userName: "",
          text: str(d.text),
          permalink: "",
          isBot: Boolean(d.bot_id),
        },
      });
    }
  }
}
