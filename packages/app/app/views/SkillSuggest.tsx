import {
  Scroll,
  Text,
  View,
  computed,
  effect,
  keymap,
  signal,
  untracked,
} from "nsh";
import { Button } from "nsh/base";
import { Spinner } from "./Spinner";
import type {
  ClaudeSession,
  SkillEntry,
} from "../../../protocol/src/index";
import { getApi } from "../boot";
import type { SkillsAt } from "../net/api";
import { formatAgo } from "../format";

/** 最多列几条：再多就该接着打字筛了 */
const MAX = 50;

/**
 * 输入框里自己处理的命令（不是 skill，不打进 claude）：
 * resume 挑一个本机已有的 claude 会话导入成任务。claude 自带的 /resume 不能直接打进终端——
 * 那样换掉的会话 agentd 不认，钩子、护栏、记账全乱
 */
export const RESUME: SkillEntry = {
  name: "resume",
  description: "接着一个本机已有的 claude 会话（在别处终端里跑过的），导入成任务",
  source: "builtin",
};

/** 挑会话：按标题、第一句话、目录筛 */
export function filterSessions(
  list: ClaudeSession[],
  q: string,
): ClaudeSession[] {
  const k = q.trim().toLowerCase();
  if (!k) return list;
  return list.filter((s) =>
    [s.title, s.firstPrompt, s.cwd].some((v) => v.toLowerCase().includes(k)),
  );
}

/** 目录只留最后两段：~/code/foo 认得出来就够了 */
export function shortCwd(cwd: string): string {
  const parts = cwd.split("/").filter(Boolean);
  return parts.length <= 2 ? cwd : `…/${parts.slice(-2).join("/")}`;
}

/** 草稿只有「/开头、还没打空格」的一段时，返回斜杠后面打的字；否则 null */
export function slashQuery(draft: string): string | null {
  const m = draft.match(/^\/([^\s]*)$/);
  return m ? m[1] : null;
}

/** 按名字筛：前缀命中在前，其次名字里包含，最后是说明里包含 */
export function filterSkills(list: SkillEntry[], q: string): SkillEntry[] {
  const k = q.toLowerCase();
  if (!k) return list.slice(0, MAX);
  const rank = (s: SkillEntry): number => {
    const n = s.name.toLowerCase();
    // 插件的 skill 名带前缀（vercel:deploy）：冒号后面的部分前缀命中也算
    if (n.startsWith(k) || n.split(":").pop()!.startsWith(k)) return 0;
    if (n.includes(k)) return 1;
    if (s.description.toLowerCase().includes(k)) return 2;
    return -1;
  };
  return list
    .map((s) => ({ s, r: rank(s) }))
    .filter((x) => x.r >= 0)
    .sort((a, b) => a.r - b.r)
    .slice(0, MAX)
    .map((x) => x.s);
}

const keyOf = (at: SkillsAt) =>
  "task" in at ? `task:${at.task}` : `path:${at.path}`;

/** 每个任务 / worktree（工作目录不同，项目级 skill 不同）的清单只拉一次 */
const cache = new Map<string, Promise<SkillEntry[]>>();
function loadSkills(at: SkillsAt): Promise<SkillEntry[]> {
  const key = keyOf(at);
  let p = cache.get(key);
  if (!p) {
    p = getApi()
      .skills(at)
      .catch((e: unknown) => {
        cache.delete(key);
        throw e;
      });
    cache.set(key, p);
  }
  return p;
}

/**
 * 输入框里打「/」弹出可调起的 skill：↑↓ 选，Tab 或回车填进去，Esc 收起。
 * 已经打全了名字时回车直接交给输入框发送。
 */
