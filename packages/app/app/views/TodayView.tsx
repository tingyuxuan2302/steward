import type { JSX } from "nsh";
import { Scroll, Text, View, cleanup, computed, openUrl, signal } from "nsh";
import { Button, Input, TextView, Tooltip } from "nsh/base";
import type {
  ActivityItem,
  CalendarEvent,
  Decision,
  MeegleItem,
  ReleaseWatch,
  SlackInboxItem,
  Task,
  TaskSource,
  Todo,
} from "../../../protocol/src/index";
import { getApi } from "../boot";
import {
  STATUS_TEXT,
  conversationOf,
  promptTitle,
  toolLabel,
  workspaceLabel,
  eventPhase,
  formatDue,
  formatEventTime,
  formatRemind,
  localStamp,
  formatTime,
  formatWaited,
  todayKey,
} from "../format";
import { go } from "../nav";
import {
  attentionText,
  activeEvents,
  calendarEvents,
  mergeActivity,
  decisions,
  followingDecisions,
  dropTodo,
  laterTodos,
  state,
  tasks,
  todayAttention,
  todayTodos,
  todos,
  upsertTodo,
  todayMeegle,
  coversToday,
  meegleItems,
  upsertTasks,
  clock,
  waitingTasks,
  confirmTasks,
  waitedTooLong,
  waitingSince,
  slackInbox,
  slackWorking,
  reviewTasks,
  storyTitle,
  storyTasks,
} from "../store";
import { createAttachments, withAttachments } from "../attachments";
import { AttachmentList, DropZone } from "./AttachmentBar";
import { DecisionCard } from "./DecisionCard";
import { RemindPicker } from "./RemindPicker";
import { MeegleGroupHeader, MeegleRow, STORY_GROUPS } from "./MeegleView";
import { Section, Spinner, Tick, WhoCell, WorkIcon } from "./Rows";
import { Icon } from "./Icon";
import { shownStatus } from "./WorktreeTabs";
import {
  WorktreePicker,
  createWorktreeChoice,
  refreshWorktrees,
} from "./WorktreePicker";
import { DETAIL_CLASSES, linkifyMarkdown } from "./markdown";
import { MarkdownBlock } from "./MarkdownBlock";
import { WeeklyReportBar } from "./WeeklyReportBar";
import {
  groupTasks,
  groupTodos,
  isMeetingTodo,
  plainTodoTitle,
  sameMeeting,
  type TodoGroup,
} from "../todoGroups";
import {
  groupThings,
  workerOf,
  isTodoRunning as isRunning,
  itemId as itemKey,
  itemInProgress,
  needsYou,
  todoToDo,
  todosAllDone,
  type Thing,
  type ThingItem,
} from "../things";
import { Disclosure, ListCard } from "./Chrome";

const SOURCE_LABEL: Record<TaskSource, string> = {
  slack: "Slack",
  adhoc: "手动派活",
};
const sourceLabel = (s: TaskSource | null) => (s ? SOURCE_LABEL[s] : "系统");
/** 是谁找你：服务端给的 from（私信的人 / #频道），其次所属任务，再其次只显示来源 */
const whoOf = (
  taskId: string | null,
  source: TaskSource | null,
  from?: string | null,
) => {
  // 频道名没取到时服务端给的是光秃秃的「#」，等于没有
  if (from && from !== "#") return from;
  const t = taskId ? tasks().get(taskId) : undefined;
  return t
    ? conversationOf(t).label.replace(" · 私信", "")
    : sourceLabel(source);
};
/** 待办里 release MR 的上线进度，一句话 */
const releaseLabel = (r: ReleaseWatch): { text: string; bad: boolean } => {
  const apps = r.mrs.flatMap((m) => m.apps);
  switch (r.state) {
    case "waiting_merge":
      return { text: "等 MR 合入", bad: false };
    case "waiting_deploy": {
      const hk = `${apps.filter((a) => a.deployed).length}/${apps.length}`;
      if (!r.needUs) return { text: `等上线 ${hk}`, bad: false };
      const usApps = apps.filter((a) => a.us != null);
      const us = `${usApps.filter((a) => a.us).length}/${usApps.length}`;
      return { text: `等上线 港 ${hk} · 美 ${us}`, bad: false };
    }
    case "deployed":
      return { text: "已上线", bad: false };
    case "closed":
      return { text: "MR 已关闭", bad: true };
    case "unknown":
      return { text: "已合入，上线待你确认", bad: false };
  }
};
/** 展开后的明细：每个 MR 一行，列出各应用是否已上线 */
const releaseDetail = (r: ReleaseWatch): string =>
  r.mrs
    .map((m) => {
      const apps = m.apps
        .map(
          (a) =>
            `${a.app} 港${a.deployed ? "✓" : "…"}${a.us == null ? "" : ` 美${a.us ? "✓" : "…"}`}`,
        )
        .join("、");
      return `!${m.iid} ${releaseLabel({ ...r, state: m.state, mrs: [m] }).text}${apps ? `（${apps}）` : ""}`;
    })
    .join("；");
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 任务出错、中断或被取消了，可以重新跑（被拦截、结果未知那几种任务可能还在跑） */
const retryable = (taskId: string | null) => {
  const s = taskId ? tasks().get(taskId)?.status : undefined;
  return s === "failed" || s === "cancelled";
};

/** 出错或中断的一行：勾选 + 点开去任务 + 重新运行 + 删除 */
function AttentionRow(props: {
  a: () => ActivityItem;
  selected: boolean;
  onSelect: (v: boolean) => void;
  busy: boolean;
  onDelete: () => void;
  onRetry: () => void;
}) {
  const id = props.a().id;
  return (
    <View class="flex-row items-center border-b border-border pl-4">
      <Tick
        testID={`today-attention-check-${id}`}
        checked={props.selected}
        label="选中这条"
        onChange={props.onSelect}
      />
      <Button
        testID={`today-attention-${id}`}
        onPress={() => {
          const t = props.a().taskId;
          if (t) go({ name: "task", id: t });
        }}
        class="flex-1 flex-row items-center gap-3 px-3 py-2.5 active:bg-muted"
      >
        <WhoCell text={whoOf(props.a().taskId, props.a().source)} />
        <Text class="flex-1 text-sm line-clamp-1 text-destructive">
          {attentionText(props.a())}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {formatTime(props.a().at)}
        </Text>
      </Button>
      <If when={retryable(props.a().taskId)}>
        <Button
          testID={`today-attention-retry-${id}`}
          disabled={props.busy}
          onPress={props.onRetry}
          tooltip={
            <Tooltip class="rounded-md border border-border bg-popover px-2 py-1 shadow-md">
              <Text class="text-xs text-popover-foreground">
                让它重新跑一遍这个任务
              </Text>
            </Tooltip>
          }
          class="mr-2 rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40"
        >
          <Text class="text-xs text-foreground">重新运行</Text>
        </Button>
      </If>
      <Button
        testID={`today-attention-delete-${id}`}
        disabled={props.busy}
        onPress={props.onDelete}
        tooltip={
          <Tooltip class="rounded-md border border-border bg-popover px-2 py-1 shadow-md">
            <Text class="text-xs text-popover-foreground">
              从这里删掉，不再提醒（任务和流水都还在）
            </Text>
          </Tooltip>
        }
        class="mr-4 rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40"
      >
        <Text class="text-xs text-foreground">删除</Text>
      </Button>
    </View>
  );
}

