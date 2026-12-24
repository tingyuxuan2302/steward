import { expect, test } from "nsh/test";
import { createSubmitKey } from "./submitKey";

test("同一份草稿重发用同一个幂等键，改过或发成功后换新键", () => {
  const key = createSubmitKey();
  const a = key.for("mr 里为什么还有 84 条未修");
  // 上次其实建成了、客户端当失败：原样再发
  expect(key.for("mr 里为什么还有 84 条未修")).toBe(a);
  // 草稿改过：算新的一份
  const b = key.for("mr 里为什么还有 84 条未修？");
  expect(b).not.toBe(a);
  // 发成功了：同样的话以后再发是新任务
  key.reset();
  expect(key.for("mr 里为什么还有 84 条未修？")).not.toBe(b);
});
