import {
  Text,
  View,
  cleanup,
  computed,
  effect,
  keymap,
  openUrl,
  signal,
  untracked,
} from "nsh";
import { Command, Dialog, type CommandItem } from "nsh/base";
import type { Task } from "../../../protocol/src/index";
import { getApi } from "../boot";
import {
  conversationOf,
  promptTitle,
  taskStatusText,
  workspaceLabel,
} from "../format";
import { go, type PageRoute } from "../nav";
import {
  createSearchRecorder,
  recentSearches,
  rememberSearch,
} from "../recentSearches";
import { decisions, mainTaskOf, meegleItems, sidebarGroups, tasks, todos } from "../store";
import { pickTask } from "./WorktreeTabs";

/**
 * 全局搜索（⌘K）：一个框搜遍页面、待你决定、待办、Meegle、worktree 和会话。
 * 前几类在本地已有的数据里即时筛；会话除了本地已加载的，还会去 agentd 搜全部历史（和「任务历史」页同一个接口），结果到了补进来。
 */
export const searchOpen = signal(false);
export const SEARCH_KEY = "mod+k";

/** 每类最多列几条，免得一类刷满整屏 */
const PER_GROUP = 6;

type Hit = {
  item: CommandItem;
  sub: string | null;
  run: () => void;
  /** 选中后不关框：最近搜索是把词填回去接着搜 */
  stay?: boolean;
};

const PAGES: { name: PageRoute["name"]; label: string; keywords: string[] }[] =
  [
    {
      name: "today",
      label: "今日 TODO",
      keywords: ["today", "今天", "待办", "todo"],
    },
    {
      name: "meegle",
      label: "Meegle 需求",
      keywords: ["meegle", "缺陷", "bug", "需求"],
    },
    {
      name: "history",
      label: "任务历史",
      keywords: ["history", "回溯", "历史"],
    },
    { name: "terminal", label: "终端", keywords: ["terminal", "shell"] },
    { name: "settings", label: "设置", keywords: ["settings", "配置"] },
  ];

/** 不分大小写、按空格拆词，每个词都要在文本里出现 */
export function matches(
  q: string,
  ...texts: (string | null | undefined)[]
): boolean {
  const hay = texts.filter(Boolean).join("\n").toLowerCase();
  return q
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}

const oneLine = (s: string | null | undefined) =>
  (s ?? "").replace(/\s+/g, " ").trim();

const taskHeadline = (t: Task) =>
  oneLine(t.summary) || oneLine(t.error) || promptTitle(t.prompt);

const taskHit = (t: Task): Hit => {
  const where = [
    conversationOf(t).label,
    t.workspace ? workspaceLabel(t.workspace) : null,
    taskStatusText(t),
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    item: { id: `task:${t.id}`, label: taskHeadline(t), group: "会话" },
    sub: where,
    run: () => go({ name: "task", id: t.id }),
  };
};

const close = () => searchOpen.set(false);

