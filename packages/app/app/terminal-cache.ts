import { signal, type Signal } from "nsh";
import type { TerminalInfo } from "../../protocol/src/index";
import { openPty } from "./boot";
import { createModeTracker } from "./terminal-modes";

/** 留着重放的原始输出上限（字符数） */
const HISTORY_MAX = 4_000_000;
/** 没有面板在看、但连接还留着的会话最多几个：超了按最久没看的先断 */
const IDLE_MAX = 8;

type Sink = (raw: string, reset: boolean) => void;

/**
 * 一个终端会话在客户端的缓存：连接、原始输出、模式、在线状态。
 * 面板卸载（切页签、切任务、关抽屉）不断开，再挂上时直接用本地的输出重画，不用等 agentd 整段回放。
 */
export interface CachedTerminal {
  readonly id: string;
  readonly info: Signal<TerminalInfo | null>;
  readonly tracker: ReturnType<typeof createModeTracker>;
  /** 攒下的原始输出，按到达顺序 */
  history(): readonly string[];
  input(data: string): void;
  resize(cols: number, rows: number): void;
  /** 订阅新输出；返回退订 */
  listen(sink: Sink): () => void;
}

interface Entry extends CachedTerminal {
  refs: number;
  lastUsed: number;
  /** 没连上（启动早期 openPty 还拿不到地址）就再连一次 */
  ensure(): void;
  close(): void;
}

const cache = new Map<string, Entry>();

function create(id: string): Entry {
  const info = signal<TerminalInfo | null>(null);
  const tracker = createModeTracker();
  const sinks = new Set<Sink>();
  let history: string[] = [];
  let historySize = 0;

  const data = (raw: string, reset: boolean) => {
    if (reset) {
      tracker.reset();
      history = [];
      historySize = 0;
    }
    tracker.feed(raw);
    history.push(raw);
    historySize += raw.length;
    while (historySize > HISTORY_MAX && history.length > 1)
      historySize -= history.shift()!.length;
    for (const s of sinks) s(raw, reset);
  };
  // 还没连上 agentd（启动早期）时 openPty 返回 null：下次 acquire 再试
  let conn: ReturnType<typeof openPty> = null;
  const ensure = () => {
    if (!conn) conn = openPty(id, { data, state: (t) => info.set(t) });
  };
  ensure();

  return {
    id,
    info,
    tracker,
    refs: 0,
    lastUsed: Date.now(),
    history: () => history,
    input: (d) => conn?.input(d),
    resize: (cols, rows) => conn?.resize(cols, rows),
    listen: (sink) => {
      sinks.add(sink);
      return () => sinks.delete(sink);
    },
    ensure,
    close: () => {
      conn?.close();
      conn = null;
    },
  };
}

/** 闲置的超过上限：按最久没看的先断开 */
function evictIdle() {
  const idle = [...cache.values()]
    .filter((e) => e.refs === 0)
    .sort((a, b) => a.lastUsed - b.lastUsed);
  for (const e of idle.slice(0, Math.max(0, idle.length - IDLE_MAX))) {
    e.close();
    cache.delete(e.id);
  }
}

/** 面板挂上时取会话（没有就连上）；返回的 release 在面板卸载时调用，连接留着进闲置池 */
export function acquireTerminal(id: string): {
  term: CachedTerminal;
  release: () => void;
} {
  let e = cache.get(id);
  if (!e) {
    e = create(id);
    cache.set(id, e);
  }
  const entry = e;
  entry.ensure();
  entry.refs++;
  entry.lastUsed = Date.now();
  let released = false;
  return {
    term: entry,
    release: () => {
      if (released) return;
      released = true;
      entry.refs--;
      entry.lastUsed = Date.now();
      if (entry.refs === 0) evictIdle();
    },
  };
}

/** 会话被移除（关掉 shell 页签）：立刻断开、丢掉缓存 */
export function forgetTerminal(id: string): void {
  const e = cache.get(id);
  if (!e) return;
  e.close();
  cache.delete(id);
}

/** 测试用：断开并清空所有缓存 */
export function resetTerminalCache(): void {
  for (const e of cache.values()) e.close();
  cache.clear();
}
