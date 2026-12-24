import { expect, test } from "vitest";
import { watchWake } from "../src/wake.js";

function harness() {
  let t = 1_000_000;
  let beat: () => void = () => {};
  const woke: number[] = [];
  let cleared = false;
  const stop = watchWake({
    onWake: (ms) => woke.push(ms),
    checkMs: 5000,
    gapMs: 30_000,
    now: () => t,
    setInterval: (fn) => {
      beat = fn;
      return 1;
    },
    clearInterval: () => {
      cleared = true;
    },
  });
  return {
    woke,
    advance: (ms: number) => {
      t += ms;
      beat();
    },
    stop,
    cleared: () => cleared,
  };
}

test("心跳按时到不算唤醒", () => {
  const h = harness();
  for (let i = 0; i < 10; i++) h.advance(5000);
  h.advance(20_000); // 进程卡了一下，没到阈值
  expect(h.woke).toEqual([]);
});

test("两次心跳之间隔了很久，判定刚醒，报出停了多久", () => {
  const h = harness();
  h.advance(5000);
  h.advance(14 * 3600 * 1000);
  h.advance(5000);
  expect(h.woke).toEqual([14 * 3600 * 1000]);
});

test("stop 清掉定时器", () => {
  const h = harness();
  h.stop();
  expect(h.cleared()).toBe(true);
});
