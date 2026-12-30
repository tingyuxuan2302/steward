import { Scroll, Text, View, computed, effect, signal, untracked } from "nsh";
import { Button, Popover, Tooltip } from "nsh/base";
import type { ActivityItem, Todo } from "../../../protocol/src/index";
import { formatTime } from "../format";
import { go, route } from "../nav";
import {
  clearFresh,
  decisionNoticeId,
  fresh,
  taskNoticeId,
  todoNoticeId,
  todoTaskId,
} from "../notify";
import { attentionReason, clock, taskName, tasks, todayAttention } from "../store";
import { needOf, needsYou, todoToDo, type Thing, type ThingItem } from "../things";
import { plainTodoTitle } from "../todoGroups";
import { Icon } from "./Icon";
import { askOf, dueReminders, thingTitle, yourThings } from "./TodayView";

/** 一条提醒：一件等你处理的事，点了直接进对应的任务对话 */
interface Reminder {
  key: string;
  title: string;
  /** 要你做什么 */
  ask: string;
  tone: "warning" | "destructive" | "muted";
  /** 对应的对话；手动加的待办没有，点了回「今日」 */
  taskId: string | null;
  at: string;
  /** 这件事可能弹过的通知：哪条是刚来的靠它认 */
  noticeIds: string[];
}

const TONE: Record<Reminder["tone"], string> = {
  warning: "text-warning-text",
  destructive: "text-destructive",
  muted: "text-muted-foreground",
};

const todoNotices = (t: Todo) => [
  todoNoticeId(t.id),
  ...(t.taskId ? [taskNoticeId(t.taskId)] : []),
  ...(t.work ? [taskNoticeId(t.work.taskId)] : []),
];

function noticesOf(i: ThingItem): string[] {
  switch (i.kind) {
    case "decision":
      return [decisionNoticeId(i.d.id)];
    case "confirm":
    case "review":
      return [taskNoticeId(i.t.id)];
    case "todo":
      return i.g.todos.flatMap(todoNotices);
    default:
      return [];
  }
}

/** 最急的那一项在哪条对话里、什么时候来的 */
function whereOf(i: ThingItem): { taskId: string | null; at: string } {
  switch (i.kind) {
    case "decision":
    case "following":
      return { taskId: i.d.taskId, at: i.d.createdAt };
    case "todo": {
      const t = todoToDo(i.g) ?? i.g.latest;
      return { taskId: todoTaskId(t), at: t.work?.finishedAt ?? t.createdAt };
    }
    case "confirm":
      return { taskId: i.t.id, at: i.t.pendingConfirm!.at };
    case "waiting":
      return { taskId: i.ts[0].id, at: i.ts[0].createdAt };
    case "inbox":
      return { taskId: null, at: i.i.receivedAt };
    default:
      return { taskId: i.t.id, at: i.t.finishedAt ?? i.t.createdAt };
  }
}

function ofThing(t: Thing): Reminder {
  const title = thingTitle(t);
  const ask = askOf(t.items[0]);
  return {
    key: t.key,
    title,
    // 「要你动手：X」而标题就是 X：不重复写一遍
    ask: ask.endsWith(`：${title}`) ? ask.slice(0, -title.length - 1) : ask,
    tone: t.need === "review" ? "muted" : "warning",
    ...whereOf(t.items[0]),
    noticeIds: t.items.filter((i) => needsYou(needOf(i))).flatMap(noticesOf),
  };
}

function ofFailure(a: ActivityItem): Reminder {
  const t = a.taskId ? tasks().get(a.taskId) : undefined;
  return {
    key: `attention:${a.id}`,
    title: t ? taskName(t) : attentionReason(a),
    ask: t ? `出错或中断：${attentionReason(a)}` : "出错或中断",
    tone: "destructive",
    taskId: a.taskId,
    at: a.at,
    noticeIds: a.taskId ? [taskNoticeId(a.taskId)] : [],
  };
}

/** 等你处理的全部事项，和今日页「到点提醒」「待你处理」同一份、同样的顺序 */
export const reminders = computed<Reminder[]>(() => {
  const things = yourThings().map((t) => ({ need: t.need, r: ofThing(t) }));
  return [
    ...dueReminders().map(
      (t): Reminder => ({
        key: `due:${t.id}`,
        title: plainTodoTitle(t.title),
        ask: "到点提醒",
        tone: "destructive",
        taskId: todoTaskId(t),
        at: t.remindedAt!,
        noticeIds: todoNotices(t),
      }),
    ),
    ...things.filter((x) => x.need !== "review").map((x) => x.r),
    ...todayAttention().map(ofFailure),
    ...things.filter((x) => x.need === "review").map((x) => x.r),
  ];
});

const openReminder = (r: Reminder) => {
  clearFresh(r.noticeIds);
  go(r.taskId ? { name: "task", id: r.taskId } : { name: "today" });
};

const panelOpen = signal(false);

