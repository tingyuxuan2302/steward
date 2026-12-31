import { Scroll, Text, View, computed, effect, signal, untracked } from "nsh";
import { Button, Tooltip } from "nsh/base";
import { Menu } from "nsh/desktop";
import type { Task, TaskStatus, TerminalSession } from "../../../protocol/src/index";
import { getApi } from "../boot";
import { ActionButton } from "./ActionButton";
import { formatTime, promptTitle } from "../format";
import { Spinner } from "./Spinner";
import { Icon, type IconColor, type IconName } from "./Icon";
import { ShellTab, openShell, removeShell } from "./ShellPanes";
import { backTo, go } from "../nav";
import {
  branches,
  decisions,
  mainTaskOf,
  sidebarGroups,
  storyOf,
  storyTasks,
  terminalSessions,
  trackSidebar,
  upsertTasks,
  upsertTerminalSessions,
  type SidebarGroup,
} from "../store";
import { Toolbar } from "./Chrome";
import { GitPanelToggle } from "./ChangesView";

/** 状态图标：在跑绿点、排队灰点、等人黄点、完成勾、失败叉、取消横线 */
export function statusMark(status: TaskStatus): { icon: IconName; color: IconColor } {
  if (status === "running") return { icon: "dot", color: "success" };
  if (status === "queued") return { icon: "ring", color: "muted-foreground" };
  // 三种「停着」各用一个形状，别都是一样的橙点：待你决定 ⚠、待你跟进 👤（橙=轮到你），等别人回话 💬（灰=不用你管）
  if (status === "waiting_decision") return { icon: "triangle-alert", color: "warning" };
  if (status === "waiting_you") return { icon: "user", color: "warning" };
  if (status === "waiting_reply") return { icon: "message-circle", color: "muted-foreground" };
  if (status === "done") return { icon: "check", color: "success" };
  if (status === "failed") return { icon: "x", color: "destructive" };
  return { icon: "minus", color: "muted-foreground" };
}

const isWaiting = (s: TaskStatus) =>
  s === "waiting_reply" || s === "waiting_decision" || s === "waiting_you";

/**
 * 图标该显示的状态：终端弹了确认框、或已经发出待你决定的卡片，都算「等你决定」。
 * 卡片是这一轮中途发出来的，回合收尾前任务还是 running，照实转圈会让人以为它还在干活
 */
export function shownStatus(t: Task): TaskStatus {
  if (t.pendingConfirm) return "waiting_decision";
  // 只画在终端里的框（工具权限、MCP 表单）：同样卡着等你
  if (t.status === "running" && t.terminalDialog) return "waiting_decision";
  if (t.status === "running" && decisions().some((d) => d.taskId === t.id))
    return "waiting_decision";
  return t.status;
}

/** 一个 worktree 整体的状态：有在跑的算在跑，其次等你、排队，都没有就看最近那条 */
export function groupStatus(tasks: readonly Task[]): TaskStatus | null {
  // 终端里弹了确认框 / 发了待决定卡片：虽然还在运行，但它停着等你，按「等你决定」标出来，别转圈
  if (tasks.some((t) => shownStatus(t) === "waiting_decision")) return "waiting_decision";
  if (tasks.some((t) => t.status === "running")) return "running";
  const waiting = tasks.find((t) => isWaiting(t.status));
  if (waiting) return waiting.status;
  if (tasks.some((t) => t.status === "queued")) return "queued";
  return tasks[0]?.status ?? null;
}

/** 一个 worktree 在跑的任务都只是在等后台活回来（没有真在干活的）：图标换沙漏，不转圈 */
export function groupBackground(tasks: readonly Task[]): boolean {
  const running = tasks.filter((t) => t.status === "running");
  return running.length > 0 && running.every((t) => !!t.waitingBackground);
}

/** 每个 worktree 上次看的是哪条任务：从侧边栏点回来时接着看它（只在本次运行里记着） */
const lastViewed = signal<Map<string, string>>(new Map());
export const rememberViewed = (path: string, taskId: string) => {
  if (lastViewed().get(path) === taskId) return;
  lastViewed.update((m) => new Map(m).set(path, taskId));
};

/**
 * 点侧边栏的一行打开哪条：需求恒进它的主对话（从哪进来都是同一条）；
 * 没有需求号的 worktree 照旧：上次看的 → 在跑的 → 等你的 → 最新的
 */
