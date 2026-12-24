// 系统唤醒检测：睡眠时定时器停走，醒来后两次心跳之间的实际间隔会远超设定值，据此判定刚醒。
// 不依赖原生模块；DarkWake（合盖时的短暂维护唤醒）里定时器也会跑，同样会触发。

export interface WakeWatchOptions {
  onWake: (sleptMs: number) => void;
  /** 心跳间隔 */
  checkMs?: number;
  /** 实际间隔超出心跳间隔这么多才算睡过（进程被卡住几秒不算） */
  gapMs?: number;
  now?: () => number;
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (h: unknown) => void;
}

export function watchWake(o: WakeWatchOptions): () => void {
  const checkMs = o.checkMs ?? 5000;
  const gapMs = o.gapMs ?? 30_000;
  const now = o.now ?? Date.now;
  const set = o.setInterval ?? ((fn, ms) => setInterval(fn, ms));
  const clear = o.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout));
  let last = now();
  const handle = set(() => {
    const t = now();
    const elapsed = t - last;
    last = t;
    if (elapsed > checkMs + gapMs) o.onWake(elapsed);
  }, checkMs);
  return () => clear(handle);
}