export function createSkillSuggest(opts: {
  at: () => SkillsAt;
  draft: () => string;
  setDraft: (v: string) => void;
  /** 给了才有 /resume：挑中一个会话后交给它导入 */
  onResume?: (s: ClaudeSession) => Promise<void>;
  /** 这会儿别弹：↑↓ 正在翻发过的话，翻到一条斜杠命令不能被清单抢走上下键 */
  muted?: () => boolean;
}) {
  const all = signal<SkillEntry[]>(opts.onResume ? [RESUME] : []);
  const failed = signal<string | null>(null);
  const active = signal(0);
  // Esc 收起后，这一段斜杠草稿不再弹；改了字再弹
  const dismissedFor = signal<string | null>(null);
  // 正在 /resume 挑会话：这时不弹 skill 清单
  const picking = signal(false);

  const query = computed(() => slashQuery(opts.draft()));
  effect(() => {
    const at = opts.at();
    if (query() === null) return;
    untracked(() => {
      failed.set(null);
      loadSkills(at)
        .then((l) => {
          if (keyOf(opts.at()) === keyOf(at))
            all.set(opts.onResume ? [RESUME, ...l] : l);
        })
        .catch((e: unknown) =>
          failed.set(e instanceof Error ? e.message : String(e)),
        );
    });
  });

  const matches = computed(() => {
    const q = query();
    return q === null ? [] : filterSkills(all(), q);
  });
  const open = computed(
    () =>
      !picking() &&
      !opts.muted?.() &&
      query() !== null &&
      dismissedFor() !== opts.draft(),
  );
  effect(() => {
    void query();
    active.set(0);
  });

  // ---- /resume 挑会话：选中后输入框清空，接着打的字用来筛会话 ----
  const sessions = signal<ClaudeSession[] | null>(null);
  const sessionsFailed = signal<string | null>(null);
  const importing = signal<string | null>(null);
  const sessionMatches = computed(() =>
    filterSessions(sessions() ?? [], opts.draft()),
  );
  effect(() => {
    void opts.draft();
    if (picking()) active.set(0);
  });
  const startPicking = () => {
    opts.setDraft("");
    picking.set(true);
    sessions.set(null);
    sessionsFailed.set(null);
    active.set(0);
    getApi()
      .claudeSessions()
      .then((l) => sessions.set(l))
      .catch((e: unknown) =>
        sessionsFailed.set(e instanceof Error ? e.message : String(e)),
      );
  };
  const stopPicking = () => {
    picking.set(false);
    importing.set(null);
  };
  const resume = (c: ClaudeSession) => {
    if (!opts.onResume || importing()) return;
    importing.set(c.id);
    sessionsFailed.set(null);
    opts
      .onResume(c)
      .then(stopPicking)
      .catch((e: unknown) => {
        importing.set(null);
        sessionsFailed.set(
          `导入失败：${e instanceof Error ? e.message : String(e)}`,
        );
      });
  };
  effect(() => {
    if (!picking()) return;
    const move = (d: number) => {
      const n = sessionMatches().length;
      if (n > 0) active.set((active() + d + n) % n);
    };
    const choose = () => {
      const c = sessionMatches()[active()];
      if (c) resume(c);
    };
    return keymap.bind(
      {
        up: () => move(-1),
        down: () => move(1),
        tab: choose,
        enter: choose,
        escape: stopPicking,
      },
      { when: "always", overFocused: true },
    );
  });

  const pick = (s: SkillEntry) => {
    if (s.source === "builtin" && s.name === RESUME.name) startPicking();
    else opts.setDraft(`/${s.name} `);
  };

  // 弹着的时候抢输入框的上下键、Tab、回车、Esc
  effect(() => {
    if (!open() || matches().length === 0) return;
    // 名字已经打全了：回车留给输入框直接发（输入框自己处理的命令不发，回车照样是选中）
    const exact = matches().some(
      (m) => m.name === query() && m.source !== "builtin",
    );
    const move = (d: number) => {
      const n = matches().length;
      active.set((active() + d + n) % n);
    };
    const choose = () => {
      const s = matches()[active()];
      if (s) pick(s);
    };
    return keymap.bind(
      {
        up: () => move(-1),
        down: () => move(1),
        tab: choose,
        ...(exact ? {} : { enter: choose }),
        escape: () => dismissedFor.set(opts.draft()),
      },
      { when: "always", overFocused: true },
    );
  });

  return {
    open,
    matches,
    active,
    failed,
    pick,
    loaded: () => all().some((s) => s.source !== "builtin"),
    picking,
    sessions,
    sessionMatches,
    sessionsFailed,
    importing,
    resume,
    stopPicking,
  };
}

