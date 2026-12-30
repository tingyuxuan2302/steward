import { Text, View, computed, signal } from "nsh";
import { Input, Select, type SelectItem } from "nsh/base";
import type { WorkspaceRequest, Worktree } from "../../../protocol/src/index";
import { getApi } from "../boot";
import { Spinner } from "./Spinner";
import { meegleItems } from "../store";
import { Icon } from "./Icon";

/** 不指定 worktree：在 agentd 的默认目录（家目录）里跑，适合问答 */
export const NONE = "none";
/** 自动：从这件事的文字里认 Meegle 需求号，有对应 worktree 就去那；认不出时有 autoNew 就新开，否则不指定 */
export const AUTO = "auto";
/** 新开分支的选项值：new:<主仓路径> */
const NEW = "new:";

/** 本机 worktree 清单：各个派活入口共用，打开下拉时刷新（顺带刷新谁被占着） */
const worktrees = signal<Worktree[]>([]);
let loading: Promise<void> | null = null;
let loadedAt = 0;
/** 挂载时多久内的清单还算新：每个 worktree 都要跑 git status，大仓一次十几秒，切任务就刷会把 agentd 拖慢 */
const FRESH_MS = 60_000;
export function refreshWorktrees(): Promise<void> {
  // 老版本 agentd 没有这个接口：拿不到就只能不指定
  loading ??= Promise.resolve()
    .then(() => getApi().worktrees())
    .then((list) => {
      worktrees.set(list);
      loadedAt = Date.now();
    })
    .catch(() => {})
    .finally(() => (loading = null));
  return loading;
}
/** 清单不够新才刷（打开下拉时仍然强制刷新） */
function refreshWorktreesIfStale(): void {
  if (Date.now() - loadedAt > FRESH_MS) void refreshWorktrees();
}

export const newChoice = (repoPath: string) => `${NEW}${repoPath}`;