function TodoRow(props: {
  t: () => Todo;
  open: boolean;
  onToggle: () => void;
  quickDone?: boolean;
}) {
  const id = props.t().id;
  const instruction = signal("");
  const files = createAttachments();
  // 默认「自动」：按待办里的需求号找 worktree，认不出就用记下它的原对话所在的 worktree；接着做时默认还在上次那个
  const where = createWorktreeChoice({
    choice: props.t().work?.workspacePath ?? undefined,
    hint: () =>
      [props.t().title, props.t().detail, props.t().link, instruction()]
        .filter(Boolean)
        .join("\n"),
    originPath: () => {
      const tid = props.t().taskId;
      const t = tid ? tasks().get(tid) : undefined;
      return t?.workspace?.path ?? t?.cwd ?? null;
    },
  });
  const replying = signal(false);
  const reply = signal("弄好了，");
  const busy = signal(false);
  const error = signal<string | null>(null);
  const act = async (fn: () => Promise<unknown>, after?: () => void) => {
    if (busy()) return;
    busy.set(true);
    error.set(null);
    try {
      await fn();
      after?.();
    } catch (e) {
      error.set(errText(e));
    } finally {
      busy.set(false);
    }
  };
  const run = () =>
    act(async () => {
      if (files.busy()) return;
      if (!where.ready()) return;
      upsertTodo(
        await getApi().runTodo(
          id,
          withAttachments(instruction(), files.items()) || null,
          where.request(),
        ),
      );
      instruction.set("");
      files.clear();
      void refreshWorktrees();
    });
  const finish = (text: string | null) =>
    act(
      () => getApi().completeTodo(id, text),
      () => dropTodo(id),
    );
  // 还挂着没到点的提醒：完成会把它一起带走（12/15 勾掉「同意排期」顺手丢了 12/21 的发布提醒），先就地问一句
  const pendingRemind = () => {
    const t = props.t();
    return t.remindAt && !t.remindedAt && Date.parse(t.remindAt) > Date.now()
      ? t.remindAt
      : null;
  };
  const confirmDone = signal<{ text: string | null } | null>(null);
  const done = (text: string | null) => {
    if (pendingRemind() && !confirmDone()) {
      confirmDone.set({ text });
      return Promise.resolve();
    }
    confirmDone.set(null);
    return finish(text);
  };
  const due = () => (props.t().due ? formatDue(props.t().due!) : null);
  // 定时提醒：到没到点以 agentd 记下的 remindedAt 为准（它推过来行就会变）
  const remind = () => {
    const at = props.t().remindAt;
    if (!at) return null;
    const text = formatRemind(at).text;
    return props.t().remindedAt
      ? { text: `到点了 · ${text}`, hit: true }
      : { text: `${text} 提醒`, hit: false };
  };
  const stampOf = (iso: string | null | undefined) =>
    iso ? localStamp(new Date(iso)) : null;
  const remindDraft = signal<string | null>(stampOf(props.t().remindAt));
  const remindChanged = () => remindDraft() !== stampOf(props.t().remindAt);
  const setRemind = (at: string | null) =>
    act(async () =>
      upsertTodo(
        await getApi().remindTodo(id, at ? new Date(at).toISOString() : null),
      ),
    ).then(() => remindDraft.set(stampOf(props.t().remindAt)));
  const working = () => {
    const s = props.t().work?.status;
    return s === "queued" || s === "running";
  };
  return (
    <View class={`border-b border-border ${props.open ? "bg-muted/40" : ""}`}>
      <View class="flex-row items-center">
        <Button
          testID={`todo-${id}`}
          onPress={props.onToggle}
          class="flex-1 flex-row items-center gap-3 px-4 py-2.5 active:bg-muted"
        >
          <Disclosure open={props.open} />
          <WhoCell
            text={
              props.t().source
                ? whoOf(props.t().taskId, props.t().source, props.t().from)
                : "手动添加"
            }
          />
          <Text class="flex-1 text-sm text-card-foreground line-clamp-1">
            {props.t().title}
          </Text>
          <If when={due()}>
            {(d) => (
              <Text
                class={`text-xs ${d().overdue ? "text-destructive" : "text-muted-foreground"}`}
              >
                {d().text}
              </Text>
            )}
          </If>
          <If when={remind()}>
            {(r) => (
              <Text
                testID={`todo-remind-${id}`}
                class={`text-xs ${r().hit ? "text-destructive" : "text-muted-foreground"}`}
              >
                {r().text}
              </Text>
            )}
          </If>
          <If when={props.t().release}>
            {(r) => (
              <Text
                testID={`todo-release-${id}`}
                class={`text-xs ${releaseLabel(r()).bad ? "text-destructive" : "text-muted-foreground"}`}
              >
                {releaseLabel(r()).text}
              </Text>
            )}
          </If>
          <WorkIcon
            work={() => props.t().work}
            testID={`todo-state-${props.t().id}`}
          />
        </Button>
        <If when={props.quickDone}>
          <Button
            testID={`todo-quick-done-${id}`}
            disabled={busy()}
            onPress={() => void done(null)}
            class="mr-4 rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40"
          >
            <Text class="text-xs text-foreground">确认完成</Text>
          </Button>
        </If>
      </View>
      <If when={confirmDone() && pendingRemind()}>
        {(at) => (
          <View
            testID={`todo-done-confirm-${id}`}
            class="mx-4 mb-2.5 ml-10 flex-row items-center gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2"
          >
            <Text class="flex-1 text-xs text-foreground">
              {`这条还有 ${formatRemind(at()).text} 的提醒，标记完成会一起取消。`}
            </Text>
            <Button
              testID={`todo-done-confirm-yes-${id}`}
              disabled={busy()}
              onPress={() => void done(confirmDone()!.text)}
              class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40"
            >
              <Text class="text-xs text-foreground">仍然完成</Text>
            </Button>
            <Button
              testID={`todo-done-confirm-no-${id}`}
              disabled={busy()}
              onPress={() => confirmDone.set(null)}
              class="rounded-md bg-primary px-2 py-0.5 active:opacity-70 disabled:opacity-40"
            >
              <Text class="text-xs text-primary-foreground">保留提醒</Text>
            </Button>
          </View>
        )}
      </If>
      <If when={props.open}>
        <View class="gap-3 px-4 pb-4 pl-10">
          <If when={props.t().detail}>
            {(d) => (
              <TextView
                testID={`todo-detail-${id}`}
                markdown={linkifyMarkdown(d())}
                selectable
                links="open"
                classes={DETAIL_CLASSES}
              />
            )}
          </If>
          <If when={props.t().release}>
            {(r) => (
              <Text
                testID={`todo-release-detail-${id}`}
                class="text-xs text-muted-foreground"
              >
                {`release 上线进度（2 分钟查一次；${r().needUs ? "待办提到了美国，香港和美国都上线后" : "香港上线后"}自动确认完成）：${releaseDetail(r())}`}
              </Text>
            )}
          </If>
          <View class="flex-row items-center gap-4">
            <If when={props.t().link}>
              {(link) => (
                <Button
                  onPress={() => void openUrl(link())}
                  class="self-start active:opacity-60"
                >
                  <Text class="text-xs text-primary">原消息</Text>
                </Button>
              )}
            </If>
            {/* 待办就在原对话里接着做的：「查看过程」就是原对话，不再重复一个入口 */}
            <If
              when={
                props.t().taskId !== props.t().work?.taskId
                  ? props.t().taskId
                  : null
              }
            >
              {(tid) => (
                <Button
                  testID={`todo-origin-${id}`}
                  onPress={() => go({ name: "task", id: tid() })}
                  class="self-start active:opacity-60"
                >
                  <Text class="text-xs text-primary">打开原对话</Text>
                </Button>
              )}
            </If>
          </View>
          <If when={props.t().work}>
            {(w) => (
              <View class="gap-1.5 rounded-md border border-border bg-background p-3">
                <View class="flex-row items-center gap-2">
                  <Text class="flex-1 text-xs font-semibold text-foreground">{`它的执行结果 · ${STATUS_TEXT[w().status]}`}</Text>
                  <Button
                    testID={`todo-work-${id}`}
                    onPress={() => go({ name: "task", id: w().taskId })}
                    class="active:opacity-60"
                  >
                    <Text class="text-xs text-primary">查看过程</Text>
                  </Button>
                </View>
                <If
                  when={w().result ?? (w().error ? null : w().summary)}
                  else={
                    <Text
                      class={`text-sm ${w().error ? "text-destructive" : "text-muted-foreground"}`}
                    >
                      {w().error ??
                        (working() ? "正在做，做完会把结果写在这里。" : "")}
                    </Text>
                  }
                >
                  {(md) => (
                    <MarkdownBlock text={md} testID={`todo-result-${id}`} />
                  )}
                </If>
              </View>
            )}
          </If>
          <DropZone a={files} class="gap-2 rounded-md">
            <WorktreePicker
              c={where}
              testID={`todo-worktree-${id}`}
              branchTestID={`todo-branch-${id}`}
              disabled={busy() || working()}
              onSubmit={() => void run()}
            />
            <View class="flex-row items-center gap-2">
              <Input
                testID={`todo-instruction-${id}`}
                value={instruction()}
                onChange={({ value }) => instruction.set(value)}
                onSubmit={() => void run()}
                onPaste={(e) => void files.paste(e)}
                placeholder={
                  props.t().work
                    ? "补充说明，让它接着做（可选）"
                    : "补充说明（可选），比如只录 1 遍"
                }
                class="flex-1 rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
              />
              <Button
                testID={`todo-run-${id}`}
                disabled={busy() || working() || files.busy() || !where.ready()}
                onPress={() => void run()}
                class="rounded-md bg-primary px-3 py-1.5 active:opacity-70 disabled:opacity-40"
              >
                <Text class="text-sm text-primary-foreground">
                  {working()
                    ? "它在做…"
                    : props.t().work
                      ? "让它接着做"
                      : "让它去做"}
                </Text>
              </Button>
            </View>
            <AttachmentList a={files} testID={`todo-files-${id}`} />
          </DropZone>
          <View class="flex-row items-center gap-2">
            <Text class="text-xs text-muted-foreground">定时提醒</Text>
            <RemindPicker
              value={remindDraft()}
              onChange={(v) => remindDraft.set(v)}
              testID={`todo-remind-at-${id}`}
              disabled={busy()}
              placeholder="不提醒"
            />
            <If when={remindChanged() && remindDraft()}>
              <Button
                testID={`todo-remind-save-${id}`}
                disabled={busy()}
                onPress={() => void setRemind(remindDraft())}
                class="rounded-md bg-primary px-3 py-1.5 active:opacity-70 disabled:opacity-40"
              >
                <Text class="text-sm text-primary-foreground">保存</Text>
              </Button>
            </If>
            <If when={props.t().remindAt}>
              <Button
                testID={`todo-remind-clear-${id}`}
                disabled={busy()}
                onPress={() => void setRemind(null)}
                class="rounded-md px-2 py-1.5 active:bg-muted disabled:opacity-40"
              >
                <Text class="text-sm text-muted-foreground">取消提醒</Text>
              </Button>
            </If>
          </View>
          <View class="flex-row items-center gap-2">
            <Button
              testID={`todo-done-${id}`}
              disabled={busy()}
              onPress={() => void done(null)}
              class="rounded-md bg-control px-3 py-1.5 active:opacity-70 disabled:opacity-40"
            >
              <Text class="text-sm text-foreground">标记完成</Text>
            </Button>
            <If when={props.t().replyTarget && !replying()}>
              <Button
                testID={`todo-reply-${id}`}
                onPress={() => replying.set(true)}
                class="rounded-md bg-control px-3 py-1.5 active:opacity-70"
              >
                <Text class="text-sm text-foreground">完成并回复对方</Text>
              </Button>
            </If>
          </View>
          <If when={replying()}>
            <View class="flex-row items-center gap-2">
              <Input
                testID={`todo-reply-text-${id}`}
                value={reply()}
                onChange={({ value }) => reply.set(value)}
                onSubmit={() => void done(reply().trim() || null)}
                class="flex-1 rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
              />
              <Button
                testID={`todo-reply-send-${id}`}
                disabled={busy() || !reply().trim()}
                onPress={() => void done(reply().trim())}
                class="rounded-md bg-primary px-3 py-1.5 active:opacity-70 disabled:opacity-40"
              >
                <Text class="text-sm text-primary-foreground">发送并完成</Text>
              </Button>
              <Button
                onPress={() => replying.set(false)}
                class="rounded-md px-2 py-1.5 active:bg-muted"
              >
                <Text class="text-sm text-muted-foreground">取消</Text>
              </Button>
            </View>
          </If>
          <If when={error()}>
            {(e) => <Text class="text-xs text-destructive">{e()}</Text>}
          </If>
        </View>
      </If>
    </View>
  );
}

