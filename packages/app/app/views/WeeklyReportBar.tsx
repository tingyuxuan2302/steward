import { Text, View, computed, signal } from "nsh";
import { Button } from "nsh/base";
import type {
  TaskStatus,
  WeeklyReportState,
} from "../../../protocol/src/index";
import { getApi } from "../boot";
import { STATUS_TEXT } from "../format";
import { go } from "../nav";
import { state, tasks, upsertTasks } from "../store";
import { ActionButton } from "./ActionButton";

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const WEEK = ["日", "一", "二", "三", "四", "五", "六"];
const ACTIVE: TaskStatus[] = ["queued", "running", "waiting_decision"];

/** 自动写的时间：周五 18:00 */
const autoText = (iso: string) => {
  const d = new Date(iso);
  return `周${WEEK[d.getDay()]} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** 本周周报一行：什么时候自动写 / 写到哪了；节假日点「现在写」提前写，写完了可以重写 */
export function WeeklyReportBar() {
  const wr = computed(() => state()?.weeklyReport ?? null);
  /** 刚手动派的任务（记着周，换周就不算）：不等服务端推 state 就能显示 */
  const started = signal<{ week: string; id: string } | null>(null);
  /** 本周的周报任务：刚派的优先，其次 state 里的 */
  const current = computed(() => {
    const w = wr();
    if (!w) return null;
    const s = started();
    if (s && s.week === w.week) return { id: s.id, status: w.task?.id === s.id ? w.task.status : null };
    return w.task;
  });
  /** 任务状态以本地任务表为准（state 只在任务结束时推），没有再用 state 里的 */
  const status = computed<TaskStatus | null>(() => {
    const t = current();
    return t ? (tasks().get(t.id)?.status ?? t.status) : null;
  });
  const active = computed(() => !!status() && ACTIVE.includes(status()!));
  const starting = signal(false);
  const error = signal<string | null>(null);
  const start = async () => {
    if (starting() || active()) return;
    starting.set(true);
    error.set(null);
    try {
      const t = await getApi().writeWeeklyReport(null);
      upsertTasks([t]);
      const w = wr();
      if (w) started.set({ week: w.week, id: t.id });
    } catch (e) {
      error.set(`没派出去：${errText(e)}`);
    } finally {
      starting.set(false);
    }
  };
  const text = (w: WeeklyReportState) => {
    const s = status();
    if (!s)
      return w.enabled
        ? `${autoText(w.autoAt)} 自动写，节假日可以提前写`
        : "自动写已关闭，需要时手动写";
    if (s === "done") return "本周已写好";
    if (s === "failed" || s === "cancelled")
      return `上次${STATUS_TEXT[s]}，可以重写`;
    return STATUS_TEXT[s] ?? s;
  };
  return (
    <If when={wr()}>
      {(w) => (
        <View
          testID="weekly-report"
          class="flex-row items-center gap-2 rounded-lg border border-border bg-card px-4 py-2.5"
        >
          <View
            class={`h-2 w-2 rounded-full ${active() ? "bg-primary" : status() === "done" ? "bg-success" : "bg-muted-foreground"}`}
          />
          <Text class="text-sm font-semibold text-foreground">本周周报</Text>
          <Text
            testID="weekly-report-status"
            class="flex-1 text-xs text-muted-foreground line-clamp-1"
          >
            {text(w())}
          </Text>
          <If when={error()}>
            {(e) => (
              <Text
                testID="weekly-report-error"
                class="text-xs text-destructive"
              >
                {e()}
              </Text>
            )}
          </If>
          <If when={current()}>
            {(t) => (
              <Button
                testID="weekly-report-view"
                onPress={() => go({ name: "task", id: t().id })}
                class="shrink-0 px-1 active:opacity-60"
              >
                <Text class="text-xs text-primary">
                  {active() ? "看过程" : "查看"}
                </Text>
              </Button>
            )}
          </If>
          <ActionButton
            testID="weekly-report-start"
            disabled={starting() || active()}
            onPress={() => start()}
            class={`shrink-0 rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-50 ${active() ? "hidden" : ""}`}
          >
            <Text class="text-xs text-foreground">
              {starting() ? "正在派" : status() ? "重写" : "现在写"}
            </Text>
          </ActionButton>
        </View>
      )}
    </If>
  );
}