export function SkillSuggestList(props: {
  s: ReturnType<typeof createSkillSuggest>;
  testID?: string;
}) {
  const s = props.s;
  return (
    <>
    <If when={s.picking()}>
      <View
        testID="resume-sessions"
        class="max-h-80 rounded-md border border-border bg-card shadow-sm"
      >
        <Text class="border-b border-border px-3 py-1.5 text-xs font-medium text-foreground">
          接着哪个 claude 会话？（接着打字可以筛）
        </Text>
        <If when={s.sessionsFailed()}>
          {(m) => (
            <Text class="px-3 py-2 text-xs text-destructive">{m()}</Text>
          )}
        </If>
        <If
          when={s.sessionMatches().length > 0}
          else={
            <If when={!s.sessionsFailed()}>
              <Text class="px-3 py-2 text-xs text-muted-foreground">
                {s.sessions() === null
                  ? "加载会话…"
                  : (s.sessions() ?? []).length === 0
                    ? "本机没有还没导入过的 claude 会话"
                    : "没有匹配的会话"}
              </Text>
            </If>
          }
        >
          <Scroll class="max-h-64">
            <View class="py-1">
              <Each of={s.sessionMatches()} key={(it) => it.id}>
                {(it, i) => (
                  <Button
                    testID={`session-${it().id}`}
                    onPress={() => s.resume(it())}
                    disabled={s.importing() !== null}
                    class={`gap-0.5 px-3 py-1.5 active:bg-muted ${
                      i() === s.active() ? "bg-muted" : ""
                    }`}
                  >
                    <View class="flex-row items-center gap-3">
                      <View class={s.importing() === it().id ? "" : "hidden"}>
                        <If when={s.importing() === it().id}>
                          <Spinner />
                        </If>
                      </View>
                      <Text class="line-clamp-1 flex-1 text-sm text-foreground">
                        {s.importing() === it().id
                          ? `导入中… ${it().title}`
                          : it().title}
                      </Text>
                      <Text class="text-xs text-muted-foreground">
                        {formatAgo(it().updatedAt)}
                      </Text>
                    </View>
                    <Text class="line-clamp-1 text-xs text-muted-foreground">
                      {shortCwd(it().cwd)}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </Scroll>
        </If>
        <Text class="border-t border-border px-3 py-1 text-xs text-muted-foreground">
          ↑↓ 选择 · 回车 导入并打开 · Esc 收起
        </Text>
      </View>
    </If>
    <If when={s.open()}>
      <View
        testID={props.testID}
        class="max-h-64 rounded-md border border-border bg-card shadow-sm"
      >
        <If
          when={s.matches().length > 0}
          else={
            <Text class="px-3 py-2 text-xs text-muted-foreground">
              {s.failed()
                ? `命令清单没拉到：${s.failed()}`
                : s.loaded()
                  ? "没有匹配的命令或 skill"
                  : "加载命令和 skill…"}
            </Text>
          }
        >
          <Scroll class="max-h-64">
            <View class="py-1">
              <Each of={s.matches()} key={(it) => it.name}>
                {(it, i) => (
                  <Button
                    testID={`skill-${it().name}`}
                    onPress={() => s.pick(it())}
                    class={`flex-row items-baseline gap-3 px-3 py-1.5 active:bg-muted ${
                      i() === s.active() ? "bg-muted" : ""
                    }`}
                  >
                    <Text class="text-sm font-medium text-foreground">{`/${it().name}`}</Text>
                    <Text class="line-clamp-1 flex-1 text-xs text-muted-foreground">
                      {it().description}
                    </Text>
                  </Button>
                )}
              </Each>
            </View>
          </Scroll>
        </If>
        <Text class="border-t border-border px-3 py-1 text-xs text-muted-foreground">
          ↑↓ 选择 · Tab / 回车 填入 · Esc 收起
        </Text>
      </View>
    </If>
    </>
  );
}