export function GlobalSearch() {
  const query = signal("");
  const remote = signal<Task[]>([]);
  const loading = signal(false);
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const recorder = createSearchRecorder();
  cleanup(() => {
    clearTimeout(timer);
    recorder.stop();
  });

  // ⌘K 在哪都能打开；已开着再按一次关掉
  keymap.bind(SEARCH_KEY, () => searchOpen.set(!untracked(searchOpen)), {
    when: "always",
  });

  // 每次打开都从空白开始
  effect(() => {
    if (!searchOpen()) return recorder.stop();
    untracked(() => {
      query.set("");
      remote.set([]);
    });
  });

  // 停 250ms 再去 agentd 搜历史会话
  effect(() => {
    const q = query().trim();
    untracked(() => {
      clearTimeout(timer);
      const my = ++seq;
      if (!q) {
        remote.set([]);
        loading.set(false);
        return;
      }
      loading.set(true);
      timer = setTimeout(() => {
        getApi()
          .searchTasks(q)
          .then((list) => {
            if (my === seq) remote.set(list);
          })
          .catch(() => {})
          .finally(() => {
            if (my === seq) loading.set(false);
          });
      }, 250);
    });
  });

  const hits = computed<Hit[]>(() => {
    const q = query().trim();
    const out: Hit[] = [];
    const push = (list: Hit[]) => out.push(...list.slice(0, PER_GROUP));

    if (!q)
      push(
        recentSearches().map((s) => ({
          item: { id: `recent:${s}`, label: s, group: "最近搜索" },
          sub: null,
          stay: true,
          run: () => query.set(s),
        })),
      );

    push(
      PAGES.filter((p) => !q || matches(q, p.label, ...p.keywords)).map(
        (p) => ({
          item: {
            id: `page:${p.name}`,
            label: p.label,
            keywords: p.keywords,
            group: "页面",
          },
          sub: null,
          run: () => go({ name: p.name }),
        }),
      ),
    );

    if (!q) {
      // 空白时：先看还在等你的，再给最近的会话
      push(
        decisions().map((d) => ({
          item: {
            id: `decision:${d.id}`,
            label: oneLine(d.question),
            group: "待你决定",
          },
          sub: d.from,
          run: () => go({ name: "task", id: d.taskId }),
        })),
      );
      const recent = sidebarGroups()
        .flatMap((g) => g.tasks)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      push(
        recent.map((t) => ({
          ...taskHit(t),
          item: { ...taskHit(t).item, group: "最近会话" },
        })),
      );
      return out;
    }

    push(
      decisions()
        .filter((d) => matches(q, d.question, d.context, d.from, d.suggestion))
        .map((d) => ({
          item: {
            id: `decision:${d.id}`,
            label: oneLine(d.question),
            group: "待你决定",
          },
          sub: d.from,
          run: () => go({ name: "task", id: d.taskId }),
        })),
    );

    push(
      todos()
        .filter((t) => matches(q, t.title, t.detail, t.from))
        .map((t) => {
          const taskId = t.work?.taskId ?? t.taskId;
          return {
            item: {
              id: `todo:${t.id}`,
              label: oneLine(t.title),
              group: "待办",
            },
            sub:
              [t.from, t.due ? `截止 ${t.due}` : null]
                .filter(Boolean)
                .join(" · ") || null,
            run: () =>
              go(taskId ? { name: "task", id: taskId } : { name: "today" }),
          };
        }),
    );

    push(
      meegleItems()
        .filter((m) =>
          matches(q, m.id, m.title, m.detail, m.tag, m.story?.name),
        )
        .map((m) => ({
          item: {
            id: `meegle:${m.id}`,
            label: oneLine(m.title),
            group: "Meegle",
          },
          sub:
            [m.tag, m.detail ? oneLine(m.detail) : null]
              .filter(Boolean)
              .join(" · ") || null,
          run: () => {
            const tid = mainTaskOf(m.id)?.id ?? m.work?.taskId;
            if (tid) go({ name: "task", id: tid });
            else void openUrl(m.url);
          },
        })),
    );

    push(
      sidebarGroups()
        // 全局任务不是 worktree，由下面的会话那段搜
        .filter((g) => (g.path || g.storyId) && matches(q, g.title, g.repo, g.path, g.branch))
        .map((g) => {
          const t = pickTask(g);
          return {
            item: {
              id: `wt:${g.key}`,
              label: g.title,
              group: g.storyId ? "需求" : "Worktree",
            },
            sub: g.path ?? "还没建 worktree",
            run: () => {
              if (t) go({ name: "task", id: t.id });
              else if (g.path) go({ name: "worktree", path: g.path });
            },
          };
        }),
    );

    // 会话：本地已加载的先列（即时），agentd 搜到的补在后面，按 id 去重；推送来的状态以本地为准
    const live = tasks();
    const seen = new Set<string>();
    const convo: Task[] = [];
    for (const t of [...live.values()]
      .filter((t) =>
        matches(
          q,
          t.prompt,
          t.summary,
          t.result,
          conversationOf(t).label,
          t.workspace ? workspaceLabel(t.workspace) : null,
        ),
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .concat(remote())) {
      if (seen.has(t.id)) continue;
      seen.add(t.id);
      convo.push(live.get(t.id) ?? t);
    }
    out.push(...convo.slice(0, PER_GROUP * 2).map(taskHit));
    return out;
  });

  const byId = computed(() => new Map(hits().map((h) => [h.item.id, h])));

  return (
    <Dialog
      testID="global-search"
      open={searchOpen()}
      animation="fade"
      accessibilityLabel="全局搜索"
      onOpenChange={(e) => searchOpen.set(e.open)}
      backdropClass="bg-black/30"
      class="mx-auto mt-24 w-[640px] max-w-[90%] overflow-hidden rounded-xl border border-border bg-popover shadow-xl"
    >
      <Command
        testID="global-search-command"
        items={hits().map((h) => h.item)}
        filterable={false}
        query={query()}
        onQueryChange={(e) => {
          query.set(e.query);
          recorder.typing(e.query);
        }}
        autoFocus
        loading={loading()}
        placeholder="搜会话、待办、待你决定、Meegle、worktree…"
        accessibilityLabel="全局搜索"
        searchBarClass="flex-row items-center gap-2 border-b border-border px-4"
        searchClass="flex-1 py-3.5 text-base text-foreground"
        listClass="max-h-[420px] py-1"
        groupClass="px-4 pb-1 pt-2 text-xs font-semibold text-muted-foreground"
        itemClass="group mx-2 rounded-md px-3 py-2 focus:bg-control"
        separatorClass="my-1 h-px bg-border"
        searchSuffix={
          <Text
            class={`text-xs text-muted-foreground ${loading() ? "" : "hidden"}`}
          >
            搜索中…
          </Text>
        }
        empty={
          <Text class="px-4 py-6 text-center text-sm text-muted-foreground">{`没有找到和「${query().trim()}」有关的内容`}</Text>
        }
        footer={
          <View class="flex-row gap-4 border-t border-border px-4 py-2">
            <Text class="text-xs text-muted-foreground">↑↓ 选择</Text>
            <Text class="text-xs text-muted-foreground">↵ 打开</Text>
            <Text class="text-xs text-muted-foreground">esc 关闭</Text>
          </View>
        }
        renderItem={(e) => {
          const sub = untracked(() => byId().get(e.id)?.sub);
          return (
            <View class="gap-0.5">
              <Text class="text-sm text-foreground line-clamp-1">
                {e.label}
              </Text>
              <If when={sub}>
                {(s) => (
                  <Text class="text-xs text-muted-foreground line-clamp-1">
                    {s()}
                  </Text>
                )}
              </If>
            </View>
          );
        }}
        onSelect={({ id }) => {
          const h = byId().get(id);
          if (!h?.stay) {
            rememberSearch(query());
            close();
          }
          h?.run();
        }}
        onCancel={close}
      />
    </Dialog>
  );
}