/** Slack 剧本的提示词里对方发的原话：首行「谁在哪给我发了一条 Slack 消息」之后、「线程里之前的内容」之前 */
function slackText(prompt: string): string {
  const lines = prompt.split("\n");
  const end = lines.findIndex(
    (l, i) => i > 0 && /^(线程里之前的内容|你代表我)/.test(l.trim()),
  );
  const body = lines
    .slice(1, end < 0 ? undefined : end)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ");
  return body || promptTitle(prompt);
}

/** 多久以前 / 还要多久：不到一分钟按秒算 */
function span(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} 秒` : `${Math.floor(s / 60)} 分钟`;
}

/** 行里显示的秒级计时：每 5 秒走一格，行没了就停 */
function ticker() {
  const now = signal(Date.now());
  const id = setInterval(() => now.set(Date.now()), 5000);
  cleanup(() => clearInterval(id));
  return now;
}

/** 刚收到、还没开始处理的 Slack 消息：在等对方说完，或同一会话上一条还没处理完 */
function InboxRow(props: { i: () => SlackInboxItem }) {
  const now = ticker();
  const status = () => {
    const i = props.i();
    if (!i.startsAt) return "等上一条处理完";
    const left = new Date(i.startsAt).getTime() - now();
    return left > 0 ? `等对方说完，约 ${span(left)}后开始` : "马上开始";
  };
  return (
    <Button
      testID={`slack-inbox-${props.i().key}`}
      onPress={() => props.i().permalink && openUrl(props.i().permalink)}
      class="flex-row items-center gap-3 border-b border-border px-4 py-2.5 active:bg-muted"
    >
      <WhoCell
        text={props.i().isDm ? props.i().from : `#${props.i().channelName}`}
      />
      <View class="flex-1 gap-0.5">
        <Text class="text-sm text-card-foreground line-clamp-1">
          {props.i().text}
        </Text>
        <Text class="text-xs text-muted-foreground line-clamp-1">
          {[
            `${formatTime(props.i().receivedAt)} 收到`,
            props.i().count > 1 ? `${props.i().count} 条` : null,
            props.i().isDm ? null : props.i().from,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </View>
      <Text
        testID={`slack-inbox-status-${props.i().key}`}
        class="text-xs text-muted-foreground"
      >
        {status()}
      </Text>
      <View class="h-5 w-5 shrink-0 items-center justify-center">
        <View class="h-3.5 w-3.5 rounded-full border-[1.5px] border-muted-foreground/40" />
      </View>
    </Button>
  );
}

