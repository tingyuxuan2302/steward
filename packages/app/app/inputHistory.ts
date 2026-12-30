import { computed, signal } from "nsh";

/**
 * 输入框里按 ↑↓ 翻之前发过的话，跟终端里一样：↑ 往更早翻，↓ 往回翻，翻过最新一条就还原你没发出去的草稿。
 * 多行时上下键还要用来挪光标：翻出来的原文没动、光标停在末尾时 ↑↓ 都翻；其余时候只有光标在开头按 ↑ 才翻。
 */
export function createInputHistory(opts: {
  draft: () => string;
  /** 换掉输入框里的字，光标放到末尾 */
  setDraft: (v: string) => void;
  /** 发过的话，旧的在前；开始翻的那一刻读一次 */
  sent: () => string[];
}) {
  // 开始翻时定下来，翻的途中来了新消息也不会错位
  let list: string[] = [];
  let stash = "";
  const at = signal<number | null>(null);
  const shown = signal("");
  const selection = signal({ start: 0, end: 0 });

  /** 框里正是翻出来的原文；改过一个字就算新草稿了 */
  const browsing = computed(() => at() !== null && opts.draft() === shown());
  const caretAt = (n: number) => selection().start === n && selection().end === n;
  const caretAtEnd = () => caretAt(opts.draft().length);

  const canUp = computed(
    () => !opts.draft() || caretAt(0) || (browsing() && caretAtEnd()),
  );
  const canDown = computed(() => browsing() && caretAtEnd());

  const show = (i: number | null, text: string) => {
    at.set(i);
    shown.set(text);
    opts.setDraft(text);
    selection.set({ start: text.length, end: text.length });
  };
  const up = () => {
    if (!browsing()) {
      const next = opts
        .sent()
        .filter((t, i, all) => t.trim() && t !== all[i - 1]);
      if (next.length === 0) return;
      list = next;
      stash = opts.draft();
      return show(list.length - 1, list[list.length - 1]);
    }
    const i = at()!;
    if (i > 0) show(i - 1, list[i - 1]);
  };
  const down = () => {
    if (!browsing()) return;
    const i = at()! + 1;
    if (i < list.length) show(i, list[i]);
    else show(null, stash);
  };

  return {
    browsing,
    canUp,
    canDown,
    up,
    down,
    onSelection: (e: { start: number; end: number }) =>
      selection.set({ start: e.start, end: e.end }),
  };
}
