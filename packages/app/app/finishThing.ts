import { signal } from "nsh";
import type { Task, Todo } from "../../protocol/src/index";
import { getApi } from "./boot";
import { dropTodo, mainTaskOf, setStories, storyTitle, tasks, todos, upsertTasks } from "./store";
import { idsOfTodo, originOfTodo, plainTodoTitle, storyIdOf } from "./todoGroups";
import { itemInProgress, type Thing } from "./things";

/** 能不能点「确认完成」：都停下了，也没有要你回话、确认的 */
export const canFinish = (t: Thing) =>
  (t.need === "review" || t.need === "do") && !t.items.some(itemInProgress);

const taskOf = (id: string) => tasks().get(id);
/** 设了提醒、还没到点的：到点才做的事，留着 */
const isPendingRemind = (t: Todo) => !!t.remindAt && !t.remindedAt;

const storyIn = (t: Thing) =>
  t.meegleIds.find((id) => storyTitle(id) !== null) ?? null;

/** 会一起收掉什么；需求的待办和 agentd 的 finishStory 同一口径（以后才截止的也算） */
function scopeOf(t: Thing) {
  const storyId = storyIn(t);
  const listed = t.items.flatMap((i) => (i.kind === "todo" ? i.g.todos : []));
  const inStory = (id: string | null | undefined) => {
    const k = id ? taskOf(id) : undefined;
    return !!k && storyIdOf(k) === storyId;
  };
  const more = storyId
    ? todos().filter(
        (x) =>
          inStory(x.taskId) ||
          inStory(x.work?.taskId) ||
          idsOfTodo({ ...x, taskId: null }, taskOf).includes(storyId),
      )
    : [];
  const closing = [
    ...new Map([...listed, ...more].map((x) => [x.id, x])).values(),
  ].filter((x) => !isPendingRemind(x));
  const waiting = t.items.flatMap((i) => (i.kind === "waiting" ? i.ts : []));
  const reviewed = t.items.flatMap((i) => (i.kind === "review" ? [i.t] : []));
  return { storyId, closing, waiting, reviewed };
}

/** 弹窗里没了结的一项；taskId 是它对应的对话，手动加的待办没有 */
export interface Leftover {
  id: string;
  text: string;
  taskId: string | null;
}
export interface FinishAsk {
  what: string;
  left: Leftover[];
}

/** 待办对应哪个对话：做它的、留下它的；周报替需求记的不去周报，去那个需求的主对话 */
const chatOf = (t: Todo, storyId: string | null): string | null =>
  t.work?.taskId ??
  originOfTodo(t, taskOf) ??
  (storyId ? mainTaskOf(storyId)?.id : null) ??
  t.taskId;

/** 还没做的待办、还在等的人：点完成会一起收掉，先列给你看 */
const leftovers = (s: ReturnType<typeof scopeOf>): Leftover[] => [
  ...s.closing
    .filter((x) => x.work?.status !== "done")
    .map((x) => ({
      id: x.id,
      text: `待办：${plainTodoTitle(x.title)}`,
      taskId: chatOf(x, s.storyId),
    })),
  ...s.waiting.map((x) => ({
    id: x.id,
    text: `在等：${x.waitingFor ?? "别人回复"}`,
    taskId: x.id,
  })),
];

/** 正开着的「确认完成」弹窗（views/FinishAsk 画） */
export const finishAsk = signal<FinishAsk | null>(null);
let settle: ((ok: boolean) => void) | null = null;
export function answerFinish(ok: boolean): void {
  const done = settle;
  settle = null;
  finishAsk.set(null);
  done?.(ok);
}

/** 「确认完成」一律先弹窗问一句，免得误触；what 是哪件事，left 是还没了结、会一起收掉的 */
export function askFinish(what: string, left: Leftover[] = []): Promise<boolean> {
  answerFinish(false);
  return new Promise((resolve) => {
    settle = resolve;
    finishAsk.set({ what, left });
  });
}

/** 确认这几件事做完了：弹窗点了确认，名下的对话、待办、在等的才一起收掉；取消返回 false */
export async function finishThings(list: Thing[], what: string): Promise<boolean> {
  const scopes = list.map(scopeOf);
  const left = scopes.flatMap(leftovers);
  if (!(await askFinish(what, left))) return false;
  for (const s of scopes) {
    const r = await getApi().finishThing({
      storyId: s.storyId,
      taskIds: [...s.reviewed, ...s.waiting].map((x) => x.id),
      todoIds: s.closing.map((x) => x.id),
    });
    // 推送也会带来同样的结果；先在本地收掉，免得行晚一拍才消失
    for (const x of s.closing) dropTodo(x.id);
    const at = new Date().toISOString();
    upsertTasks(
      [...s.reviewed, ...s.waiting].map((x) => ({
        ...(taskOf(x.id) ?? x),
        status: "done",
        waitingFor: null,
        reviewedAt: at,
      })),
    );
    setStories(r.stories);
  }
  return true;
}