/** 正在处理的 Slack 消息：排队中 / 处理中，跑了多久；点开看过程 */
function WorkingRow(props: { t: () => Task }) {
  const now = ticker();
  const status = () => {
    const t = props.t();
    if (t.status === "queued") return "排队中";
    if (shownStatus(t) === "waiting_decision") return "等你决定";
    return t.startedAt
      ? `处理中 · ${span(now() - new Date(t.startedAt).getTime())}`
      : "处理中";
  };
  return (
    <Button
      testID={`slack-working-${props.t().id}`}
      onPress={() => go({ name: "task", id: props.t().id })}
      class="flex-row items-center gap-3 border-b border-border px-4 py-2.5 active:bg-muted"
    >
      <WhoCell text={conversationOf(props.t()).label.replace(" · 私信", "")} />
      <View class="flex-1 gap-0.5">
        <Text class="text-sm text-card-foreground line-clamp-1">
          {slackText(props.t().prompt)}
        </Text>
        <Text class="text-xs text-muted-foreground line-clamp-1">
          {[
            `${formatTime(props.t().createdAt)} 收到`,
            props.t().workspace ? workspaceLabel(props.t().workspace!) : null,
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </View>
      <Text
        testID={`slack-working-status-${props.t().id}`}
        class="text-xs text-muted-foreground"
      >
        {status()}
      </Text>
      <View class="h-5 w-5 shrink-0 items-center justify-center">
        <If
          when={shownStatus(props.t()) === "running"}
          else={
            <If
              when={shownStatus(props.t()) === "waiting_decision"}
              else={
                <View class="h-3.5 w-3.5 rounded-full border-[1.5px] border-muted-foreground/40" />
              }
            >
              <Icon
                name="triangle-alert"
                color="warning"
                size={14}
                strokeWidth={2.5}
              />
            </If>
          }
        >
          <Spinner />
        </If>
      </View>
    </Button>
  );
}

/** 做完了等你确认的任务：点开看它做了什么，点「确认完成」才进「已完成」 */
function ReviewRow(props: {
  t: () => Task;
  busy: boolean;
  onReview: () => void;
}) {
  return (
    <View class="flex-row items-center gap-3 border-b border-border pr-4">
      <Button
        testID={`review-task-${props.t().id}`}
        onPress={() => go({ name: "task", id: props.t().id })}
        class="flex-1 flex-row items-center gap-3 py-2.5 pl-4 active:bg-muted"
      >
        <Text class="w-20 text-xs text-muted-foreground">
          {formatTime(props.t().finishedAt ?? props.t().createdAt)}
        </Text>
        <View class="flex-1 gap-0.5">
          <Text class="text-sm text-card-foreground line-clamp-1">
            {promptTitle(props.t().prompt)}
          </Text>
          <Text class="text-xs text-muted-foreground line-clamp-1">
            {[
              conversationOf(props.t()).label,
              props.t().workspace ? workspaceLabel(props.t().workspace!) : null,
              props.t().summary,
            ]
              .filter(Boolean)
              .join(" · ")}
          </Text>
        </View>
      </Button>
      <Button
        testID={`review-done-${props.t().id}`}
        disabled={props.busy}
        onPress={props.onReview}
        class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40"
      >
        <Text class="text-xs text-card-foreground">确认完成</Text>
      </Button>
    </View>
  );
}

/** 在等别人回话的任务：等谁、等什么，点开看过程；等太久的标出等了多久、提醒去催；对方已经回了或不用等了就点「完成」 */
/**
 * 一件事堆了好几条待办：收起时只一行（这件事 + 最新的下一步），
 * 展开后最新那条照常可操作，更早的折在下面，可以一键标完成。
 */
function TodoGroupRow(props: {
  g: () => TodoGroup;
  open: boolean;
  onToggle: () => void;
  quickDone?: boolean;
}) {
  const key = props.g().key;
  const showOld = signal(false);
  const openLatest = signal(true);
  const clearing = signal(false);
  const error = signal<string | null>(null);
  const older = () => props.g().todos.slice(0, -1).reverse();
  /** 组头显示组里最近一个还没到的提醒（到点的已经拎到「到点提醒」了） */
  const groupRemind = () =>
    props
      .g()
      .todos.map((t) => t.remindAt)
      .filter((at): at is string => !!at)
      .sort()[0] ?? null;
  const who = () => {
    const t = props.g().todos.find((x) => x.from) ?? props.g().latest;
    return t.source ? whoOf(t.taskId, t.source, t.from) : "手动添加";
  };
  const work = () =>
    props.g().todos.find(isRunning)?.work ?? props.g().latest.work;
  const clearOld = async () => {
    if (clearing()) return;
    clearing.set(true);
    error.set(null);
    const ids = older().map((t) => t.id);
    const results = await Promise.allSettled(
      ids.map((id) => getApi().completeTodo(id, null)),
    );
    results.forEach((r, i) => {
      if (r.status === "fulfilled") dropTodo(ids[i]);
    });
    const failed = results.find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    if (failed) error.set(errText(failed.reason));
    clearing.set(false);
  };
  return (
    <View class={`border-b border-border ${props.open ? "bg-muted/40" : ""}`}>
      <Button
        testID={`todo-group-${key}`}
        onPress={props.onToggle}
        class="flex-row items-center gap-3 px-4 py-2.5 active:bg-muted"
      >
        <Disclosure open={props.open} />
        <WhoCell text={who()} />
        <View class="flex-1 flex-row items-center gap-2">
          <Text class="shrink text-sm text-card-foreground line-clamp-1">
            {props.g().title}
          </Text>
          <Text class="flex-1 text-xs text-muted-foreground line-clamp-1">
            {`下一步：${plainTodoTitle(props.g().latest.title)}`}
          </Text>
        </View>
        <If when={groupRemind()}>
          {(at) => (
            <Text
              testID={`todo-group-remind-${key}`}
              class="text-xs text-muted-foreground"
            >
              {`${formatRemind(at()).text} 提醒`}
            </Text>
          )}
        </If>
        <Text
          testID={`todo-group-count-${key}`}
          class="text-xs text-muted-foreground"
        >
          {`${props.g().todos.length} 条`}
        </Text>
        <WorkIcon work={work} testID={`todo-group-state-${key}`} />
      </Button>
      <If when={props.open}>
        <View class="pb-2 pl-6">
          <TodoRow
            t={() => props.g().latest}
            quickDone={props.quickDone}
            open={openLatest()}
            onToggle={() => openLatest.update((v) => !v)}
          />
          <View class="flex-row items-center gap-3 px-4 pt-2">
            <Button
              testID={`todo-group-older-${key}`}
              onPress={() => showOld.update((v) => !v)}
              class="flex-row items-center gap-1.5 active:opacity-60"
            >
              <Disclosure open={showOld()} />
              <Text class="text-xs text-muted-foreground">{`更早的 ${older().length} 条`}</Text>
            </Button>
            <Button
              testID={`todo-group-clear-${key}`}
              disabled={clearing()}
              onPress={() => void clearOld()}
              tooltip={
                <Tooltip class="rounded-md border border-border bg-popover px-2 py-1 shadow-md">
                  <Text class="text-xs text-popover-foreground">
                    这件事只留最新这条，更早的都标成完成
                  </Text>
                </Tooltip>
              }
              class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40"
            >
              <Text class="text-xs text-foreground">只留最新一条</Text>
            </Button>
            <If when={error()}>
              {(e) => (
                <Text class="text-xs text-destructive line-clamp-1">{`标记失败：${e()}`}</Text>
              )}
            </If>
          </View>
          <If when={showOld()}>
            <View class="pt-1">
              <Each of={older()} key={(t) => t.id}>
                {(t) => <OlderTodoRow t={t} />}
              </Each>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}

/** 组里更早的一条：只读一行，点开看说明 */
function OlderTodoRow(props: { t: () => Todo }) {
  const open = signal(false);
  return (
    <View class="px-4 py-1.5">
      <Button
        testID={`todo-older-${props.t().id}`}
        onPress={() => open.update((v) => !v)}
        class="flex-row items-center gap-2 active:opacity-60"
      >
        <Disclosure open={open()} />
        <Text class="flex-1 text-xs text-muted-foreground line-clamp-1">
          {plainTodoTitle(props.t().title)}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {formatTime(props.t().createdAt)}
        </Text>
      </Button>
      <If when={open() && props.t().detail}>
        <View class="pl-5 pt-1">
          <TextView
            markdown={linkifyMarkdown(props.t().detail ?? "")}
            selectable
            links="open"
            classes={DETAIL_CLASSES}
          />
        </View>
      </If>
    </View>
  );
}

/** 等待卡片副标题：是被谁的哪条消息叫醒后停下来等的，就显示那条消息；否则显示会话和任务标题 */
const waitingSubtitle = (t: Task): string =>
  t.wokenBy
    ? `${t.wokenBy.from} ${formatTime(t.wokenBy.at)} 发来：${t.wokenBy.text}`
    : [conversationOf(t).label, promptTitle(t.prompt)]
        .filter(Boolean)
        .join(" · ");

interface RowCtx {
  openTodo: () => string | null;
  openDecision: () => string | null;
  toggleTodo: (id: string) => void;
  toggleDecision: (id: string) => void;
  /** 确认完成：从「待你处理」挪进「已完成」 */
  reviewing: () => boolean;
  review: (ids: string[]) => void;
}

/** 事项里的一项，用原来那种行展示（操作都在）；种类在挂载时定，内容跟着 accessor 走 */
function ItemRow(props: { i: () => ThingItem; ctx: RowCtx }) {
  const c = props.ctx;
  const as = <K extends ThingItem["kind"]>(_k: K) =>
    props.i() as Extract<ThingItem, { kind: K }>;
  switch (props.i().kind) {
    case "decision": {
      const d = () => as("decision").d;
      return (
        <DecisionRow
          d={d}
          open={c.openDecision() === d().id}
          onToggle={() => c.toggleDecision(d().id)}
        />
      );
    }
    case "following": {
      const d = () => as("following").d;
      return (
        <FollowingRow
          d={d}
          open={c.openDecision() === d().id}
          onToggle={() => c.toggleDecision(d().id)}
        />
      );
    }
    case "confirm":
      return <ConfirmRow t={() => as("confirm").t} />;
    case "review":
      return (
        <ReviewRow
          t={() => as("review").t}
          busy={c.reviewing()}
          onReview={() => c.review([as("review").t.id])}
        />
      );
    case "working":
      return <WorkingRow t={() => as("working").t} />;
    case "waiting":
      return <WaitingRow g={() => as("waiting").ts} />;
    case "inbox":
      return <InboxRow i={() => as("inbox").i} />;
    case "todo": {
      const g = () => as("todo").g;
      return (
        <If
          when={g().todos.length > 1}
          else={
            <TodoRow
              t={() => g().latest}
              quickDone={todosAllDone(g())}
              open={c.openTodo() === g().latest.id}
              onToggle={() => c.toggleTodo(g().latest.id)}
            />
          }
        >
          <TodoGroupRow
            g={g}
            quickDone={todosAllDone(g())}
            open={c.openTodo() === g().key}
            onToggle={() => c.toggleTodo(g().key)}
          />
        </If>
      );
    }
  }
}

/** 这一项要你做的一句话（事项行第二段） */
export const askOf = (i: ThingItem): string => {
  switch (i.kind) {
    case "decision":
      return `要你回话：${i.d.question}`;
    case "confirm":
      return `要你确认：${toolLabel(i.t.pendingConfirm!.tool)}`;
    case "review":
      return `做完了：${i.t.summary ?? "看一眼结果"}`;
    case "todo":
      if (todosAllDone(i.g))
        return `做完了等你确认：${plainTodoTitle(i.g.latest.title)}`;
      return itemInProgress(i)
        ? `它在做：${plainTodoTitle((i.g.todos.filter(isRunning).at(-1) ?? i.g.latest).title)}`
        : `要你动手：${plainTodoTitle((todoToDo(i.g) ?? i.g.latest).title)}`;
    case "following":
      return "它在按你的指示继续";
    case "working":
      return "它在处理";
    case "waiting":
      return `等 ${i.ts[i.ts.length - 1].waitingFor ?? "别人回复"}`;
    case "inbox":
      return "Slack 新消息，等着处理";
  }
};

/** 这一项自己的标题（事项没有需求名可用时拿第一项的） */
const itemTitle = (i: ThingItem): string => {
  switch (i.kind) {
    case "decision":
      return promptTitle(tasks().get(i.d.taskId)?.prompt ?? i.d.question);
    case "following":
      return promptTitle(tasks().get(workerOf(i.d))?.prompt ?? i.d.question);
    case "todo":
      return i.g.title;
    case "inbox":
      return i.i.text;
    case "waiting":
      return promptTitle(i.ts[0].prompt);
    default:
      return promptTitle(i.t.prompt);
  }
};

const itemWho = (i: ThingItem): string => {
  switch (i.kind) {
    case "decision":
      return whoOf(i.d.taskId, i.d.source, i.d.from);
    case "following":
      return whoOf(workerOf(i.d), i.d.source, i.d.from);
    case "todo": {
      const t = i.g.todos.find((x) => x.from) ?? i.g.latest;
      return t.source ? whoOf(t.taskId, t.source, t.from) : "手动添加";
    }
    case "inbox":
      return i.i.isDm ? i.i.from : `#${i.i.channelName}`;
    case "waiting":
      return whoOf(i.ts[0].id, i.ts[0].source);
    default:
      return whoOf(i.t.id, i.t.source);
  }
};

/** 这件事属于哪个需求；认不出就是 null */
const thingStory = (t: Thing): string | null =>
  t.meegleIds.find((id) => storyTitle(id) !== null) ?? null;

export const thingTitle = (t: Thing): string => {
  const story = thingStory(t);
  if (story) return storyTitle(story)!;
  const bug = t.meegleIds
    .map((id) => meegleItems().find((m) => m.id === id)?.title)
    .find(Boolean);
  if (bug) return bug;
  const todo = t.items.find((i) => i.kind === "todo");
  return itemTitle(todo ?? t.items[0]);
};

/** 事项的形状：项数或打头那一项变了就整行重挂（行里按挂载时的种类渲染） */
const thingShape = (t: Thing) =>
  `${t.key}|${t.items.map(itemKey).join(",")}`;

const waitedTooLongThing = (t: Thing) =>
  t.items.some((i) => i.kind === "waiting" && i.ts.some(waitedTooLong));

/** 折起来那一行：自动在处理的 Slack 消息几件、在等别人几件 */
const othersSummary = (list: Thing[]): string => {
  const waiting = list.filter((t) => t.need === "waiting").length;
  const working = list.length - waiting;
  return [
    working ? `在处理 Slack 消息 ${working} 件` : null,
    waiting ? `在等别人回复 ${waiting} 件` : null,
  ]
    .filter(Boolean)
    .join(" · ");
};

/**
 * 一件事：需求恒是一行（需求名 · 最急的那一句 · 截止 · 去需求），点开逐项列出，原来的操作都在；
 * 不属于需求的，只有一项就直接是那一项的行，好几项才收成一行
 */
function ThingRow(props: { t: () => Thing; ctx: RowCtx }) {
  const open = signal(false);
  const story = () => thingStory(props.t());
  /** 排期里今天该跟的 */
  const scheduled = () => todayStories().find((i) => i.id === story()) ?? null;
  /** Meegle 区没列的（已逾期、漏排期）把那一行并到这里，开始开发、AI 排期都还能点 */
  const mergedRow = () => {
    const i = scheduled();
    return i && !coversToday(i) ? i : null;
  };
  const due = () => {
    const d = scheduled()?.due;
    return d ? formatDue(d) : null;
  };
  /** 点「去需求」看哪条：主对话；全是 Slack 里派生的就看在跑的、等你的、最新的 */
  const main = () => {
    const id = story();
    if (!id) return null;
    const { main, open } = storyTasks(id);
    return (
      main ??
      open.find((t) => t.status === "running") ??
      open.find((t) => t.status.startsWith("waiting_")) ??
      open[0] ??
      null
    );
  };
  const toReview = () =>
    props.t().need === "review"
      ? props.t().items.flatMap((i) => (i.kind === "review" ? [i.t.id] : []))
      : [];
  return (
    <If
      when={props.t().items.length > 1 || story() !== null}
      else={<ItemRow i={() => props.t().items[0]} ctx={props.ctx} />}
    >
      <View
        class={`border-b border-border ${open() ? "bg-muted/40" : ""}`}
      >
        <View class="flex-row items-center">
        <Button
          testID={`thing-${props.t().key}`}
          onPress={() => {
            const next = !open();
            open.set(next);
            // 点开就把最急的那一项也展开，回话卡片、待办直接能操作，不用再点一下
            const first = props.t().items[0];
            if (!next) return;
            if (first.kind === "decision" && props.ctx.openDecision() !== first.d.id)
              props.ctx.toggleDecision(first.d.id);
            if (first.kind === "todo") {
              const id =
                first.g.todos.length > 1 ? first.g.key : first.g.latest.id;
              if (props.ctx.openTodo() !== id) props.ctx.toggleTodo(id);
            }
          }}
          class="flex-1 flex-row items-center gap-3 px-4 py-2.5 active:bg-muted"
        >
          <Disclosure open={open()} />
          <WhoCell text={itemWho(props.t().items[0])} />
          <View class="flex-1 flex-row items-center gap-2">
            <Text class="shrink text-sm text-card-foreground line-clamp-1">
              {thingTitle(props.t())}
            </Text>
            <Text
              class={`flex-1 text-xs line-clamp-1 ${needsYou(props.t().need) && props.t().need !== "review" ? "text-warning-text" : "text-muted-foreground"}`}
            >
              {askOf(props.t().items[0])}
            </Text>
          </View>
          <If when={itemInProgress(props.t().items[0])}>
            <Spinner />
          </If>
          <Text
            class={`text-xs ${due() ? "" : "hidden"} ${due()?.overdue ? "text-destructive" : "text-muted-foreground"}`}
          >
            {due()?.text ?? ""}
          </Text>
          <Text
            testID={`thing-count-${props.t().key}`}
            class={`text-xs text-muted-foreground ${props.t().items.length > 1 ? "" : "hidden"}`}
          >
            {`${props.t().items.length} 项`}
          </Text>
        </Button>
        <View class="flex-row items-center gap-2 pr-4">
          <If when={toReview().length > 0}>
            <Button
              testID={`thing-reviewed-${props.t().key}`}
              disabled={props.ctx.reviewing()}
              onPress={() => props.ctx.review(toReview())}
              class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40"
            >
              <Text class="text-xs text-card-foreground">确认完成</Text>
            </Button>
          </If>
          <If when={main()}>
            {(m) => (
              <Button
                testID={`thing-open-${story()}`}
                onPress={() => go({ name: "task", id: m().id })}
                class="active:opacity-60"
              >
                <Text class="text-xs text-primary">去需求</Text>
              </Button>
            )}
          </If>
        </View>
        </View>
        <If when={open()}>
          <View class="border-t border-border pl-6">
            <Each of={props.t().items} key={itemKey}>
              {(i) => <ItemRow i={i} ctx={props.ctx} />}
            </Each>
            <If when={mergedRow()}>{(i) => <MeegleRow i={i} />}</If>
          </View>
        </If>
      </View>
    </If>
  );
}

/** 在等别人回话：同一件事几个任务都在等时只占一行（显示最新那条），「完成」一起收掉 */
function WaitingRow(props: { g: () => Task[] }) {
  const t = () => props.g()[props.g().length - 1];
  const busy = signal(false);
  const error = signal<string | null>(null);
  const finish = async () => {
    busy.set(true);
    error.set(null);
    try {
      upsertTasks(
        await Promise.all(props.g().map((x) => getApi().finishWaiting(x.id))),
      );
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      busy.set(false);
    }
  };
  return (
    <View class="flex-row items-center gap-3 border-b border-border pr-4">
      <Button
        testID={`waiting-task-${t().id}`}
        onPress={() => go({ name: "task", id: t().id })}
        class="flex-1 flex-row items-center gap-3 py-2.5 pl-4 active:bg-muted"
      >
        <Text class="w-20 text-xs text-muted-foreground">
          {formatTime(waitingSince(t()))}
        </Text>
        <View class="flex-1 gap-0.5">
          <Text class="text-sm text-card-foreground line-clamp-1">
            {t().waitingFor
              ? `等 ${t().waitingFor}`
              : (t().summary ?? promptTitle(t().prompt))}
          </Text>
          <Text class="text-xs text-muted-foreground line-clamp-1">
            {waitingSubtitle(t())}
          </Text>
        </View>
        <If when={props.g().length > 1}>
          <Text
            testID={`waiting-count-${t().id}`}
            class="text-xs text-muted-foreground"
          >{`${props.g().length} 条`}</Text>
        </If>
        <If when={waitedTooLong(props.g()[0])}>
          <Text class="text-xs text-warning-text">{`等了 ${formatWaited(waitingSince(props.g()[0]), clock())}，要不要催一下`}</Text>
        </If>
      </Button>
      <If when={error()}>
        {(e) => (
          <Text class="text-xs text-destructive line-clamp-1">{e()}</Text>
        )}
      </If>
      <Button
        testID={`waiting-finish-${t().id}`}
        disabled={busy()}
        onPress={() => void finish()}
        class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40"
      >
        <Text class="text-xs text-card-foreground">完成</Text>
      </Button>
    </View>
  );
}

/** claude 在终端里弹了确认框等你：点开进对话，在确认卡上看清要做什么再允许或拒绝 */
function ConfirmRow(props: { t: () => Task }) {
  return (
    <Button
      testID={`confirm-task-${props.t().id}`}
      onPress={() => go({ name: "task", id: props.t().id })}
      class="flex-row items-center gap-3 border-b border-border py-2.5 px-4 active:bg-muted"
    >
      <Text class="w-20 text-xs text-muted-foreground">
        {formatTime(props.t().pendingConfirm!.at)}
      </Text>
      <View class="flex-1 gap-0.5">
        <Text class="text-sm text-warning-text line-clamp-1">{`等你确认：${toolLabel(props.t().pendingConfirm!.tool)}`}</Text>
        <Text class="text-xs text-muted-foreground line-clamp-1">
          {[
            promptTitle(props.t().prompt),
            props.t().pendingConfirm!.detail.replace(/\s+/g, " "),
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      </View>
      <Text class="text-xs text-primary">去确认</Text>
    </Button>
  );
}

/** 待你决定：一行一条，点开就地作答 */
function DecisionRow(props: {
  d: () => Decision;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <View class={`border-b border-border ${props.open ? "bg-muted/40" : ""}`}>
      <Button
        testID={`today-decision-${props.d().id}`}
        onPress={props.onToggle}
        class="flex-row items-center gap-3 px-4 py-2.5 active:bg-muted"
      >
        <Disclosure open={props.open} />
        <WhoCell
          text={whoOf(props.d().taskId, props.d().source, props.d().from)}
        />
        <Text class="flex-1 text-sm text-card-foreground line-clamp-1">
          {props.d().question}
        </Text>
        <Text class="text-xs text-muted-foreground">
          {formatTime(props.d().createdAt)}
        </Text>
      </Button>
      <If when={props.open}>
        <DecisionCard d={props.d} />
      </If>
    </View>
  );
}

/** 你已经交代了怎么做、它还在按指示继续的那条：一直留着，做完或又要你决定时才消失 */
function FollowingRow(props: {
  d: () => Decision;
  open: boolean;
  onToggle: () => void;
}) {
  const id = props.d().id;
  return (
    <View class={`border-b border-border ${props.open ? "bg-muted/40" : ""}`}>
      <Button
        testID={`today-following-${id}`}
        onPress={props.onToggle}
        class="flex-row items-center gap-3 px-4 py-2.5 active:bg-muted"
      >
        <Disclosure open={props.open} />
        <WhoCell
          text={whoOf(workerOf(props.d()), props.d().source, props.d().from)}
        />
        <Text class="flex-1 text-sm text-card-foreground line-clamp-1">
          {props.d().question}
        </Text>
        <Text class="text-xs text-primary">它在按你的指示继续…</Text>
        <Text class="text-xs text-muted-foreground">
          {formatTime(props.d().answeredAt ?? props.d().createdAt)}
        </Text>
      </Button>
      <If when={props.open}>
        <View class="gap-3 px-4 pb-4 pl-10">
          <If when={props.d().context}>
            {(c) => (
              <Text class="text-sm text-muted-foreground line-clamp-6">
                {c()}
              </Text>
            )}
          </If>
          <MarkdownBlock
            text={() => props.d().answer?.text ?? ""}
            testID={`following-instruction-${id}`}
            label="你给它的指示"
            class="rounded-md border border-border px-3 py-2"
          />
          <Button
            onPress={() => go({ name: "task", id: workerOf(props.d()) })}
            class="active:opacity-60"
          >
            <Text class="text-xs text-primary">任务详情</Text>
          </Button>
        </View>
      </If>
    </View>
  );
}

const RESPONSE_TEXT: Record<string, string> = {
  needsAction: "待回复",
  tentative: "暂定",
};

/** 一条日程：时间段 / 标题 / 地点或回复状态；点开进会议链接，没有就打开日历里的这条 */
function EventRow(props: { e: () => CalendarEvent; now: () => Date }) {
  const phase = computed(() => eventPhase(props.e(), props.now()));
  const meta = computed(() => {
    const e = props.e();
    const parts = [
      phase() === "ongoing" && !e.allDay ? "进行中" : "",
      e.response ? (RESPONSE_TEXT[e.response] ?? "") : "",
      e.location ?? "",
    ].filter(Boolean);
    return parts.join(" · ");
  });
  const url = () => props.e().meetUrl ?? props.e().htmlLink;
  return (
    <Button
      testID={`today-event-${props.e().id}`}
      disabled={!url()}
      onPress={() => {
        const u = url();
        if (u) void openUrl(u);
      }}
      class="flex-row items-center gap-3 border-b border-border px-4 py-2.5 active:bg-muted"
    >
      <Text
        class={`w-24 text-xs ${phase() === "ongoing" && !props.e().allDay ? "font-semibold text-primary" : "text-muted-foreground"}`}
      >
        {formatEventTime(props.e(), props.now())}
      </Text>
      <Text
        class={`flex-1 text-sm line-clamp-1 ${phase() === "ended" ? "text-muted-foreground" : "text-card-foreground"}`}
      >
        {props.e().title}
      </Text>
      <If when={meta()}>
        <Text class="max-w-48 text-xs text-muted-foreground line-clamp-1">
          {meta()}
        </Text>
      </If>
      <If when={props.e().meetUrl}>
        <Text class="text-xs text-primary">入会</Text>
      </If>
    </Button>
  );
}

const runningFirst = (list: Todo[]) => [
  ...list.filter(isRunning),
  ...list.filter((t) => !isRunning(t)),
];

/** 提醒已经到点的待办：单独拎到最上面高优先级展示，不进下面的分组（12/21 发布提醒折在分组里没人看见） */
const isRemindHit = (t: Todo) => !!t.remindAt && !!t.remindedAt;
export const dueReminders = computed(() =>
  todos()
    .filter(isRemindHit)
    .sort((a, b) => a.remindAt!.localeCompare(b.remindAt!)),
);
/** 日历里没有的会（临时拉的 Meet 等）：列在「今天的会议」里；日历里有的不重复，过了当天的不再展示 */
const meetingTodos = computed(() =>
  todayTodos().filter(
    (t) =>
      isMeetingTodo(t) &&
      !isRemindHit(t) &&
      (t.due ?? localStamp(new Date(t.createdAt)).slice(0, 10)) >= todayKey() &&
      !calendarEvents().some((e) => sameMeeting(t, e.meetUrl)),
  ),
);
/** 它已经做完、只等你确认的待办单独成组，不和还没动的混在一起 */
const reviewTodos = computed(() =>
  todayTodos().filter(
    (t) => t.work?.status === "done" && !isRemindHit(t),
  ),
);
const pendingTodos = computed(() =>
  runningFirst(
    todayTodos().filter(
      (t) =>
        t.work?.status !== "done" && !isRemindHit(t) && !isMeetingTodo(t),
    ),
  ),
);
/**
 * 同一件事（派活链 / 同一个 Meegle 需求）的待办折成一行，展开才看历史。
 * 一件事只出现在一处：组里还有要你动手的就整组写「要你动手」，全是它做完的才写「做完了等你确认」
 */
const todoGroups = computed(() =>
  groupTodos(
    [...pendingTodos(), ...reviewTodos()],
    (id) => tasks().get(id),
    (id) =>
      storyTitle(id) ??
      meegleItems().find((i) => i.id === id)?.title ??
      null,
  ),
);
/** 在等别人回话的任务按事项合并：同一个需求上几个任务都在等同一个人，只算一行 */
const waitingGroups = computed(() => groupTasks(waitingTasks()));
/**
 * 「待你处理」按事项列：同一件事的回话、确认、待办、在等的回复、正在跑的合成一件。
 * 要你回话 / 确认 / 动手的，和做完了等你确认的，排在列表里；你交代的、它正在做的单独一栏「它在做」；
 * 自动处理的 Slack 消息和在等别人的，折在下面一行
 */
const handleThings = computed(() =>
  groupThings(
    [
      ...decisions().map((d): ThingItem => ({ kind: "decision", d })),
      ...confirmTasks().map((t): ThingItem => ({ kind: "confirm", t })),
      ...todoGroups().map((g): ThingItem => ({ kind: "todo", g })),
      ...followingDecisions().map((d): ThingItem => ({ kind: "following", d })),
      ...slackWorking().map((t): ThingItem => ({ kind: "working", t })),
      ...waitingGroups().map((ts): ThingItem => ({ kind: "waiting", ts })),
      ...slackInbox().map((i): ThingItem => ({ kind: "inbox", i })),
      ...reviewTasks().map((t): ThingItem => ({ kind: "review", t })),
    ],
    (id) => tasks().get(id),
  ),
);
export const yourThings = computed(() =>
  handleThings().filter((t) => needsYou(t.need)),
);
/** 还没做完、要你回话 / 确认 / 动手的 */
const urgentThings = computed(() =>
  yourThings().filter((t) => t.need !== "review"),
);
/** 你交代的、它正在做的：现在不用你动手，停下来才回到「待你处理」 */
const doingThings = computed(() =>
  handleThings().filter((t) => t.need === "following"),
);
/** 做完了、只差你确认的 */
const reviewThings = computed(() =>
  yourThings().filter((t) => t.need === "review"),
);
const runReviewIds = computed(() =>
  reviewThings().flatMap((t) =>
    t.items.flatMap((i) => (i.kind === "review" ? [i.t.id] : [])),
  ),
);
/** 今天要跟的 Meegle 需求（排期覆盖今天、已逾期未提测、漏排期）；缺陷在「Meegle 需求」页里分组批量处理 */
const todayStories = computed(() =>
  todayMeegle().filter((i) => i.kind !== "bug"),
);
/** 已经在「待你处理」「它在做」里占了一行的需求 */
const shownStories = computed(
  () => new Set([...yourThings(), ...doingThings()].map(thingStory)),
);
/** Meegle 区列哪些：排期覆盖今天的一律列出；已逾期、漏排期的，别的区里有了就不重复 */
const freeStories = computed(() =>
  todayStories().filter((i) => coversToday(i) || !shownStories().has(i.id)),
);
/** 自动处理的 Slack 消息、在等别人的：需求已经列在 Meegle 区的不重复 */
const otherThings = computed(() => {
  const listed = new Set(freeStories().map((i) => i.id));
  return handleThings().filter((t) => {
    const story = thingStory(t);
    return (
      !needsYou(t.need) &&
      t.need !== "following" &&
      !(story && listed.has(story))
    );
  });
});
/** 截止日已过（今天截止不算） */
const isOverdue = (i: MeegleItem) => !!i.due && i.due < todayKey();
const openBugCount = computed(
  () => meegleItems().filter((i) => i.kind === "bug").length,
);

/** 今日 TODO 的条数（侧边栏角标）：今天的会议 + 今天要跟的需求 + 要你处理的事项（含做完等你确认的、出错的；它在做、在等别人的不算） */
export const todayCount = computed(() => {
  const counted = new Set(yourThings().map(thingStory));
  return (
    dueReminders().length +
    activeEvents().length +
    meetingTodos().length +
    // 别的区里也有的只算一次
    freeStories().filter((i) => !counted.has(i.id)).length +
    yourThings().length +
    todayAttention().length
  );
});

/** 今日 TODO 里的一组需求：排期覆盖今天（今天要做）的直接列出，已逾期的默认折叠，点开才看 */
function TodayStoryGroup(props: {
  g: () => (typeof STORY_GROUPS)[number] & {
    items: MeegleItem[];
    overdue: MeegleItem[];
  };
}) {
  const showOverdue = signal(false);
  return (
    <View testID={`today-meegle-group-${props.g().kind}`}>
      <MeegleGroupHeader
        title={props.g().title}
        dot={props.g().dot}
        count={props.g().items.length + props.g().overdue.length}
      />
      <Each of={props.g().items} key={(i) => `${i.kind}:${i.id}`}>
        {(i) => <MeegleRow i={i} />}
      </Each>
      <If when={props.g().overdue.length > 0}>
        <Button
          testID={`today-meegle-overdue-${props.g().kind}`}
          onPress={() => showOverdue.update((v) => !v)}
          class="flex-row items-center gap-3 border-b border-border px-4 py-2 active:bg-muted"
        >
          <Disclosure open={showOverdue()} />
          <Text class="text-xs text-destructive">{`已逾期 ${props.g().overdue.length} 项`}</Text>
        </Button>
        <If when={showOverdue()}>
          <Each of={props.g().overdue} key={(i) => `${i.kind}:${i.id}`}>
            {(i) => <MeegleRow i={i} />}
          </Each>
        </If>
      </If>
    </View>
  );
}

export function TodayView() {
  const attention = computed(() => todayAttention());
  const openTodo = signal<string | null>(null);
  const openDecision = signal<string | null>(null);
  const showLater = signal(false);
  const showOthers = signal(false);
  const storyGroups = computed(() =>
    STORY_GROUPS.map((g) => ({
      ...g,
      items: freeStories().filter((i) => i.kind === g.kind && !isOverdue(i)),
      overdue: freeStories().filter((i) => i.kind === g.kind && isOverdue(i)),
    })).filter((g) => g.items.length + g.overdue.length > 0),
  );
  /** 日历没接上时说一声，免得以为会议分区丢了；老版本 agentd 没有这个字段 */
  const calendarHint = computed(() => {
    const c = state()?.calendar;
    if (!c || c.status === "ok") return null;
    if (c.status === "error")
      return {
        text: `今天的会议读取失败：${c.detail ?? ""}`,
        tone: "text-destructive",
      };
    return {
      text: `今天的会议未接入${c.detail ? `：${c.detail}` : ""}`,
      tone: "text-muted-foreground",
    };
  });
  /** 「出错或中断」的勾选：只算还在列表里的，删掉或自己了结的自动出局 */
  const selected = signal<Set<number>>(new Set());
  const picked = computed(() =>
    attention()
      .filter((a) => selected().has(a.id))
      .map((a) => a.id),
  );
  const allPicked = computed(
    () => attention().length > 0 && picked().length === attention().length,
  );
  const dismissing = signal(false);
  const dismissError = signal<string | null>(null);
  const dismiss = async (ids: number[]) => {
    if (dismissing() || ids.length === 0) return;
    dismissing.set(true);
    dismissError.set(null);
    try {
      mergeActivity(await getApi().dismissActivity(ids));
      selected.update(
        (cur) => new Set([...cur].filter((id) => !ids.includes(id))),
      );
    } catch (e) {
      dismissError.set(errText(e));
    } finally {
      dismissing.set(false);
    }
  };
  const retrying = signal(false);
  const retryError = signal<string | null>(null);
  /** 重新运行：每个任务只跑一次（同一任务可能有好几条失败流水），跑起来后自动从这一栏出局 */
  const retry = async (ids: number[]) => {
    const taskIds = [
      ...new Set(
        attention()
          .filter((a) => ids.includes(a.id) && retryable(a.taskId))
          .map((a) => a.taskId!),
      ),
    ];
    if (retrying() || taskIds.length === 0) return;
    retrying.set(true);
    retryError.set(null);
    const results = await Promise.allSettled(
      taskIds.map((id) => getApi().retryTask(id)),
    );
    upsertTasks(
      results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])),
    );
    const failed = results.find(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    if (failed) retryError.set(errText(failed.reason));
    selected.update(
      (cur) => new Set([...cur].filter((id) => !ids.includes(id))),
    );
    retrying.set(false);
  };
  const reviewing = signal(false);
  const reviewError = signal<string | null>(null);
  /** 确认完成：从「待你处理」挪进「已完成」 */
  const review = async (ids: string[]) => {
    if (reviewing() || ids.length === 0) return;
    reviewing.set(true);
    reviewError.set(null);
    try {
      upsertTasks(await getApi().reviewTasks(ids));
    } catch (e) {
      reviewError.set(errText(e));
    } finally {
      reviewing.set(false);
    }
  };
  const pickedRetryable = computed(() =>
    attention()
      .filter((a) => selected().has(a.id) && retryable(a.taskId))
      .map((a) => a.id),
  );
  const laterSorted = computed(() => runningFirst(laterTodos()));
  const toggleTodo = (id: string) =>
    openTodo.set(openTodo() === id ? null : id);
  const toggleDecision = (id: string) =>
    openDecision.set(openDecision() === id ? null : id);
  const rowCtx: RowCtx = {
    openTodo,
    openDecision,
    toggleTodo,
    toggleDecision,
    reviewing,
    review: (ids) => void review(ids),
  };
  return (
    <Scroll class="flex-1">
      <View class="gap-6 px-5 py-4">
        <If when={calendarHint()}>
          {(h) => (
            <Text testID="today-calendar-hint" class={`px-1 text-xs ${h().tone}`}>
              {h().text}
            </Text>
          )}
        </If>
        <WeeklyReportBar />
        <If when={todayCount() === 0}>
          <Text class="px-1 text-sm text-muted-foreground">
            今天没有要你处理的事。
          </Text>
        </If>
        <Section
          testID="today-reminders"
          title="到点提醒"
          count={dueReminders().length}
          dot="bg-destructive"
          hint="你设了提醒、已经到点的待办，处理完点「标记完成」"
        >
          <View>
            <Each of={dueReminders()} key={(t) => t.id}>
              {(t) => (
                <TodoRow
                  t={t}
                  open={openTodo() === t().id}
                  onToggle={() =>
                    openTodo.update((v) => (v === t().id ? null : t().id))
                  }
                />
              )}
            </Each>
          </View>
        </Section>
        <Section
          testID="today-events"
          title="今天的会议"
          count={activeEvents().length + meetingTodos().length}
          dot="bg-sky-500"
          hint="点一下入会"
        >
          <View>
            <Each of={activeEvents()} key={(e) => `${e.calendarId}:${e.id}`}>
              {(e) => <EventRow e={e} now={clock} />}
            </Each>
            <Each of={meetingTodos()} key={(t) => t.id}>
              {(t) => (
                <TodoRow
                  t={t}
                  open={openTodo() === t().id}
                  onToggle={() => toggleTodo(t().id)}
                />
              )}
            </Each>
          </View>
        </Section>
        <Section
          testID="today-meegle"
          title="Meegle 需求"
          count={freeStories().length}
          dot="bg-violet-500"
          hint="排期覆盖今天还没提测的、已逾期没提测的、还没排期的"
        >
          <View>
            <Each of={storyGroups()} key={(g) => g.kind}>
              {(g) => (
                <TodayStoryGroup g={g} />
              )}
            </Each>
          </View>
        </Section>
        <If when={openBugCount() > 0}>
          <Button
            testID="today-goto-bugs"
            onPress={() => go({ name: "meegle" })}
            class="self-start px-1 active:opacity-60"
          >
            <Text class="text-xs text-primary">{`你名下还有 ${openBugCount()} 个待修缺陷，去「Meegle 需求」里分组处理`}</Text>
          </Button>
        </If>
        <Section
          testID="today-handle"
          title="待你处理"
          count={yourThings().length + attention().length}
          dot="bg-warning"
          hint="一件事一行：要你回话、确认或动手的，出错或中断的，还有它做完了等你确认的。没有你点「确认完成」，做完的也一直留在这里"
        >
          <View>
            <Each of={urgentThings()} key={thingShape}>
              {(t) => <ThingRow t={t} ctx={rowCtx} />}
            </Each>
            <If when={attention().length > 0}>
              <View
                testID="today-attention-bar"
                class="flex-row items-center gap-3 border-b border-border bg-muted/40 px-4 py-1.5"
              >
                <Tick
                  testID="today-attention-check-all"
                  checked={allPicked()}
                  indeterminate={picked().length > 0 && !allPicked()}
                  label="全选"
                  onChange={(v) =>
                    selected.set(new Set(v ? attention().map((a) => a.id) : []))
                  }
                />
                <Text class="flex-1 text-xs text-muted-foreground">
                  {picked().length > 0
                    ? `已选 ${picked().length} 条`
                    : `出错或中断 ${attention().length}`}
                </Text>
                <If when={dismissError()}>
                  {(e) => (
                    <Text class="text-xs text-destructive line-clamp-1">{`删除失败：${e()}`}</Text>
                  )}
                </If>
                <If when={retryError()}>
                  {(e) => (
                    <Text class="text-xs text-destructive line-clamp-1">{`重新运行失败：${e()}`}</Text>
                  )}
                </If>
                <If when={pickedRetryable().length > 0}>
                  <Button
                    testID="today-attention-retry-picked"
                    disabled={retrying() || dismissing()}
                    onPress={() => void retry(pickedRetryable())}
                    class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40"
                  >
                    <Text class="text-xs text-foreground">{`重新运行所选 ${pickedRetryable().length}`}</Text>
                  </Button>
                </If>
                <If when={picked().length > 0}>
                  <Button
                    testID="today-attention-delete-picked"
                    disabled={dismissing()}
                    onPress={() => void dismiss(picked())}
                    class="rounded-md border border-destructive px-2 py-0.5 active:bg-muted disabled:opacity-40"
                  >
                    <Text class="text-xs text-destructive">{`删除所选 ${picked().length}`}</Text>
                  </Button>
                </If>
              </View>
            </If>
            <Each of={attention()} key={(a) => String(a.id)}>
              {(a) => (
                <AttentionRow
                  a={a}
                  selected={selected().has(a().id)}
                  busy={dismissing() || retrying()}
                  onSelect={(v) =>
                    selected.update((cur) => {
                      const next = new Set(cur);
                      if (v) next.add(a().id);
                      else next.delete(a().id);
                      return next;
                    })
                  }
                  onDelete={() => void dismiss([a().id])}
                  onRetry={() => void retry([a().id])}
                />
              )}
            </Each>
            <If when={reviewThings().length > 0}>
              <View class="flex-row items-center gap-3 border-b border-border bg-muted/40 px-4 py-1.5">
                <Text class="flex-1 text-xs text-muted-foreground">
                  {`做完了，等你确认 ${reviewThings().length}`}
                </Text>
                <If when={reviewError()}>
                  {(e) => (
                    <Text class="text-xs text-destructive line-clamp-1">{`标记失败：${e()}`}</Text>
                  )}
                </If>
                <If when={runReviewIds().length > 1}>
                  <Button
                    testID="today-review-all"
                    disabled={reviewing()}
                    onPress={() => void review(runReviewIds())}
                    class="rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40"
                  >
                    <Text class="text-xs text-foreground">全部确认完成</Text>
                  </Button>
                </If>
              </View>
            </If>
            <Each of={reviewThings()} key={thingShape}>
              {(t) => <ThingRow t={t} ctx={rowCtx} />}
            </Each>
          </View>
        </Section>
        <Section
          testID="today-doing"
          title="它在做"
          count={doingThings().length}
          dot="bg-primary"
          hint="你交代过、它正在做的，现在不用你动手；做完、或要你拿主意时回到「待你处理」"
        >
          <View>
            <Each of={doingThings()} key={thingShape}>
              {(t) => <ThingRow t={t} ctx={rowCtx} />}
            </Each>
          </View>
        </Section>
        <If when={otherThings().length > 0}>
          <View class="gap-1">
            <Button
              testID="today-others"
              onPress={() => showOthers.update((v) => !v)}
              class="self-start flex-row items-center gap-1.5 px-1 active:opacity-60"
            >
              <Disclosure open={showOthers()} />
              <Text class="text-xs text-muted-foreground">{`${othersSummary(otherThings())}`}</Text>
              <If when={otherThings().some(waitedTooLongThing)}>
                <Text class="text-xs text-warning-text">有等了超过半天的，要不要催一下</Text>
              </If>
            </Button>
            <If when={showOthers()}>
              <ListCard>
                <Each of={otherThings()} key={thingShape}>
                  {(t) => <ThingRow t={t} ctx={rowCtx} />}
                </Each>
              </ListCard>
            </If>
          </View>
        </If>
        <If when={laterTodos().length > 0}>
          <View class="gap-1">
            <Button
              testID="today-later"
              onPress={() => showLater.update((v) => !v)}
              class="self-start flex-row items-center gap-1.5 px-1 active:opacity-60"
            >
              <Disclosure open={showLater()} />
              <Text class="text-xs text-muted-foreground">{`以后才截止的待办 ${laterTodos().length} 项`}</Text>
            </Button>
            <If when={showLater()}>
              <ListCard>
                <Each of={laterSorted()} key={(t) => t.id}>
                  {(t) => (
                    <TodoRow
                      t={t}
                      open={openTodo() === t().id}
                      onToggle={() => toggleTodo(t().id)}
                    />
                  )}
                </Each>
              </ListCard>
            </If>
          </View>
        </If>
      </View>
    </Scroll>
  );
}
