// 漏排期需求一键排期：派一个任务，让 agent 读需求和服务端排期、避开你手上已排的，定出前端起止日期和估分，直接写进 Meegle。
import { homedir } from "node:os";
import type { MeegleItem, Task } from "@personal-agent/protocol";
import type { Ledger } from "../ledger/ledger.js";

export interface SchedulePromptOptions {
  projectKey: string;
  frontendNode: string;
  serverNode: string;
  /** 你手上已排期未提测的需求（标题 + 前端排期），排的时候避开 */
  busy: MeegleItem[];
  today: string;
}

export function schedulePrompt(
  item: MeegleItem,
  o: SchedulePromptOptions,
): string {
  const p = `--project-key ${o.projectKey}`;
  return [
    `给 Meegle 需求 ${item.id}「${item.title}」的「${o.frontendNode}」节点排期，直接写进 Meegle，不用问我。`,
    `链接：${item.url}${item.detail ? `（${item.detail}）` : ""}`,
    `今天是 ${o.today}。`,
    "",
    "1. 读需求：",
    `   - meegle workflow get-node --work-item-id ${item.id} ${p} --format json：拿「${o.frontendNode}」节点的 node_key、负责人（assignees.owners）、有没有按人差异化排期（assignee_schedule_list），和「${o.serverNode}」节点的排期。`,
    "   - 读需求描述和需求文档、技术方案（飞书文档用 lark-doc），估后台前端要做多少：几个页面、表单 / 列表 / 详情、接口数。读不到文档就按标题和描述估，并在总结里说明。",
    "2. 定排期：",
    "   - 估分口径：代码由 AI 写，估的是我要投入的时间，不是人工从零开发的时间。编码按 AI 的速度算，不要按页面数、模块数累加人天；时间主要算在我确认计划、在页面上走查、等接口联调、提测和修提测前的问题上。",
    "   - 估分单位是人天，最小 0.5，取 0.5 的倍数。",
    "   - 按上面估好后，每条需求再加 0.5 人天，预留给我做其他事情（例：估出来 1，写进 Meegle 的是 1.5）；只加一次。",
    "   - 起止日之间的工作日数（首尾都算）要能装下加完之后的估分。",
    `   - 开始日不早于今天，跳过周六周日；有服务端排期时，结束日不早于服务端结束日（要留联调）。`,
    o.busy.length
      ? `   - 我手上已排的前端活，尽量错开，重叠时往后排：\n${o.busy.map((b) => `     - ${b.title}：${b.detail ?? ""}`).join("\n")}`
      : "   - 我手上目前没有别的前端排期。",
    "3. 写进 Meegle（排在我名下）：",
    "   - 我的 user_key：meegle user me --format json。",
    `   - 节点没负责人：先 meegle workflow update-node --work-item-id ${item.id} ${p} --node-id <node_key> --node-owners <我的 user_key>（负责人和排期不能一次改）。负责人里有别人没有我：不要排，直接结束并在总结里说明。`,
    "   - 时间是毫秒时间戳：开始日本机 00:00:00.000，结束日本机 23:59:59.999。",
    `   - 有按人差异化排期：--schedules '{"owners":["<我的 user_key>"],"estimate_start_date":<开始ms>,"estimate_end_date":<结束ms>,"points":<估分>}'；没有：同样的 JSON 传给 --node-schedule。`,
    `   - 写完再 get-node 读一遍，确认节点（或我那份差异化排期）上有了开始和结束时间；没有就换另一种写法再试一次，还不行就停下说明。`,
    "4. 总结写：排了哪几天、估分多少、怎么估的（一两句，按确认、走查、联调、提测说，不要按页面拆人天；写明预留的 0.5），读回确认的结果。",
  ].join("\n");
}

export interface StartScheduleDeps {
  ledger: Ledger;
  queue: { enqueue: (t: Task) => void };
  items: () => MeegleItem[];
  options: Omit<SchedulePromptOptions, "busy" | "today">;
  today: string;
}

/** 排期任务挂在自己的键上，不和「开始开发」的任务（meegle:<id>）互相挡 */
export const meegleScheduleKey = (id: string) => `meegle-schedule:${id}`
export const isMeegleScheduleKey = (key: string | null | undefined): boolean =>
  !!key?.startsWith("meegle-schedule:")

/** 「排期」：只对漏排期的需求；这条需求已经有排期任务在跑就不重复派 */
export function startMeegleSchedule(id: string, deps: StartScheduleDeps): Task {
  const item = deps.items().find((i) => i.id === id);
  if (!item) throw new Error("这条需求已经不在 Meegle 列表里了，刷新一下");
  if (item.kind !== "unscheduled") throw new Error("这条不是漏排期的需求");
  const key = meegleScheduleKey(id);
  const active = deps.ledger.activeTaskFor(key);
  if (active) throw new Error("这条需求已经在排期了");
  const busy = deps.items().filter((i) => i.kind === "untested");
  const task = deps.ledger.createTask({
    source: "adhoc",
    objectKey: key,
    prompt: schedulePrompt(item, { ...deps.options, busy, today: deps.today }),
    cwd: homedir(),
  });
  deps.queue.enqueue(task);
  return task;
}