export function pickTask(g: SidebarGroup): Task | null {
  const main = g.storyId ? mainTaskOf(g.storyId) : null;
  if (main && g.tasks.includes(main)) return main;
  const last = g.path ? lastViewed().get(g.path) : undefined;
  return (
    g.tasks.find((t) => t.id === last) ??
    g.tasks.find((t) => t.status === "running") ??
    g.tasks.find((t) => isWaiting(t.status)) ??
    g.tasks[0] ??
    null
  );
}

const removable = (t: Task) => t.status !== "queued" && t.status !== "running";

/** 状态图标：在跑的转圈（静止的点分不清是在跑还是卡住），其余是符号 */
export function StatusGlyph(props: {
  status: () => TaskStatus;
  /** 在跑但只是在等后台活（Monitor 监听、后台命令）回来：沙漏，不转圈 */
  background?: () => boolean;
  class?: string;
  testID?: string;
}) {
  const spinning = () => props.status() === "running" && !props.background?.();
  const mark = () =>
    props.status() === "running"
      ? { icon: "hourglass" as const, color: "success" as const }
      : statusMark(props.status());
  // 外层 View 常驻、If 放里面：If 直接挂在父行里切换分支时，nsh 96acc34 会把同行的标题冲掉（a kept row is gone）
  return (
    <View testID={spinning() ? undefined : props.testID} class={`items-center justify-center ${props.class ?? ""}`}>
      <If
        when={spinning()}
        else={<Icon name={mark().icon} color={mark().color} size={12} strokeWidth={2.5} />}
      >
        <Spinner
          testID={props.testID ? `${props.testID}-spin` : undefined}
          class="h-2.5 w-2.5 border-[1.5px] border-success/25 border-t-success"
        />
      </If>
    </View>
  );
}

/** 一个页签：状态 + 标题；了结了的悬停出现 ×，从侧边栏移除（任务和历史都还在） */
function TabItem(props: {
  t: () => Task;
  /** 需求的主对话：页签就叫「主对话」，不能关 */
  main: boolean;
  /** 不挂 worktree 也不挂需求的任务不在侧边栏里，没有「移除」一说 */
  removable: boolean;
  active: boolean;
  onClose: (t: Task) => Promise<void>;
  /** 点页签：切到这条（看着草稿时点当前这条，就是切回它，草稿页签留着） */
  onSelect: (t: Task) => void;
  closing: boolean;
}) {
  const title = () =>
    props.main ? "主对话" : promptTitle(props.t().prompt);
  return (
    <View
      class={`group flex-row items-center rounded-md ${
        props.active
          ? "bg-control"
          : "hover:bg-muted"
      }`}
    >
      <Button
        testID={`wt-tab-${props.t().id}`}
        accessibilityLabel={promptTitle(props.t().prompt)}
        tooltip={
          <Tooltip class="max-w-96 rounded-md border border-border bg-popover px-2 py-1 shadow-md">
            <Text class="text-xs text-popover-foreground">
              {promptTitle(props.t().prompt)}
            </Text>
          </Tooltip>
        }
        onPress={() => props.onSelect(props.t())}
        class="max-w-56 flex-row items-center gap-1.5 py-1.5 pl-3 pr-1"
      >
        <StatusGlyph
          status={() => shownStatus(props.t())}
          background={() => !!props.t().waitingBackground}
          testID={`wt-tab-status-${props.t().id}`}
        />
        {/* 不用 shrink：派完活跳过来的那一下可用宽度还没算出来，shrink 会把标题压成 0 宽、刷新才回来 */}
        <Text
          testID={`wt-tab-title-${props.t().id}`}
          class={`max-w-48 text-xs line-clamp-1 ${props.active ? "font-semibold text-foreground" : "text-muted-foreground"}`}
        >
          {title()}
        </Text>
      </Button>
      <If when={!props.main && props.removable && removable(props.t())} else={<View class="w-2" />}>
        <View class="w-6 items-center pr-1">
          <ActionButton icon
            testID={`wt-tab-close-${props.t().id}`}
            accessibilityLabel="从侧边栏移除"
            disabled={props.closing}
            onPress={() => props.onClose(props.t())}
            tooltip={
              <Tooltip class="rounded-md border border-border bg-popover px-2 py-1 shadow-md">
                <Text class="text-xs text-popover-foreground">
                  从侧边栏移除（任务和历史都还在）
                </Text>
              </Tooltip>
            }
            class={`h-5 w-5 items-center justify-center rounded hover:bg-muted disabled:opacity-40 ${props.active || props.closing ? "" : "hidden group-hover:flex"}`}
          >
            <Icon name="x" size={11} strokeWidth={2.5} />
          </ActionButton>
        </View>
      </If>
    </View>
  );
}

