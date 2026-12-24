import type { Decision, SlackInboxItem, Task, Todo } from "../../protocol/src/index";
import { idsOfTask, idsOfTodo, type TodoGroup } from "./todoGroups";

/**
 * 「待你处理」按事项列：同一件事的回话卡片、终端确认、待办、在等的回复、正在跑的任务合成一件，
 * 一件事只占一行。事项之间靠任务、派活链、Meegle 需求号、Slack 线程连起来。
 */
export type ThingItem =
  | { kind: "decision"; d: Decision }
  | { kind: "confirm"; t: Task }
  | { kind: "todo"; g: TodoGroup }
  | { kind: "following"; d: Decision }
  /** 这一轮做完了，等你确认完成 */
  | { kind: "review"; t: Task }
  | { kind: "working"; t: Task }
  /** 同一件事几个任务都在等别人：合成一项 */
  | { kind: "waiting"; ts: Task[] }
  | { kind: "inbox"; i: SlackInboxItem };

/** 这个决定答完后由哪个任务在做：确认开发时另起了任务就是那个，否则是原任务 */
export const workerOf = (d: Decision) => d.answer?.devTaskId ?? d.taskId;

/** 要你做什么，越靠前越急；review 是它做完了、等你确认完成；following（你交代的、它正在做）单独在「它在做」里；后三种折起来 */
export type Need =
  | "reply"
  | "confirm"
  | "do"
  | "review"
  | "following"
  | "working"
  | "inbox"
  | "waiting";
export const NEED_ORDER: Need[] = [
  "reply",
  "confirm",
  "do",
  "review",
  "following",
  "working",
  "inbox",
  "waiting",
];
/** 要你处理的：没有你点确认，做完的也算 */
export const needsYou = (n: Need) =>
  n === "reply" || n === "confirm" || n === "do" || n === "review";

/** 待办交给它、正在排队或在跑 */
export const isTodoRunning = (t: Todo) =>
  t.work?.status === "queued" || t.work?.status === "running";

/** 组里真正还要你动手的那条（最新的）：它正在做的、做完的都不算；没有就是 undefined */
export const todoToDo = (g: TodoGroup): Todo | undefined =>
  g.todos.filter((t) => !isTodoRunning(t) && t.work?.status !== "done").at(-1);

const NEED_OF: Record<ThingItem["kind"], Need> = {
  decision: "reply",
  confirm: "confirm",
  todo: "do",
  following: "following",
  review: "review",
  working: "working",
  inbox: "inbox",
  waiting: "waiting",
};
/** 这组待办它全做完了，只等你确认 */
export const todosAllDone = (g: TodoGroup) =>
  g.todos.every((t) => t.work?.status === "done");
export const needOf = (i: ThingItem): Need => {
  if (i.kind === "todo" && todosAllDone(i.g)) return "review";
  return itemInProgress(i) ? "following" : NEED_OF[i.kind];
};

/** 这一项它正在做、现在不用你动手：待办跟着执行状态走，停下来再回到「要你动手」 */
export const itemInProgress = (i: ThingItem) =>
  i.kind === "following" ||
  (i.kind === "todo" && !todoToDo(i.g) && i.g.todos.some(isTodoRunning));

export interface Thing {
  key: string;
  /** 按急迫程度排好，第一项决定这件事要你做什么 */
  items: ThingItem[];
  need: Need;
  meegleIds: string[];
}

export const itemId = (i: ThingItem): string => {
  switch (i.kind) {
    case "decision":
    case "following":
      return `d:${i.d.id}`;
    case "todo":
      return `todo:${i.g.key}`;
    case "inbox":
      return `inbox:${i.i.key}`;
    case "waiting":
      return `waiting:${i.ts[0].id}`;
    default:
      return `${i.kind}:${i.t.id}`;
  }
};

/** Slack 线程级的会话键才拿来连（整段私信 slack:D1 什么话题都有，不连） */
const THREAD_KEY = /^slack:[A-Z0-9]+:\d+\.\d+$/;

function keysOfTask(id: string, taskOf: (id: string) => Task | undefined) {
  const t = taskOf(id);
  return [
    `task:${id}`,
    ...idsOfTask(t).map((m) => `meegle:${m}`),
    ...(t?.objectKey && THREAD_KEY.test(t.objectKey) ? [t.objectKey] : []),
  ];
}

function keysOf(i: ThingItem, taskOf: (id: string) => Task | undefined) {
  switch (i.kind) {
    case "decision":
      return keysOfTask(i.d.taskId, taskOf);
    case "following":
      return [
        ...new Set([
          ...keysOfTask(i.d.taskId, taskOf),
          ...keysOfTask(workerOf(i.d), taskOf),
        ]),
      ];
    case "confirm":
    case "working":
    case "review":
      return keysOfTask(i.t.id, taskOf);
    case "waiting":
      return i.ts.flatMap((t) => keysOfTask(t.id, taskOf));
    case "todo":
      return i.g.todos.flatMap((t) => [
        ...(t.taskId ? keysOfTask(t.taskId, taskOf) : []),
        ...(t.work ? keysOfTask(t.work.taskId, taskOf) : []),
        ...idsOfTodo(t, taskOf).map((m) => `meegle:${m}`),
      ]);
    case "inbox":
      return [];
  }
}

export function groupThings(
  items: ThingItem[],
  taskOf: (id: string) => Task | undefined,
): Thing[] {
  const parent = items.map((_, i) => i);
  const find = (i: number): number =>
    parent[i] === i ? i : (parent[i] = find(parent[i]));
  const owner = new Map<string, number>();
  const keys = items.map((it) => keysOf(it, taskOf));
  keys.forEach((ks, i) => {
    for (const k of ks) {
      const j = owner.get(k);
      if (j === undefined) owner.set(k, i);
      else parent[find(i)] = find(j);
    }
  });
  const groups = new Map<number, number[]>();
  items.forEach((_, i) => {
    const r = find(i);
    groups.set(r, [...(groups.get(r) ?? []), i]);
  });
  const rank = (i: ThingItem) => NEED_ORDER.indexOf(needOf(i));
  return [...groups.values()]
    .map((idx) => {
      const list = idx.map((i) => items[i]).sort((a, b) => rank(a) - rank(b));
      const meegleIds = [
        ...new Set(
          idx
            .flatMap((i) => keys[i])
            .filter((k) => k.startsWith("meegle:"))
            .map((k) => k.slice(7)),
        ),
      ];
      return {
        key: itemId(items[idx[0]]),
        items: list,
        need: needOf(list[0]),
        meegleIds,
      };
    })
    .sort((a, b) => NEED_ORDER.indexOf(a.need) - NEED_ORDER.indexOf(b.need));
}
