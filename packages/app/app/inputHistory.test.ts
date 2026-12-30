import { signal } from "nsh";
import { expect, test } from "nsh/test";
import { createInputHistory } from "./inputHistory";

const make = (sent: string[], initial = "") => {
  const draft = signal(initial);
  const h = createInputHistory({ draft, setDraft: (v) => draft.set(v), sent: () => sent });
  return { draft, h };
};

test("写了一半的草稿：光标在开头才翻，翻回来还原", () => {
  const { draft, h } = make(["一", "二"], "草稿");
  h.onSelection({ start: 2, end: 2 });
  expect(h.canUp()).toBe(false);
  h.onSelection({ start: 0, end: 0 });
  expect(h.canUp()).toBe(true);
  h.up();
  expect(draft()).toBe("二");
  h.down();
  expect(draft()).toBe("草稿");
  expect(h.canDown()).toBe(false);
});

test("翻出来的多行内容：光标挪到中间后上下键还给输入框", () => {
  const { h } = make(["第一行\n第二行"]);
  h.up();
  expect(h.canUp()).toBe(true);
  h.onSelection({ start: 5, end: 5 });
  expect(h.canUp()).toBe(false);
  expect(h.canDown()).toBe(false);
  // 挪到了开头：↑ 接着翻，↓ 是下移一行
  h.onSelection({ start: 0, end: 0 });
  expect(h.canUp()).toBe(true);
  expect(h.canDown()).toBe(false);
});

test("连着发的同一句只算一条，空的跳过；没发过话时不动", () => {
  const { draft, h } = make(["一", "二", "二", ""]);
  h.up();
  expect(draft()).toBe("二");
  h.up();
  expect(draft()).toBe("一");
  const none = make([]);
  none.h.up();
  expect(none.draft()).toBe("");
});