const byCreated = (a: TerminalSession, b: TerminalSession) => a.createdAt.localeCompare(b.createdAt);

/** 在这个 worktree 里开的终端，不管从哪条对话开的；还没有对话时开的不挂任务，也按目录算进来 */
export const shellsIn = (path: string): TerminalSession[] =>
  [...terminalSessions().values()].filter((s) => s.kind === "shell" && s.cwd === path).sort(byCreated);

/** 拉这个 worktree 的终端。terminalsIn 只给挂着任务的，不挂任务的在全局那份里 */
function loadShellsIn(path: string) {
  void getApi().terminalsIn(path).then(upsertTerminalSessions).catch(() => {});
  void getApi().terminals(null).then(upsertTerminalSessions).catch(() => {});
}

/** 页签栏末尾的「＋」：弹菜单不算在等，选了「新终端」才由 loading 转圈 */
function AddTabButton(props: { loading: boolean; onPress: () => void }) {
  return (
    <ActionButton icon
      testID="wt-tab-new"
      accessibilityLabel="新开对话或终端"
      loading={props.loading}
      onPress={async () => props.onPress()}
      tooltip={
        <Tooltip class="rounded-md border border-border bg-popover px-2 py-1 shadow-md">
          <Text class="text-xs text-popover-foreground">新开对话或终端</Text>
        </Tooltip>
      }
      class="items-center justify-center rounded-md px-2.5 py-1.5 hover:bg-muted"
    >
      <Icon name="plus" size={14} />
    </ActionButton>
  );
}

/** 还没有对话的 worktree 的页签栏：一个「新对话」，加上在这里开的终端 */
export function EmptyWorktreeTabs(props: {
  path: string;
  /** 正在看新对话（没在看终端、diff） */
  drafting: boolean;
  onDraftSelect: () => void;
  shell: string | null;
  onShellSelect: (id: string) => void;
}) {
  const error = signal<string | null>(null);
  const adding = signal(false);
  effect(() => {
    const p = props.path;
    untracked(() => loadShellsIn(p));
  });
  const addShell = () => {
    if (adding()) return;
    adding.set(true);
    error.set(null);
    openShell({ taskId: null, cwd: props.path })
      .then((id) => props.onShellSelect(id))
      .catch((e: Error) => error.set(e.message))
      .finally(() => adding.set(false));
  };
  const closeShell = async (id: string) => {
    error.set(null);
    await removeShell(id).catch((e: Error) => error.set(e.message));
  };
  return (
    <View testID="wt-tabs" class="gap-1">
      <Toolbar>
        <Scroll horizontal class="-mx-2 flex-1">
          <View class="flex-row items-center gap-1">
            <Button
              testID="wt-tab-draft"
              accessibilityLabel="新对话"
              selected={props.drafting}
              onPress={() => props.onDraftSelect()}
              class={`flex-row items-center rounded-md px-3 py-1.5 ${props.drafting ? "bg-control" : "hover:bg-muted"}`}
            >
              <Text class={`text-xs ${props.drafting ? "font-semibold text-foreground" : "text-muted-foreground"}`}>新对话</Text>
            </Button>
            <Each of={shellsIn(props.path)} key={(s) => s.id}>
              {(s) => (
                <ShellTab
                  s={s}
                  testID="wt-shell-"
                  closeTestID="wt-shell-close-"
                  active={props.shell === s().id}
                  onSelect={() => props.onShellSelect(s().id)}
                  onClose={() => closeShell(s().id)}
                />
              )}
            </Each>
            <AddTabButton loading={adding()} onPress={() => void Menu.popup([{ label: "新终端", onSelect: addShell }])} />
          </View>
        </Scroll>
        <GitPanelToggle path={props.path} />
      </Toolbar>
      <If when={error()}>
        {(e) => <Text class="px-5 text-xs text-destructive">{e()}</Text>}
      </If>
    </View>
  );
}

/** 这条任务的页签栏上该有的终端：在它的 worktree 里开的都算，没有 worktree 就只算它自己的 */
export function shellsOf(t: Task): TerminalSession[] {
  const path = t.workspace?.path;
  return [...terminalSessions().values()]
    .filter(
      (s) =>
        s.kind === "shell" &&
        (s.taskId === t.id || (!!path && s.cwd === path)),
    )
    .sort(byCreated);
}

/**
 * 同一个 worktree 里的任务和终端排成一排页签（类似 Orca）：侧边栏只列 worktree，任务在这里切换。
 * 需求页里主对话排第一，已了结的旧对话收进「历史对话」。
 * 正在看的任务已从侧边栏移除（比如从回溯点进来）时也给它留一个页签。
 */
