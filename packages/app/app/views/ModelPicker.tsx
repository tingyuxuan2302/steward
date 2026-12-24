import { Text, View, computed, signal } from "nsh";
import { Select, type SelectItem } from "nsh/base";
import { MODEL_OPTIONS, type Task } from "../../../protocol/src/index";
import { getApi } from "../boot";
import { state, tasks } from "../store";
import { Icon } from "./Icon";

/** 模型 id 的简称：清单里的用其 label；已移出清单的旧版本按 id 推出（claude-opus-5-5 → Opus 5.5），其余原样显示 */
export function modelLabel(id: string): string {
  const known = MODEL_OPTIONS.find((m) => m.id === id);
  if (known) return known.label;
  const old = /^claude-([a-z])([a-z]+)-(\d+)-(\d{1,2})$/.exec(id);
  return old ? `${old[1].toUpperCase()}${old[2]} ${old[3]}.${old[4]}` : id;
}

/** 任务正在用（或将要用）的模型：开跑后 agentd 会写进任务；还没跑过的按剧本指定或默认 */
export function taskModel(t: Task): string | null {
  return t.model ?? t.trigger?.model ?? state()?.defaultModel ?? null;
}

const APPLIED_TEXT = {
  "next-run": "下次运行时生效",
  "after-turn": "这一轮跑完后换上",
  restarted: "已用新模型重起 claude，会话接着用",
} as const;

/** 任务详情里显示用的哪个模型，可切换 */
export function ModelPicker(props: { t: () => Task }) {
  const busy = signal(false);
  const notice = signal<{ text: string; error: boolean } | null>(null);
  const current = () => taskModel(props.t());
  const items = computed<SelectItem[]>(() => {
    const list: SelectItem[] = MODEL_OPTIONS.map((m) => ({
      value: m.id,
      title: `${m.label}  ${m.id}`,
    }));
    const c = current();
    // 剧本或终端里自己换的、不在常用列表里的模型，也留在下拉里能看见
    if (c && !MODEL_OPTIONS.some((m) => m.id === c))
      list.unshift({ value: c, title: c });
    return list;
  });
  const pick = (model: string | null) => {
    if (!model || model === current()) return;
    busy.set(true);
    notice.set(null);
    getApi()
      .setTaskModel(props.t().id, model)
      .then(({ task, applied }) => {
        tasks.update((m) => new Map(m).set(task.id, task));
        notice.set({ text: APPLIED_TEXT[applied], error: false });
      })
      .catch((e: unknown) =>
        notice.set({
          text: `切换失败：${e instanceof Error ? e.message : String(e)}`,
          error: true,
        }),
      )
      .finally(() => busy.set(false));
  };
  return (
    <View class="flex-row items-center gap-2">
      <Text class="text-xs text-muted-foreground">模型</Text>
      <Select
        items={items()}
        value={current() ?? undefined}
        onChange={({ value }) => pick(value)}
        accessibilityLabel="任务用的 Claude 模型"
        disabled={busy()}
        // 在输入框下面、贴着窗口底边：往上弹，不盖住这一行也不伸出窗口
        placement="top"
        cover={false}
        offset={4}
        trigger={
          <View
            testID="task-model"
            class="flex-row items-center gap-1.5 rounded-md bg-control px-2 py-0.5 active:opacity-70"
          >
            <Text class="text-xs font-medium text-foreground">
              {current() ? modelLabel(current()!) : "未知"}
            </Text>
            <Icon name="chevrons-up-down" size={11} strokeWidth={2.5} />
          </View>
        }
        popupClass="w-72 rounded-lg border border-border bg-popover p-1 shadow-lg"
        itemClass="rounded px-2 py-1.5 text-sm text-popover-foreground focus:bg-primary focus:text-primary-foreground selected:font-semibold"
      />
      <If when={notice()}>
        {(n) => (
          <Text
            class={`text-xs ${n().error ? "text-destructive" : "text-muted-foreground"}`}
          >
            {n().text}
          </Text>
        )}
      </If>
    </View>
  );
}
