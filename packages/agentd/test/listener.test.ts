import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { SlackctlListener, type ListenerEvent } from "../src/slack/listener.js";

function run(lines: object[]): ListenerEvent[] {
  const events: ListenerEvent[] = [];
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, kill: () => true });
  const l = new SlackctlListener({
    spawn: () => child as never,
    onEvent: (e) => events.push(e),
  });
  l.start();
  return Object.assign(events, {
    flush: async () => {
      for (const x of lines) stdout.write(`${JSON.stringify(x)}\n`);
      await new Promise((r) => setImmediate(r));
    },
  });
}

describe("SlackctlListener", () => {
  it("群私信（mpim）算私信，同一会话的消息才能合并", async () => {
    const base = { type: "message", channel: "C1", user: "U1", text: "hi" };
    const events = run([
      { ...base, ts: "1.1", is_mpim: true },
      { ...base, ts: "1.2", channel_type: "mpim" },
      { ...base, ts: "1.3", is_dm: true },
      { ...base, ts: "1.4", channel_type: "channel" },
    ]) as ListenerEvent[] & { flush(): Promise<void> };
    await events.flush();
    const dm = events.map((e) =>
      e.kind === "message" ? e.message.isDm : null,
    );
    expect(dm).toEqual([true, true, true, false]);
  });

  it("正文带 U+2028 / U+2029 的消息不会漏", async () => {
    const text = "x\u2028y\u2029z";
    const events = run([
      { type: "message", channel: "C1", user: "U1", ts: "1.1", text },
    ]) as ListenerEvent[] & { flush(): Promise<void> };
    await events.flush();
    expect(events.map((e) => (e.kind === "message" ? e.message.text : null))).toEqual([text]);
  });
});