export function WorktreeTabs(props: {
  task: () => Task;
  /** 这个 worktree 有一条起草中的新对话：末尾出一个「新对话」页签，切走也留着 */
  hasDraft?: boolean;
  /** 正在看那条草稿：「新对话」是当前页签 */
  drafting?: boolean;
  /** 点「新对话」页签：切到草稿 */
  onDraftSelect?: () => void;
  /** 点当前这条任务的页签：从草稿切回它 */
  onTaskSelect?: () => void;
  /** 点「＋」选「新对话」：在这个 worktree 里另开一条对话（没有 worktree 的任务开不了） */
  onNew?: () => void;
  /** 正在看的终端 */
  shell: string | null;
  /** 点终端页签、或刚开好一个终端：切到它 */
  onShellSelect: (id: string) => void;
  /** 关掉「新对话」草稿页签 */
  onDraftClose?: () => void;
  /** 右侧 git 栏里点开的文件：终端后面出一个 diff 页签 */
  diff: string | null;
  viewingDiff: boolean;
  onDiffSelect: () => void;
  onDiffClose: () => void;
}) {
  const path = () => props.task().workspace?.path ?? null;
  /** 有主对话的需求：页签按需求列，不管有没有建 worktree */
  const story = computed(() => {
    const id = storyOf(props.task());
    const s = id ? storyTasks(id) : null;
    return s?.main ? s : null;
  });
  const history = () =>
    story()?.history.filter((t) => t.id !== props.task().id) ?? [];
  const tabs = computed(() => {
    const s = story();
    const p = path();
    /** 侧边栏里这条任务所在的那一行 */
    const row = sidebarGroups().find((g) =>
      p ? g.path === p : g.tasks.some((t) => t.id === props.task().id),
    );
    if (s) {
      // 并进这一行的排期任务不在 storyTasks 里，补在后面
      const extra = (row?.tasks ?? []).filter((t) =>
        t.objectKey?.startsWith("meegle-schedule:"),
      );
      const open = [...s.open, ...extra.filter((t) => !s.open.includes(t))];
      return open.some((t) => t.id === props.task().id)
        ? open
        : [...open, props.task()];
    }
    // 不挂 worktree 的任务：多半只有它自己一个页签，照样能在旁边开终端
    const list = row?.tasks ?? [];
    return list.some((t) => t.id === props.task().id)
      ? list
      : [props.task(), ...list];
  });
  const shells = computed(() => shellsOf(props.task()));
  // 进页时拉一次，之后跟着推送更新
  const taskId = computed(() => props.task().id);
  effect(() => {
    const id = taskId();
    const p = path();
    untracked(() => {
      void getApi().terminals(id).then(upsertTerminalSessions).catch(() => {});
      if (p) loadShellsIn(p);
    });
  });
  const adding = signal(false);
  const addShell = () => {
    if (adding()) return;
    adding.set(true);
    error.set(null);
    const p = path();
    openShell({ taskId: props.task().id, ...(p ? { cwd: p } : {}) })
      .then((id) => props.onShellSelect(id))
      .catch((e: Error) => error.set(e.message))
      .finally(() => adding.set(false));
  };
  const closeShell = async (id: string) => {
    error.set(null);
    await removeShell(id).catch((e: Error) => error.set(e.message));
  };
  /** 「＋」：对话和终端各是各的，点了再选开哪种 */
  const add = () =>
    void Menu.popup([
      ...(path() && props.onNew
        ? [{ label: "新对话", onSelect: () => props.onNew?.() }]
        : []),
      { label: "新终端", onSelect: addShell },
    ]);
  const closing = signal<string | null>(null);
  const error = signal<string | null>(null);
  const close = async (t: Task) => {
    closing.set(t.id);
    error.set(null);
    const before = tabs();
    try {
      const updated = await getApi().dismissTask(t.id);
      upsertTasks([updated]);
      trackSidebar([updated]);
      // 关的是正在看的：跳到右边一个（没有就左边）；一个都不剩，worktree 还在就留在它的新对话页，不在了才回到来处
      if (t.id === props.task().id) {
        const i = before.findIndex((x) => x.id === t.id);
        const next = before[i + 1] ?? before[i - 1];
        const path = t.workspace?.path;
        go(
          next
            ? { name: "task", id: next.id }
            : path && branches().get(path)?.exists
              ? { name: "worktree", path }
              : backTo(),
        );
      }
    } catch (e) {
      error.set(e instanceof Error ? e.message : String(e));
    } finally {
      closing.set(null);
    }
  };
  return (
    <If when={tabs().length > 0}>
      <View testID="wt-tabs" class="gap-1">
        <Toolbar>
        <Scroll horizontal class="-mx-2 flex-1">
          <View class="flex-row items-center gap-1">
            <Each of={tabs()} key={(t) => t.id}>
              {(t) => (
                <TabItem
                  t={t}
                  main={story()?.main?.id === t().id}
                  removable={!!path() || !!story()}
                  active={!props.drafting && !props.shell && !props.viewingDiff && t().id === props.task().id}
                  onClose={close}
                  onSelect={(x) =>
                    x.id === props.task().id
                      ? props.onTaskSelect?.()
                      : go({ name: "task", id: x.id })
                  }
                  closing={closing() === t().id}
                />
              )}
            </Each>
            <Each of={shells()} key={(s) => s.id}>
              {(s) => (
                <ShellTab
                  s={s}
                  testID="wt-shell-"
                  closeTestID="wt-shell-close-"
                  active={props.shell === s().id}
                  onSelect={() => props.onShellSelect(s().id)}
                  onClose={() => closeShell(s().id)}
                />
              )}
            </Each>
            <If when={props.diff}>
              {(file) => (
                <View class={`group flex-row items-center rounded-md ${props.viewingDiff ? "bg-control" : "hover:bg-muted"}`}>
                  <Button
                    testID="wt-tab-diff"
                    accessibilityLabel={`改动 ${file()}`}
                    selected={props.viewingDiff}
                    onPress={() => props.onDiffSelect()}
                    class="max-w-56 flex-row items-center gap-1.5 py-1.5 pl-3 pr-1"
                  >
                    <Icon name="pencil" size={11} strokeWidth={2.5} />
                    <Text class={`max-w-48 text-xs line-clamp-1 ${props.viewingDiff ? "font-semibold text-foreground" : "text-muted-foreground"}`}>
                      {file().split("/").pop() ?? ""}
                    </Text>
                  </Button>
                  <View class="w-6 items-center pr-1">
                    <Button
                      testID="wt-tab-diff-close"
                      accessibilityLabel="关掉这个 diff"
                      onPress={() => props.onDiffClose()}
                      class="h-5 w-5 items-center justify-center rounded hover:bg-muted"
                    >
                      <Icon name="x" size={11} strokeWidth={2.5} />
                    </Button>
                  </View>
                </View>
              )}
            </If>
            <If when={props.hasDraft}>
              <View
                class={`group flex-row items-center rounded-md ${
                  props.drafting ? "bg-control" : "hover:bg-muted"
                }`}
              >
                <Button
                  testID="wt-tab-draft"
                  accessibilityLabel="新对话"
                  onPress={() => props.onDraftSelect?.()}
                  class="flex-row items-center gap-1.5 py-1.5 pl-3 pr-1"
                >
                  <Text
                    class={`text-xs ${props.drafting ? "font-semibold text-foreground" : "text-muted-foreground"}`}
                  >
                    新对话
                  </Text>
                </Button>
                <View class="w-6 items-center pr-1">
                  <Button
                    testID="wt-tab-draft-close"
                    accessibilityLabel="不开新对话了"
                    onPress={() => props.onDraftClose?.()}
                    class="h-5 w-5 items-center justify-center rounded hover:bg-muted"
                  >
                    <Icon name="x" size={11} strokeWidth={2.5} />
                  </Button>
                </View>
              </View>
            </If>
            <AddTabButton loading={adding()} onPress={add} />
            <If when={history().length > 0}>
              <Button
                testID="wt-tab-history"
                accessibilityLabel="这个需求以前的对话"
                onPress={() =>
                  void Menu.popup(
                    history().map((t) => ({
                      label: `${formatTime(t.createdAt)}  ${promptTitle(t.prompt).slice(0, 40)}`,
                      onSelect: () => go({ name: "task", id: t.id }),
                    })),
                  )
                }
                class="flex-row items-center justify-center gap-1 rounded-md px-2.5 py-1.5 hover:bg-muted"
              >
                <Text class="text-xs text-muted-foreground">{`历史对话 ${history().length}`}</Text>
                <Icon name="chevron-down" size={11} strokeWidth={2.5} />
              </Button>
            </If>
          </View>
        </Scroll>
        <If when={path()}>{(p) => <GitPanelToggle path={p()} />}</If>
        </Toolbar>
        <If when={error()}>
          {(e) => <Text class="px-5 text-xs text-destructive">{e()}</Text>}
        </If>
      </View>
    </If>
  );
}