/** 侧边栏顶上的铃铛：有几件事等你，点开是清单，点一条进它的对话 */
export function ReminderBell() {
  const count = () => reminders().length;
  return (
    <Popover
      open={panelOpen()}
      onOpenChange={(e) => panelOpen.set(e.open)}
      placement="bottom"
      align="start"
      offset={6}
      popupClass="w-[380px] overflow-hidden rounded-lg border border-border bg-popover shadow-lg"
      trigger={
        <Button
          testID="reminder-bell"
          accessibilityLabel={count() ? `提醒，${count()} 件事等你处理` : "提醒"}
          class="relative h-7 w-7 items-center justify-center rounded-md hover:bg-sidebar-accent active:bg-sidebar-accent"
        >
          <Icon name="bell" size={16} color={count() ? "sidebar-foreground" : "muted-foreground"} strokeWidth={1.75} />
          {/* 角标叠在铃铛右上角；左边固定，数字变长时往右长，不盖住铃铛 */}
          <View
            class={`absolute left-[16px] top-[1px] h-[13px] min-w-[13px] items-center justify-center rounded-full bg-destructive px-[3px] dark:bg-[#e5383b] ${count() ? "" : "hidden"}`}
          >
            <Text testID="reminder-count" class="text-[9px] font-semibold leading-none text-white">
              {count() > 99 ? "99+" : String(count())}
            </Text>
          </View>
        </Button>
      }
    >
      <View testID="reminder-panel">
        <Text class="border-b border-border px-4 py-2.5 text-sm font-semibold text-foreground">
          {count() ? `等你处理 ${count()}` : "没有等你处理的事"}
        </Text>
        <If when={count() > 0}>
          <Scroll class="max-h-[420px]">
            {/* 最后一行的底边叠到弹层边框上，不出双线 */}
            <View class="-mb-px">
            <Each of={reminders()} key={(r) => r.key}>
              {(r) => (
                <Button
                  testID={`reminder-${r().key}`}
                  onPress={() => {
                    panelOpen.set(false);
                    openReminder(r());
                  }}
                  class="gap-0.5 border-b border-border px-4 py-2.5 hover:bg-muted active:bg-muted"
                >
                  <View class="flex-row items-center gap-2">
                    <Text class="flex-1 text-sm text-foreground line-clamp-1">{r().title}</Text>
                    <Text class="shrink-0 text-xs text-muted-foreground">{formatTime(r().at, clock())}</Text>
                  </View>
                  <Text class={`text-xs line-clamp-1 ${TONE[r().tone]}`}>{r().ask}</Text>
                </Button>
              )}
            </Each>
            </View>
          </Scroll>
        </If>
      </View>
    </Popover>
  );
}

/** 同时最多摆几张，再多的在铃铛里看 */
const MAX_CARDS = 3;

/**
 * 刚来的提醒：右上角弹卡片，不自动消失，点「去处理」直接进对话，处理掉了自己收走。
 * 正看着那条对话、或就在今日页（清单就在眼前）时不弹。
 */
export function ReminderCards() {
  const cards = computed(() =>
    reminders().filter((r) => r.noticeIds.some((id) => fresh().has(id))),
  );
  /** 当前页面上已经看得到的 */
  const inView = (r: Reminder) => {
    const cur = route();
    return cur.name === "today" || (cur.name === "task" && cur.id === r.taskId);
  };
  effect(() => {
    const seen = cards().filter(inView).flatMap((r) => r.noticeIds);
    if (seen.length) untracked(() => clearFresh(seen));
  });
  const shown = computed(() => cards().filter((r) => !inView(r)));
  return (
    <If when={shown().length > 0}>
      <View testID="reminder-cards" class="absolute right-4 top-14 w-[340px] gap-2">
        <Each of={shown().slice(0, MAX_CARDS)} key={(r) => r.key}>
          {(r) => (
            <View
              testID={`reminder-card-${r().key}`}
              class="gap-2 rounded-lg border border-border bg-popover p-3 shadow-lg"
            >
              <View class="flex-row items-start gap-2">
                <View class="flex-1 gap-0.5">
                  <Text class="text-sm font-semibold text-foreground line-clamp-1">{r().title}</Text>
                  <Text class={`text-xs line-clamp-2 ${TONE[r().tone]}`}>{r().ask}</Text>
                </View>
                <Button
                  testID={`reminder-dismiss-${r().key}`}
                  accessibilityLabel="先不处理"
                  onPress={() => clearFresh(r().noticeIds)}
                  tooltip={
                    <Tooltip class="rounded-md border border-border bg-popover px-2 py-1 shadow-md">
                      <Text class="text-xs text-popover-foreground">先收起，铃铛里还能找到</Text>
                    </Tooltip>
                  }
                  class="rounded p-1 hover:bg-muted active:bg-muted"
                >
                  <Icon name="x" size={12} />
                </Button>
              </View>
              <View class="flex-row items-center justify-between">
                <Text class="text-xs text-muted-foreground">{formatTime(r().at, clock())}</Text>
                <Button
                  testID={`reminder-go-${r().key}`}
                  onPress={() => openReminder(r())}
                  class="rounded-md bg-primary px-2.5 py-1 active:opacity-70"
                >
                  <Text class="text-xs text-primary-foreground">去处理</Text>
                </Button>
              </View>
            </View>
          )}
        </Each>
        <If when={shown().length > MAX_CARDS}>
          <Button
            testID="reminder-more"
            onPress={() => panelOpen.set(true)}
            class="self-end rounded-lg border border-border bg-popover px-2.5 py-1 shadow-sm active:bg-muted"
          >
            <Text class="text-xs text-foreground">{`还有 ${shown().length - MAX_CARDS} 件`}</Text>
          </Button>
        </If>
      </View>
    </If>
  );
}