/** 文字里提到的 Meegle 工作项号：需求/缺陷链接里的 detail/<id>、分支名风格的 m-<id>，或「缺陷 #<id>」「需求 <id>」这种写法 */
export function meegleIdsIn(text: string): string[] {
  const ids = new Set<string>();
  for (const m of text.matchAll(
    /(?:\/detail\/|#|(?:缺陷|需求|bug|Bug|BUG)\s*#?\s*|(?:^|[^A-Za-z0-9])m-)(\d{6,})/g,
  ))
    ids.add(m[1]);
  return [...ids];
}

/** 缺陷号 → 关联需求号：取自 Meegle 页拉到的缺陷（只有我名下待修的缺陷在里面） */
function linkedStoryOf(id: string): string | null {
  return (
    meegleItems().find((i) => i.kind === "bug" && i.id === id)?.story?.id ||
    null
  );
}

/** 文字里的 Slack 频道：消息链接 /archives/<频道 id>/…（私信 D 开头的不算，私信没有绑定需求） */
export function slackChannelsIn(text: string): string[] {
  return [
    ...new Set(
      [...text.matchAll(/\/archives\/([CG][A-Z0-9]{6,})/g)].map((m) => m[1]),
    ),
  ];
}

/** 需求群绑定的需求号：Meegle 建的群里有绑定通知，由 agentd 查；查过的记下，各派活入口共用 */
const channelIds = signal<Record<string, string[]>>({});
const asked = new Set<string>();
function boundIdsOf(channel: string): string[] {
  if (!asked.has(channel)) {
    asked.add(channel);
    // 老版本 agentd 没有这个接口、Slack 没连上：当没绑定；下次刷新 worktree 时再试
    void Promise.resolve()
      .then(() => getApi().channelMeegleIds(channel))
      .then(
        (r) =>
          r.meegleIds.length &&
          channelIds.set({ ...channelIds(), [channel]: r.meegleIds }),
      )
      .catch(() => {})
      .finally(() => {
        if (!channelIds()[channel])
          setTimeout(() => asked.delete(channel), 60_000);
      });
  }
  return channelIds()[channel] ?? [];
}

export interface GuessSources {
  /** 消息所在需求群绑定的需求号 */
  bound?: (channel: string) => string[];
  /** 缺陷的关联需求号 */
  storyOf?: (id: string) => string | null;
  /** 这件事出自哪个对话时，那个对话跑在哪个目录（比如待办的原对话） */
  originPath?: string | null;
}

/**
 * 按线索找 worktree，依次：文字里直接写的号 → 这些号里缺陷的关联需求 → 分支提交里写到这些号的 worktree（需求做在别的分支上）
 * → 原对话所在的 worktree → 消息所在需求群绑定的号。
 * 不要主仓；同一需求有多个时取最近有提交的
 */
export function guessWorktree(
  list: Worktree[],
  text: string,
  src: GuessSources = {},
): Worktree | null {
  const {
    bound = boundIdsOf,
    storyOf = linkedStoryOf,
    originPath = null,
  } = src;
  const newest = (hits: Worktree[]): Worktree | null =>
    hits.sort((a, b) =>
      (b.lastCommitAt ?? "").localeCompare(a.lastCommitAt ?? ""),
    )[0] ?? null;
  const byIds = (ids: string[]): Worktree | null =>
    ids.length
      ? newest(
          list.filter((w) => !w.main && w.meegleId && ids.includes(w.meegleId)),
        )
      : null;
  const byCommits = (ids: string[]): Worktree | null =>
    ids.length
      ? newest(
          list.filter(
            (w) =>
              !w.main && w.relatedMeegleIds?.some((x) => ids.includes(x)),
          ),
        )
      : null;
  const origin = () =>
    originPath
      ? (list.find((w) => !w.main && w.path === originPath) ?? null)
      : null;
  const direct = meegleIdsIn(text);
  const stories = direct.map(storyOf).filter((x): x is string => !!x);
  return (
    byIds(direct) ??
    byIds(stories) ??
    byCommits([...direct, ...stories]) ??
    origin() ??
    byIds(slackChannelsIn(text).flatMap(bound))
  );
}

/** 一个派活入口自己的选择：每个输入框各管各的，互不影响 */
export interface WorktreeChoice {
  choice: () => string;
  setChoice: (v: string) => void;
  branch: () => string;
  setBranch: (v: string) => void;
  isNew: () => boolean;
  /** 有没有「自动」这一项：给了 hint 才有 */
  hasAuto: boolean;
  /** 选「自动」时实际会去的 worktree；认不出为 null */
  guess: () => Worktree | null;
  /** 下拉和触发器上「自动」那一项的文字 */
  autoLabel: () => string;
  /** 发给 agentd 的：不指定为 null */
  request: () => WorkspaceRequest | null;
  /** 选了新开分支就得填分支名 */
  ready: () => boolean;
  reset: () => void;
}

/**
 * hint：这件事的文字（待办标题、说明、链接、你输入的内容），默认选「自动」按它匹配 worktree。
 * autoNew：匹配不到已有 worktree 时，「自动」改成在这个主仓新开这个分支；给 null 表示认不出，autoMissing 是这时显示的文字
 */
export function createWorktreeChoice(
  initial: {
    choice?: string;
    branch?: string;
    hint?: () => string;
    /** 这件事出自的对话跑在哪个目录：文字里认不出需求号时，「自动」退到这个 worktree */
    originPath?: () => string | null;
    autoNew?: () => { repo: string; branch: string } | null;
    autoMissing?: () => string;
  } = {},
): WorktreeChoice {
  const start = {
    choice: initial.choice ?? (initial.hint ? AUTO : NONE),
    branch: initial.branch ?? "",
  };
  const choice = signal(start.choice);
  const branch = signal(start.branch);
  const isNew = () => choice().startsWith(NEW);
  const guess = () =>
    initial.hint
      ? guessWorktree(worktrees(), initial.hint(), {
          originPath: initial.originPath?.() ?? null,
        })
      : null;
  const autoNew = () => (guess() ? null : (initial.autoNew?.() ?? null));
  const autoLabel = () => {
    const w = guess();
    if (w) return `自动 · ${w.repo} · ${w.branch ?? "detached HEAD"}`;
    const n = autoNew();
    if (n) return `自动 · 在 ${n.repo} 新开 ${n.branch}`;
    return initial.autoMissing?.() ?? "自动 · 没认出需求，不指定";
  };
  return {
    choice,
    setChoice: choice.set,
    branch,
    setBranch: branch.set,
    isNew,
    hasAuto: !!initial.hint,
    guess,
    autoLabel,
    request: () => {
      const c = choice();
      if (c === NONE) return null;
      if (c === AUTO) {
        const w = guess();
        return w ? { path: w.path } : autoNew();
      }
      if (isNew())
        return { repo: c.slice(NEW.length), branch: branch().trim() };
      return { path: c };
    },
    ready: () => !isNew() || !!branch().trim(),
    reset: () => {
      choice.set(start.choice);
      branch.set(start.branch);
    },
  };
}

function worktreeTitle(w: Worktree): string {
  const branch = w.branch ?? "detached HEAD";
  const name = w.main
    ? `${branch}（主仓）`
    : w.dirty
      ? `${branch} · ${w.dirty} 个未提交`
      : branch;
  return w.busyTaskId ? `${name} · 有任务在跑` : name;
}

/** 下拉条目：按仓库分组，每组最后一行是「新开分支」；有任务在跑的 worktree 也能选，各开各的终端 */
export function worktreeItems(
  list: Worktree[],
  o: { allowNone?: boolean; auto?: string } = {},
): SelectItem[] {
  const items: SelectItem[] = [];
  if (o.auto !== undefined) items.push({ value: AUTO, title: o.auto });
  if (o.allowNone !== false)
    items.push({ value: NONE, title: "不指定 worktree（家目录，适合问答）" });
  // 同组的条目要相邻才归到一个标题下
  const byRepo = new Map<string, Worktree[]>();
  for (const w of list)
    byRepo.set(w.repoPath, [...(byRepo.get(w.repoPath) ?? []), w]);
  for (const [repoPath, wts] of byRepo) {
    const repo = wts[0].repo;
    for (const w of wts)
      items.push({ value: w.path, title: worktreeTitle(w), group: repo });
    items.push({
      value: newChoice(repoPath),
      title: "＋ 新开分支…",
      group: repo,
    });
  }
  return items;
}

const basename = (p: string) => p.split("/").filter(Boolean).pop() ?? p;

/** 紧贴在派活输入框旁边的 worktree 选择：选已有的，或新开一个分支 */
export function WorktreePicker(props: {
  c: WorktreeChoice;
  testID: string;
  branchTestID: string;
  /** 开发确认必须有 worktree：不给「不指定」 */
  allowNone?: boolean;
  disabled?: boolean;
  /** 正在换过去：箭头换成转圈 */
  loading?: boolean;
  onSubmit?: () => void;
  /** null：不显示标签 */
  label?: string | null;
  /** 紧凑：和旁边的小按钮（text-xs）一样高 */
  compact?: boolean;
}) {
  refreshWorktreesIfStale();
  const items = computed(() =>
    worktreeItems(worktrees(), {
      allowNone: props.allowNone,
      auto: props.c.hasAuto ? props.c.autoLabel() : undefined,
    }),
  );
  /** 触发器上显示的：仓库 · 分支 */
  const chosenLabel = () => {
    const c = props.c.choice();
    if (c === NONE) return "不指定 worktree";
    if (c === AUTO) return props.c.autoLabel();
    const item = items().find((i) => i.value === c);
    if (!item)
      return props.c.isNew()
        ? `新开分支 · ${basename(c.slice(NEW.length))}`
        : basename(c);
    return `${item.group} · ${props.c.isNew() ? "新开分支" : item.title}`;
  };
  return (
    <View class="flex-row items-center gap-2">
      <If when={props.label !== null}>
        <Text class="text-xs text-muted-foreground">
          {props.label ?? "在哪干"}
        </Text>
      </If>
      <Select
        items={items()}
        value={props.c.choice()}
        onChange={({ value }) => props.c.setChoice(value ?? NONE)}
        onOpen={() => void refreshWorktrees()}
        searchable
        searchPlaceholder="搜分支 / 仓库"
        searchTestID={`${props.testID}-search`}
        accessibilityLabel="任务的 worktree"
        disabled={props.disabled}
        trigger={
          <View
            testID={props.testID}
            class={`flex-row items-center gap-2 rounded-md bg-control active:opacity-70 ${props.compact ? "w-56 px-2 py-0.5" : "w-80 px-3 py-1.5"}`}
          >
            <Text
              class={`flex-1 text-foreground line-clamp-1 ${props.compact ? "text-xs" : "text-sm"}`}
            >
              {chosenLabel()}
            </Text>
            <If when={props.loading} else={<Icon name="chevrons-up-down" size={11} strokeWidth={2.5} />}>
              <Spinner class="h-3 w-3 border-2 border-foreground/20 border-t-foreground" />
            </If>
          </View>
        }
        popupClass="w-96 max-h-96 rounded-lg border border-border bg-popover p-1 shadow-lg"
        searchClass="mb-1 rounded-md border border-input bg-background px-2 py-1 text-sm text-foreground"
        groupClass="px-2 pt-2 pb-1 text-xs font-semibold text-muted-foreground"
        itemClass="rounded px-2 py-1.5 text-sm text-popover-foreground focus:bg-primary focus:text-primary-foreground selected:font-semibold disabled:opacity-40"
      />
      <If when={props.c.isNew()}>
        <Input
          testID={props.branchTestID}
          value={props.c.branch()}
          onChange={({ value }) => props.c.setBranch(value)}
          onSubmit={() => props.onSubmit?.()}
          placeholder="新分支名，例如 feat/m-24100015-xxx"
          class="flex-1 rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
        />
      </If>
    </View>
  );
}
