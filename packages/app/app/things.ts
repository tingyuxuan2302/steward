import type { Decision, ReplyTarget, SlackInboxItem, Task, Todo } from "../../protocol/src/index";
import {
  featureWorktreeOf,
  idsOfTask,
  idsOfTodo,
  originOfTodo,
  threadKeyOf,
  type TodoGroup,
} from "./todoGroups";

/**
 * 「待你处理」按事项列：同一件事的回话卡片、终端确认、待办、在等的回复、正在跑的任务合成一件，
 * 一件事只占一行。事项之间靠任务、派活链、Meegle 需求号、功能 worktree、Slack 线程连起来，和侧边栏归成一行的口径一致。
 */
export type ThingItem =
  | { kind: "decision"; d: Decision }
  | { kind: "confirm"; t: Task }
  | { kind: "todo"; g: TodoGroup }
  | { kind: "following"; d: Decision }
  /** 这一轮做完了，等你确认完成 */
  | { kind: "review"; t: Task }
  /** 自动在处理的 Slack 消息 */
  | { kind: "working"; t: Task }
  /** 你开的对话正在跑（没挂在待办、决定上的） */
  | { kind: "running"; t: Task }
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
  running: "following",
  inbox: "inbox",
  waiting: "waiting",
};
/** 这组待办它全做完了，只等你确认 */
export const todosAllDone = (g: TodoGroup) =>
  g.todos.every((t) => t.work?.status === "done");
export const needOf = (i: ThingItem): Need => {
  if (i.kind === "todo" && todosAllDone(i.g)) return "review";
  return i.kind === "todo" && itemInProgress(i) ? "following" : NEED_OF[i.kind];
};

/** 这一项它正在做、现在不用你动手：待办跟着执行状态走，停下来再回到「要你动手」 */
export const itemInProgress = (i: ThingItem) =>
  i.kind === "following" ||
  i.kind === "running" ||
  i.kind === "working" ||
  (i.kind === "todo" && i.g.todos.some(isTodoRunning));

/** 这一项里正在跑的是哪几个对话 */
export const runningTaskIds = (i: ThingItem): string[] => {
  switch (i.kind) {
    case "following":
      return [workerOf(i.d)];
    case "running":
    case "working":
      return [i.t.id];
    case "todo":
      return i.g.todos.flatMap((t) =>
        t.work && isTodoRunning(t) ? [t.work.taskId] : [],
      );
    default:
      return [];
  }
};

/**
 * 行上只写打头那项；它停着等你时，这件事里另外还有几个对话在跑（同一个对话只算一次）。
 * 打头那项自己就在跑的，行上已经写着「它在做」，算 0。
 */
export const othersRunning = (t: Pick<Thing, "items">): number =>
  itemInProgress(t.items[0])
    ? 0
    : new Set(t.items.flatMap(runningTaskIds)).size;

/**
 * 一件事现在要你做什么：要你回话、确认的最优先（它停着等你）；其次只要有一个对话还在跑，整件事就算「它在做」，
 * 留给你的待办、做完的结果等它停下再看——它可能正在改同一份代码；都停了才按最急的那项算。
 * 只有自动处理的 Slack 消息、没有别的要你管的，仍折在「在处理 Slack 消息」里
 */
function needOfThing(items: ThingItem[]): Need {
  const needs = items.map(needOf);
  const top = NEED_ORDER.find((n) => needs.includes(n))!;
  if (top === "reply" || top === "confirm") return top;
  return needsYou(top) && items.some(itemInProgress) ? "following" : top;
}

export interface Thing {
  key: string;
  /** 按急迫程度排好；它在做的事，正在跑的那项打头 */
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

/**
 * 停着等你回话 / 确认的事里，另外还在跑的那几项：单独成一行列进「它在做」，
 * 不然只看「它在做」会以为没有对话在跑。没有就是 null（整件事已经在「它在做」里的也不拆）
 */
export function runningPart(t: Thing): Thing | null {
  if (!needsYou(t.need)) return null;
  const items = t.items.filter(itemInProgress);
  return items.length
    ? { ...t, key: itemId(items[0]), items, need: "following" }
    : null;
}

/** Slack 线程级的会话键才拿来连（整段私信 slack:D1 什么话题都有，不连） */
const THREAD_KEY = /^slack:[A-Z0-9]+:\d+\.\d+$/;

function keysOfTask(id: string, taskOf: (id: string) => Task | undefined) {
  const t = taskOf(id);
  const worktree = featureWorktreeOf(t);
  return [
    `task:${id}`,
    ...idsOfTask(t).map((m) => `meegle:${m}`),
    ...(worktree ? [`worktree:${worktree}`] : []),
    ...(t?.objectKey && THREAD_KEY.test(t.objectKey) ? [t.objectKey] : []),
  ];
}

const threadKeys = (r: ReplyTarget | null | undefined) => {
  const k = threadKeyOf(r);
  return k ? [k] : [];
};

function keysOf(i: ThingItem, taskOf: (id: string) => Task | undefined) {
  switch (i.kind) {
    case "decision":
      return [...keysOfTask(i.d.taskId, taskOf), ...threadKeys(i.d.replyTarget)];
    case "following":
      return [
        ...new Set([
          ...keysOfTask(i.d.taskId, taskOf),
          ...keysOfTask(workerOf(i.d), taskOf),
          ...threadKeys(i.d.replyTarget),
        ]),
      ];
    case "confirm":
    case "working":
    case "running":
    case "review":
      return keysOfTask(i.t.id, taskOf);
    case "waiting":
      return i.ts.flatMap((t) => keysOfTask(t.id, taskOf));
    case "todo":
      return i.g.todos.flatMap((t) => {
        const origin = originOfTodo(t, taskOf);
        return [
          ...(origin ? keysOfTask(origin, taskOf) : []),
          ...(t.work ? keysOfTask(t.work.taskId, taskOf) : []),
          ...idsOfTodo(t, taskOf).map((m) => `meegle:${m}`),
          ...threadKeys(t.replyTarget),
        ];
      });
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
      const need = needOfThing(list);
      // 它在做：正在跑的那项打头，行上写的、转圈的都是它
      if (need === "following")
        list.sort((a, b) => Number(itemInProgress(b)) - Number(itemInProgress(a)));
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
        need,
        meegleIds,
      };
    })
    .sort((a, b) => NEED_ORDER.indexOf(a.need) - NEED_ORDER.indexOf(b.need));
}
