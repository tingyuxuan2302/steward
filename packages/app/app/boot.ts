import { connect as wsConnect } from "websocket";
import {
  DEFAULT_PORT,
  type ClientMessage,
  type TerminalInfo,
} from "../../protocol/src/index";
import { createApi, type Api } from "./net/api";
import { createStream, type StreamConn } from "./net/stream";
import { loadToken } from "./net/token";
import { deliver, ensurePermission } from "./notify";
import {
  applyStream,
  clock,
  connection,
  failureToConnection,
  loadSnapshot,
  setNoticeSink,
} from "./store";

const BASE = `http://127.0.0.1:${DEFAULT_PORT}`;

let api: Api | null = null;
let stream: { close(): void } | null = null;
let lastDeps: BootDeps | null = null;
/** 推送流地址（带 token）：终端视图另开一条连接用 */
let streamUrl: string | null = null;

export interface BootDeps {
  loadToken: () => Promise<string | null>;
  connect: (url: string) => Promise<StreamConn>;
  /** 测试用：覆盖重连等待时间 */
  retryDelay?: () => number;
}

/**
 * 热更新会保留状态、重跑模块，但上一版建立的推送连接还挂着旧代码（旧的快照、旧的消息处理），
 * 新加的数据就拉不到。把「怎么停、怎么重连」记在 globalThis 上：新一版的本模块执行时，
 * 停掉旧连接，用新代码重新连一次。
 */
type HotHandle = { deps: BootDeps; stop: () => void };
const hot = globalThis as { __personalAgentBoot?: HotHandle };

export const realDeps: BootDeps = {
  loadToken,
  connect: (url) => wsConnect(url),
};

/** 视图通过它拿接口；启动前调用说明接线有误。 */
export function getApi(): Api {
  if (!api) throw new Error("api 未初始化");
  return api;
}

export async function startApp(deps: BootDeps): Promise<void> {
  lastDeps = deps;
  hot.__personalAgentBoot?.stop();
  stream?.close();
  stream = null;
  const tick = setInterval(() => clock.set(new Date()), 60_000);
  hot.__personalAgentBoot = {
    deps,
    stop: () => {
      stream?.close();
      clearInterval(tick);
    },
  };
  connection.set("connecting");
  const token = await deps.loadToken();
  if (!token) {
    connection.set("no_token");
    return;
  }
  api = createApi({ baseUrl: BASE, token });
  try {
    await loadSnapshot(api);
  } catch (e) {
    connection.set(failureToConnection(e));
    return;
  }
  connection.set("open");
  // 只有推送流里的变化才弹通知；启动、重连时拉的快照不弹，免得一打开就刷一屏
  setNoticeSink(deliver);
  void ensurePermission();
  streamUrl = `ws://127.0.0.1:${DEFAULT_PORT}/api/stream?token=${encodeURIComponent(token)}`;
  stream = createStream({
    url: streamUrl,
    connect: deps.connect,
    onMessage: applyStream,
    onStatus: (s) => {
      if (s === "open") {
        connection.set("open");
        if (api) loadSnapshot(api).catch(() => {});
      } else if (s === "closed") connection.set("offline");
    },
    schedule: (fn, ms) =>
      void setTimeout(fn, deps.retryDelay ? deps.retryDelay() : ms),
  });
}

export interface PtyHandlers {
  /** 终端输出；reset 为真时是整段回放，先清屏 */
  data: (data: string, reset: boolean) => void;
  state: (t: TerminalInfo) => void;
}

export interface PtyConn {
  input(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
}

/**
 * 看一个终端：另开一条推送连接只订阅它。断线重连后重新订阅，agentd 会整段回放，所以不会漏也不会重。
 * 还没连上 agentd 时返回 null。
 */
export function openPty(id: string, on: PtyHandlers): PtyConn | null {
  if (!lastDeps || !streamUrl) return null;
  let size: { cols: number; rows: number } | null = null;
  const send = (m: ClientMessage) => s.send(JSON.stringify(m));
  const deps = lastDeps;
  const s = createStream({
    url: streamUrl,
    connect: deps.connect,
    onMessage: (m) => {
      if (m.type === "pty" && m.id === id) on.data(m.data, !!m.reset);
      else if (m.type === "pty-state" && m.id === id) {
        // 重开会话时 agentd 新起的伪终端是默认尺寸，面板没变就不会再触发 resize：主动补发一次，否则 claude 按错的列数画、折行错位
        if (m.terminal?.alive && size)
          send({ type: "pty-resize", id, ...size });
        on.state(m.terminal);
      }
    },
    onStatus: (st) => {
      if (st !== "open") return;
      if (size) send({ type: "pty-resize", id, ...size });
      send({ type: "pty-subscribe", id });
    },
    schedule: (fn, ms) =>
      void setTimeout(fn, deps.retryDelay ? deps.retryDelay() : ms),
  });
  return {
    input: (data) => void send({ type: "pty-input", id, data }),
    resize: (cols, rows) => {
      size = { cols, rows };
      send({ type: "pty-resize", id, cols, rows });
    },
    close: () => {
      send({ type: "pty-unsubscribe", id });
      s.close();
    },
  };
}

export function retry(): void {
  if (lastDeps) void startApp(lastDeps);
}

// 本模块被热更新重新执行：上一版已经启动过，就用这一版的代码重连。
const previous = hot.__personalAgentBoot;
if (previous) queueMicrotask(() => void startApp(previous.deps));
