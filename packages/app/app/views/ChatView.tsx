import { Scroll, Text, View, computed, effect, keymap, signal, untracked } from "nsh";
import { AlertDialog, Button, Input, TextView } from "nsh/base";
import type { ScrollRef } from "nsh";
import type { Decision, Task } from "../../../protocol/src/index";
import type {
  FormField,
  PendingConfirm,
  TerminalDialog,
  TranscriptEntry,
} from "../../../protocol/src/index";
import {
  createAttachments,
  splitAttachments,
  withAttachments,
  type PendingAttachment,
} from "../attachments";
import { getApi } from "../boot";
import type { Transcript } from "../transcript";
import {
  AttachmentList,
  DropZone,
  SentAttachments,
} from "./AttachmentBar";
import { formatTime, toolLabel } from "../format";
import { Icon } from "./Icon";
import { MD_CLASSES } from "./markdown";
import { ContextMeter } from "./ContextMeter";
import { ModelPicker } from "./ModelPicker";
import { DecisionCard } from "./DecisionCard";
import { SkillSuggestList, createSkillSuggest } from "./SkillSuggest";
import { clock, closedDecisions, decisions } from "../store";
import { refreshWorktrees } from "./WorktreePicker";
import { go, markFreshTask } from "../nav";
import { MarkdownBlock } from "./MarkdownBlock";
import { Disclosure, SendButton } from "./Chrome";

/** at：这条消息在 transcript 里的时间，用来把已收掉的卡片插回当时的位置 */
export type ChatItem =
  | { kind: "user"; key: string; at: string; text: string; files?: PendingAttachment[] }
  | { kind: "assistant"; key: string; at: string; text: string }
  | { kind: "tools"; key: string; at: string; calls: { name: string; summary: string }[] }
  | { kind: "note"; key: string; at: string; text: string };

/** 对话流里的一行：消息，或一张已收掉的卡片 */
export type TimelineRow =
  | { kind: "item"; key: string; item: ChatItem }
  | { kind: "closed"; key: string; d: Decision };

/**
 * 已收掉的卡片按 createdAt 插回对话里：排在它出现之前最后一条消息的后面（比所有消息都早就放最前）。
 * 不整块堆在末尾，免得历史卡片一直贴着最新消息、看着像还要你处理
 */
export function interleaveClosed(
  items: readonly ChatItem[],
  closed: readonly Decision[],
): TimelineRow[] {
  const out: TimelineRow[] = [];
  const cards = [...closed].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  let c = 0;
  for (const it of items) {
    while (c < cards.length && cards[c].createdAt < it.at) {
      out.push({ kind: "closed", key: `closed-${cards[c].id}`, d: cards[c] });
      c++;
    }
    out.push({ kind: "item", key: it.key, item: it });
  }
  for (; c < cards.length; c++)
    out.push({ kind: "closed", key: `closed-${cards[c].id}`, d: cards[c] });
  return out;
}

type Block = Record<string, unknown>;

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** 工具调用的一行摘要：命令、文件路径、搜索词，看得懂就行 */
export function toolSummary(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const pick =
    str(i.command) ||
    str(i.file_path) ||
    str(i.pattern) ||
    str(i.url) ||
    str(i.description) ||
    str(i.prompt);
  const text = pick || JSON.stringify(input ?? {});
  return text.replace(/\s+/g, " ").slice(0, 160);
}

const toolName = (name: string) => name.replace(/^mcp__[^_]+__/, "");

/** 用户消息里 claude 自己塞的东西：斜杠命令的回显、系统提醒 */
function userText(raw: string): ChatItem["kind"] | null {
  const t = raw.trim();
  if (
    !t ||
    t.startsWith("<system-reminder>") ||
    t.startsWith("<local-command-stdout>") ||
    t.startsWith("<local-command-caveat>")
  )
    return null;
  if (t.startsWith("[Request interrupted")) return "note";
  return "user";
}

/** 终端里粘贴发出的文字会被 Claude Code 包成 <pasted_content id="…">…</pasted_content id="…">，气泡里只要里面的正文 */
const PASTED_TAG = /<\/?pasted_content(?:\s+id="[^"]*")?>/g;
const unwrapPasted = (raw: string) => raw.replace(PASTED_TAG, "").trim();

/** 会话 jsonl 的主线消息 → 对话气泡：连着的工具调用并成一组，工具结果不显示 */
export function toChat(entries: readonly TranscriptEntry[]): ChatItem[] {
  const out: ChatItem[] = [];
  const push = (it: ChatItem) => {
    const last = out[out.length - 1];
    if (it.kind === "tools" && last?.kind === "tools")
      last.calls.push(...it.calls);
    else out.push(it);
  };
  for (const e of entries) {
    const m = (e.message ?? {}) as Record<string, unknown>;
    if (m.isMeta === true) continue;
    // claude 自己记的时间才是真正发出的时间；e.at 是写进日志的时间，导入的旧会话全是导入那一刻
    const at = str(m.timestamp) || e.at;
    const content = (m.message as { content?: unknown } | undefined)?.content;
    const blocks: Block[] =
      typeof content === "string"
        ? [{ type: "text", text: content }]
        : Array.isArray(content)
          ? (content as Block[])
          : [];
    blocks.forEach((b, i) => {
      const key = `${e.seq}-${i}`;
      if (m.type === "user") {
        if (b.type === "image")
          return push({ kind: "user", key, at, text: "［图片］" });
        if (b.type !== "text") return;
        const raw = str(b.text);
        const cmd = raw.match(/<command-name>([^<]*)<\/command-name>/);
        if (cmd) {
          const args = raw
            .match(/<command-args>([^<]*)<\/command-args>/)?.[1]
            ?.trim();
          return push({
            kind: "user",
            key,
            at,
            text: args ? `${cmd[1]} ${args}` : cmd[1],
          });
        }
        const kind = userText(raw);
        if (kind === "note") push({ kind, key, at, text: "已打断" });
        else if (kind === "user") {
          const { text, files } = splitAttachments(unwrapPasted(raw));
          push(files.length ? { kind, key, at, text, files } : { kind, key, at, text });
        }
      } else if (m.type === "assistant") {
        if (b.type === "text" && str(b.text).trim())
          push({ kind: "assistant", key, at, text: str(b.text).trim() });
        else if (b.type === "tool_use")
          push({
            kind: "tools",
            key,
            at,
            calls: [
              {
                name: toolName(str(b.name)),
                summary: toolSummary(str(b.name), b.input),
              },
            ],
          });
      }
    });
  }
  return out;
}

function ToolGroup(props: { it: () => Extract<ChatItem, { kind: "tools" }> }) {
  const open = signal(false);
  const calls = () => props.it().calls;
  return (
    <View class="gap-1 self-stretch">
      <Button
        onPress={() => open.update((v) => !v)}
        class="flex-row items-center gap-1.5 self-start active:opacity-60"
      >
        <Disclosure open={open()} />
        <Text class="text-xs text-muted-foreground line-clamp-1">
          {calls().length === 1
            ? `${calls()[0].name}  ${calls()[0].summary}`
            : `用了 ${calls().length} 次工具：${[...new Set(calls().map((c) => c.name))].join("、")}`}
        </Text>
      </Button>
      <If when={open()}>
        <View class="gap-0.5 rounded-md bg-muted px-3 py-2">
          <Each of={calls()} key={(_, i) => i}>
            {(c) => (
              <Text class="text-xs text-muted-foreground">
                <Text class="font-medium text-foreground">{c().name}</Text>
                {`  ${c().summary}`}
              </Text>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

/** 卡片是怎么收掉的，一句话 */
export function closedOutcome(d: Decision): string {
  const a = d.answer;
  const quote = (t: string | null | undefined) =>
    t?.trim() ? `：「${t.trim().replace(/\s+/g, " ").slice(0, 120)}」` : "";
  if (d.status === "dismissed" || a?.action === "dismiss") return "你忽略了这张卡";
  switch (a?.action) {
    case "replied":
      return `你已在 Slack 亲自回复${quote(a.text)}，卡片自动收起`;
    case "superseded":
      return a.text?.trim() ? `已作废：${a.text.trim()}` : "被更新的问题取代，已作废";
    case "send":
      return `已发出${quote(a.text)}`;
    case "instruct":
      return `你让它按指示继续${quote(a.text)}`;
    case "develop":
      return "你确认了开发";
    default:
      return "已处理";
  }
}

/** 已收掉的卡片：一行结论，点开看背景和建议原文（可复制） */
function ClosedDecision(props: { d: () => Decision }) {
  const open = signal(false);
  return (
    <View
      testID={`chat-closed-decision-${props.d().id}`}
      class="gap-2 rounded-md border border-border/60 bg-muted/40 px-3 py-2"
    >
      <Button
        testID={`chat-closed-decision-${props.d().id}-toggle`}
        onPress={() => open.set(!open())}
        class="flex-row items-start gap-2 active:opacity-60"
      >
        <View class="pt-0.5">
          <Icon
            name={open() ? "chevron-down" : "chevron-right"}
            color="muted-foreground"
            size={12}
            strokeWidth={2}
          />
        </View>
        <View class="flex-1 gap-1">
          <View class="flex-row items-start gap-2">
            <View class="flex-row items-center gap-1 rounded bg-muted px-1.5 py-0.5">
              <Icon name="check" color="muted-foreground" size={10} strokeWidth={2.5} />
              <Text
                testID={`chat-closed-decision-${props.d().id}-badge`}
                class="text-xs text-muted-foreground"
              >
                已处理
              </Text>
            </View>
            <Text class="flex-1 text-sm text-muted-foreground">{`卡片：${props.d().question}`}</Text>
          </View>
          <Text class="text-xs text-muted-foreground">{closedOutcome(props.d())}</Text>
        </View>
      </Button>
      <If when={open()}>
        <View class="gap-3 pl-5">
          <If when={props.d().context.trim()}>
            <MarkdownBlock
              testID={`chat-closed-decision-${props.d().id}-context`}
              label="背景"
              text={() => props.d().context}
            />
          </If>
          <If when={props.d().suggestion?.trim()}>
            <MarkdownBlock
              testID={`chat-closed-decision-${props.d().id}-suggestion`}
              label="它建议的回复"
              text={() => props.d().suggestion ?? ""}
            />
          </If>
        </View>
      </If>
    </View>
  );
}

const undeliveredItem = (raw: string): ChatItem => {
  const { text, files } = splitAttachments(raw);
  return {
    kind: "user",
    key: "undelivered",
    at: "",
    text,
    ...(files.length ? { files } : {}),
  };
};

function Bubble(props: {
  it: () => ChatItem;
  /** 你发的那条在列表里的位置：滚过它之后顶上要能一键跳回来 */
  onUserLayout?: (key: string, top: number, bottom: number) => void;
}) {
  const it = props.it;
  const text = () => (it() as { text?: string }).text ?? "";
  return (
    <If
      when={it().kind !== "tools"}
      else={<ToolGroup it={it as () => Extract<ChatItem, { kind: "tools" }>} />}
    >
      <If
        when={it().kind === "user"}
        else={
          <If
            when={it().kind === "assistant"}
            else={
              <Text class="self-center text-xs text-muted-foreground">{`—— ${text()} ——`}</Text>
            }
          >
            <View class="self-stretch">
              <TextView
                testID={`chat-msg-${it().key}`}
                markdown={text()}
                selectable
                links="open"
                classes={MD_CLASSES}
              />
            </View>
          </If>
        }
      >
        <View
          class="max-w-[85%] items-end gap-1 self-end"
          onLayout={(e) => {
            if (e.bounds.size.height <= 0) return;
            props.onUserLayout?.(
              it().key,
              e.bounds.origin.y,
              e.bounds.origin.y + e.bounds.size.height,
            );
          }}
        >
          <If when={it().at}>
            {(at) => (
              <Text
                testID={`chat-time-${it().key}`}
                class="text-xs text-muted-foreground"
              >
                {formatTime(at(), clock())}
              </Text>
            )}
          </If>
          <View class="gap-2 rounded-xl bg-primary/10 px-3 py-2">
            <If when={text()}>
              <Text class="text-sm text-foreground">{text()}</Text>
            </If>
            <If when={(it() as { files?: PendingAttachment[] }).files}>
              {(files) => (
                <SentAttachments
                  files={files()}
                  testID={`chat-files-${it().key}`}
                />
              )}
            </If>
          </View>
        </View>
      </If>
    </If>
  );
}

/**
 * 终端停在一个框上等你（MCP 要你填的表单、权限确认）：这些不进会话日志，对话里看不到，
 * 在输入框上面摆一条提示，把框里的字搬出来；要答就去终端，不答就按 Esc 取消
 */
function DialogBar(props: {
  d: () => TerminalDialog;
  alive: () => boolean;
  onCancel: () => void;
  onShowTerminal: () => void;
}) {
  return (
    <View
      testID="chat-dialog"
      class="gap-2 rounded-md border border-warning bg-warning-subtle p-3"
    >
      <View class="flex-row items-center gap-2">
        <Icon name="triangle-alert" size={16} color="warning-text" />
        <Text class="flex-1 text-sm font-semibold text-warning-text">
          {props.d().from
            ? `终端里 MCP「${props.d().from}」弹了个表单在等你填`
            : "终端里有个框在等你回答"}
        </Text>
      </View>
      <If when={props.d().text}>
        {(t) => (
          <Scroll class="max-h-40 rounded border border-border bg-background">
            <Text
              testID="chat-dialog-text"
              class="px-2 py-1.5 text-xs text-foreground"
            >
              {t()}
            </Text>
          </Scroll>
        )}
      </If>
      <Text class="text-xs text-muted-foreground">
        答完或取消之前，这里发的话打不进去。
      </Text>
      <View class="flex-row items-center gap-2">
        <Button
          testID="chat-dialog-terminal"
          onPress={props.onShowTerminal}
          class="rounded-md bg-primary px-3 py-1 active:opacity-70"
        >
          <Text class="text-sm text-primary-foreground">去终端处理</Text>
        </Button>
        <Button
          testID="chat-dialog-cancel"
          disabled={!props.alive()}
          onPress={props.onCancel}
          class="rounded-md bg-control px-3 py-1 active:opacity-70 disabled:opacity-40"
        >
          <Text class="text-sm text-foreground">取消（Esc）</Text>
        </Button>
      </View>
    </View>
  );
}

type FormValue = boolean | string | string[];

/** 单选项的样子：选中的填实 */
function Choice(props: { testID: string; label: string; on: boolean; disabled: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      disabled={props.disabled}
      accessibilityLabel={`${props.label}${props.on ? "（已选）" : ""}`}
      onPress={props.onPress}
      class={`rounded-md px-3 py-1 active:opacity-70 ${props.on ? "bg-primary" : "bg-control"}`}
    >
      <Text class={`text-sm ${props.on ? "text-primary-foreground" : "text-foreground"}`}>{props.label}</Text>
    </Button>
  );
}

/** MCP 要你填的表单（例如写线上环境前的确认）：直接在对话里填，答完它接着跑 */
function FormCard(props: {
  p: () => PendingConfirm;
  busy: () => boolean;
  onAnswer: (allow: boolean, values: Record<string, unknown>) => void;
}) {
  // 卡片收起的那一下 p() 可能已经是 null
  const fields = computed<FormField[]>(() => props.p()?.form?.fields ?? []);
  const initial = () => {
    const v: Record<string, FormValue> = {};
    for (const f of fields())
      if (f.default !== null) v[f.name] = typeof f.default === "number" ? String(f.default) : f.default;
    return v;
  };
  const values = signal<Record<string, FormValue>>(untracked(initial));
  // 换了一张表单：从头填；同一张收到的新快照不动你填到一半的
  let shownFor = untracked(() => props.p()?.toolUseId);
  effect(() => {
    const id = props.p()?.toolUseId;
    if (!id || id === shownFor) return;
    shownFor = id;
    untracked(() => values.set(initial()));
  });
  const set = (name: string, v: FormValue) => values.set({ ...values(), [name]: v });
  const isEmpty = (v: FormValue | undefined) => v === undefined || (Array.isArray(v) ? v.length === 0 : typeof v === "string" && !v.trim());
  const badNumber = (f: FormField) => {
    const v = values()[f.name];
    if ((f.type !== "number" && f.type !== "integer") || isEmpty(v)) return false;
    return f.type === "integer" ? !Number.isInteger(Number(v)) : !Number.isFinite(Number(v));
  };
  const ready = computed(() => fields().every((f) => (!f.required || !isEmpty(values()[f.name])) && !badNumber(f)));
  const payload = () => {
    const out: Record<string, unknown> = {};
    for (const f of fields()) {
      const v = values()[f.name];
      if (isEmpty(v)) continue;
      out[f.name] = f.type === "number" || f.type === "integer" ? Number(v) : v;
    }
    return out;
  };
  const choices = (f: FormField): { value: boolean | string; key: string; label: string }[] =>
    f.type === "boolean"
      ? [
          { value: true, key: "true", label: "是" },
          { value: false, key: "false", label: "否" },
        ]
      : (f.options ?? []).map((o) => ({ value: o.value, key: o.value, label: o.label }));
  const isOn = (f: FormField, value: boolean | string) => {
    const v = values()[f.name];
    return Array.isArray(v) ? v.includes(String(value)) : v === value;
  };
  const pick = (f: FormField, value: boolean | string) => {
    if (f.type !== "multi") return set(f.name, value);
    const cur = (values()[f.name] as string[] | undefined) ?? [];
    const s = String(value);
    set(f.name, cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s]);
  };
  return (
    <View testID="chat-form" class="gap-3 rounded-md border border-warning bg-warning-subtle p-3">
      <View class="flex-row items-center gap-2">
        <Icon name="triangle-alert" size={16} color="warning-text" />
        <Text class="flex-1 text-sm font-semibold text-warning-text">{`等你确认：${props.p()?.form?.from ?? ""}`}</Text>
      </View>
      <If when={props.p()?.detail}>
        {(d) => (
          <Scroll class="max-h-60">
            <Text testID="chat-form-message" class="text-sm text-foreground">
              {d()}
            </Text>
          </Scroll>
        )}
      </If>
      <Each of={fields()} key={(f) => f.name}>
        {(f) => (
          <View class="gap-1.5">
            <Text class="text-sm font-semibold text-foreground">{`${f().label}${f().required ? "" : "（可不填）"}`}</Text>
            <If when={f().description}>{(d) => <Text class="text-xs text-muted-foreground">{d()}</Text>}</If>
            <If
              when={f().type === "boolean" || f().options}
              else={
                <Input
                  testID={`chat-form-${f().name}`}
                  value={String(values()[f().name] ?? "")}
                  onChange={({ value }) => set(f().name, value)}
                  class="rounded border border-input bg-background px-2 py-1.5 text-sm text-foreground"
                />
              }
            >
              <View class="flex-row flex-wrap gap-2">
                <Each of={choices(f())} key={(o) => o.key}>
                  {(o) => (
                    <Choice
                      testID={`chat-form-${f().name}-${o().key}`}
                      label={o().label}
                      on={isOn(f(), o().value)}
                      disabled={props.busy()}
                      onPress={() => pick(f(), o().value)}
                    />
                  )}
                </Each>
              </View>
            </If>
            <If when={badNumber(f())}>
              <Text class="text-xs text-destructive">{f().type === "integer" ? "要填整数" : "要填数字"}</Text>
            </If>
          </View>
        )}
      </Each>
      <View class="flex-row items-center gap-2">
        <Button
          testID="chat-form-accept"
          disabled={props.busy() || !ready()}
          onPress={() => props.onAnswer(true, payload())}
          class="rounded-md bg-primary px-3 py-1 active:opacity-70 disabled:opacity-40"
        >
          <Text class="text-sm text-primary-foreground">同意</Text>
        </Button>
        <Button
          testID="chat-form-decline"
          disabled={props.busy()}
          onPress={() => props.onAnswer(false, {})}
          class="rounded-md bg-control px-3 py-1 active:opacity-70 disabled:opacity-40"
        >
          <Text class="text-sm text-foreground">拒绝</Text>
        </Button>
      </View>
    </View>
  );
}

/** claude 在终端里弹了确认框：在对话里摆出来，点允许 / 拒绝；Slack 消息的正文可以先改了再发 */
function ConfirmCard(props: {
  p: () => PendingConfirm;
  busy: () => boolean;
  onAnswer: (allow: boolean, edited?: string) => void;
  onShowTerminal: () => void;
}) {
  // 卡片收起的那一下 p() 可能已经是 null
  const edit = computed(() => props.p()?.edit ?? null);
  const text = signal(untracked(() => edit()?.value ?? ""));
  // 换了一个确认框（另一次调用）：正文回到它的原文；同一个框里收到的新快照不动你改到一半的字
  let shownFor: string | null | undefined = untracked(() => props.p()?.toolUseId);
  effect(() => {
    const id = props.p()?.toolUseId;
    if (id === shownFor) return;
    shownFor = id;
    const v = edit()?.value ?? "";
    untracked(() => text.set(v));
  });
  const changed = computed(() => {
    const e = edit();
    return !!e && text().trim() !== e.value.trim();
  });
  return (
    <View
      testID="chat-confirm"
      class="gap-2 rounded-md border border-warning bg-warning-subtle p-3"
    >
      <View class="flex-row items-center gap-2">
        <Icon name="triangle-alert" size={16} color="warning-text" />
        <Text class="flex-1 text-sm font-semibold text-warning-text">
          等你确认：{toolLabel(props.p().tool)}
        </Text>
      </View>
      <Text class="text-xs text-foreground">{props.p().reason}</Text>
      <If
        when={edit()}
        else={
          <If when={props.p().detail}>
            {(d) => (
              <Scroll class="max-h-40 rounded border border-border bg-background">
                <Text
                  testID="chat-confirm-detail"
                  class="px-2 py-1.5 font-mono text-xs text-foreground"
                >
                  {d()}
                </Text>
              </Scroll>
            )}
          </If>
        }
      >
        {(e) => (
          <View class="gap-1.5">
            <If when={e().rest}>
              {(r) => (
                <Text
                  testID="chat-confirm-detail"
                  class="font-mono text-xs text-muted-foreground"
                >
                  {r()}
                </Text>
              )}
            </If>
            <Input
              testID="chat-confirm-edit"
              multiline
              value={text()}
              onChange={({ value }) => text.set(value)}
              class="max-h-60 min-h-20 rounded border border-input bg-background px-2 py-1.5 text-sm text-foreground"
            />
          </View>
        )}
      </If>
      <View class="flex-row items-center gap-2">
        <Button
          testID="chat-confirm-allow"
          disabled={props.busy() || (changed() && !text().trim())}
          onPress={() =>
            props.onAnswer(true, changed() ? text() : undefined)
          }
          class="rounded-md bg-primary px-3 py-1 active:opacity-70 disabled:opacity-40"
        >
          <Text class="text-sm text-primary-foreground">
            {changed() ? "按改后的发" : "允许"}
          </Text>
        </Button>
        <Button
          testID="chat-confirm-deny"
          disabled={props.busy()}
          onPress={() => props.onAnswer(false)}
          class="rounded-md bg-control px-3 py-1 active:opacity-70 disabled:opacity-40"
        >
          <Text class="text-sm text-foreground">拒绝</Text>
        </Button>
        <If when={changed()}>
          <Button
            testID="chat-confirm-reset"
            disabled={props.busy()}
            onPress={() => text.set(edit()?.value ?? "")}
            class="active:opacity-60"
          >
            <Text class="text-xs text-muted-foreground">还原</Text>
          </Button>
        </If>
        <View class="flex-1" />
        <Button onPress={props.onShowTerminal} class="active:opacity-60">
          <Text class="text-xs text-primary">在终端里看</Text>
        </Button>
      </View>
    </View>
  );
}

/**
 * 对话模式：claude 还是在 agentd 的伪终端里跑，这里把它的会话日志画成气泡，
 * 下面是普通输入框（鼠标定位、多行、输入法、附件都正常），发出去等于在终端里打字回车。
 */
export function ChatView(props: {
  taskId: string;
  /** 输入框下面那行（状态、模型、上下文用量）要用；还没拉到时不显示 */
  task: () => Task | null | undefined;
  /** 任务状态的说法由详情页定（主对话和普通任务叫法不同） */
  statusText: (t: Task) => string;
  tr: Transcript;
  running: () => boolean;
  /** 你说了、claude 还没收到的话（在排队、压缩或启动）：会话日志里还没有，先垫一条 */
  undelivered?: () => string | null;
  /** 上下文过半，正在（或马上要）先压缩再接着做 */
  compacting?: () => boolean;
  /** claude 的终端开着 */
  alive: () => boolean;
  /** claude 在终端里弹了确认框等你 */
  pending?: () => PendingConfirm | null;
  /** 终端画面停在一个等你回答的框上（MCP 表单等），对话里看不到 */
  dialog?: () => TerminalDialog | null;
  /** 这一轮说完了、在等后台活（Monitor 监听、后台命令）回来：值是在等什么 */
  background?: () => string | null;
  /** 已经发出待你决定的卡片：回合可能还没收尾，但它在等你，别写「正在干活」 */
  awaiting?: () => boolean;
  onShowTerminal: () => void;
  /** 对话正露在眼前（没切到改动、草稿、终端页签）：藏着时不占 Esc */
  visible: () => boolean;
  /** 刚新开的会话：输入框一出现就拿到焦点 */
  autoFocus?: boolean;
}) {
  const tr = props.tr;
  const draft = signal("");
  const sending = signal(false);
  const error = signal<string | null>(null);
  const files = createAttachments();
  const loadingAll = signal(true);
  // 打「/」弹出可调起的 skill
  const skills = createSkillSuggest({
    taskId: () => props.taskId,
    draft,
    setDraft: (v) => draft.set(v),
    // /resume：挑中的会话导入成任务（agentd 带钩子接着它），打开它的对话
    onResume: async (c) => {
      const task = await getApi().importClaudeSession(c.id);
      void refreshWorktrees();
      markFreshTask(task.id);
      go({ name: "task", id: task.id });
    },
  });

  // 停在底部时跟着新消息滚；你往上翻看历史时不打扰
  let scroll: ScrollRef | null = null;
  let atBottom = true;
  // 右下角「到顶 / 到底」按钮：只在离开那一头时出现
  const showTop = signal(false);
  const showBottom = signal(false);
  // 你发的每条在列表里的上下沿（列表坐标 = 滚动坐标）；滚过去之后顶上挂一条「你问的」，点了跳回去
  const userSpans = new Map<string, { top: number; bottom: number }>();
  let scrollY = 0;
  let contentH = 0;
  // 点了「滚到底部」，动画还在路上：别用瞬移打断它
  let gliding = false;
  const askedKey = signal<string | null>(null);
  // 顶上那条「你问的」占掉的高度（top-2 + 自身）：被它盖住的也算滚过去了，跳回来要落在它下面
  const ASKED_BAR = 52;
  // 跳回某条提问时停的位置：它正好露在顶栏下面；滚得比这更下才算「滚过了」
  const askedTarget = (top: number) => Math.max(0, top - ASKED_BAR - 8);

  // 对话要从头看：把分页一口气拉完
  effect(() => {
    void props.taskId;
    untracked(() => {
      // 切到另一个 worktree / 任务：不管上一个翻到哪，都从最底部看起
      atBottom = true;
      showTop.set(false);
      showBottom.set(false);
      userSpans.clear();
      scrollY = 0;
      contentH = 0;
      gliding = false;
      askedKey.set(null);
      loadingAll.set(true);
      const step = (): Promise<void> =>
        tr.unloaded() > 0 || tr.log().length === 0
          ? tr
              .loadMore(500)
              .then(() => (tr.unloaded() > 0 ? step() : undefined))
          : Promise.resolve();
      step()
        .catch((e: unknown) =>
          error.set(
            `加载对话失败：${e instanceof Error ? e.message : String(e)}`,
          ),
        )
        .finally(() => loadingAll.set(false));
    });
  });

  // 在等你（卡片、确认框、表单）：别写「正在干活」
  const waitingYou = () => !!props.awaiting?.() || !!props.pending?.();
  const items = computed(() => toChat(tr.all()));
  // 这个任务在等你拍板的事：卡片摆在输入框上方，就地作答（不用回今日页找）
  const myDecisions = computed(() =>
    decisions().filter((d) => d.taskId === props.taskId),
  );
  // 已经收掉的卡片（你答了、你在 Slack 亲自回了、被取代）：留个记录在原处，它说「卡片里附了…」时找得到
  const fetchedClosed = signal<Decision[]>([]);
  effect(() => {
    const id = props.taskId;
    untracked(() => {
      fetchedClosed.set([]);
      getApi()
        .taskDecisions(id)
        .then((list) => {
          if (props.taskId === id) fetchedClosed.set(list);
        })
        .catch(() => undefined);
    });
  });
  const myClosed = computed(() => {
    const byId = new Map<string, Decision>();
    for (const d of [...fetchedClosed(), ...closedDecisions()])
      if (d.taskId === props.taskId && d.status !== "pending")
        byId.set(d.id, d);
    // 还挂着的（推送比拉取新）不算收掉
    const open = new Set(myDecisions().map((d) => d.id));
    return [...byId.values()]
      .filter((d) => !open.has(d.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  });
  const timeline = computed(() => interleaveClosed(items(), myClosed()));

  const onScroll = (e: {
    offset: { y: number };
    size: { height: number };
    contentSize: { height: number };
  }) => {
    // 页签藏起来时滚动区塌成 0 高：这时的位置不算数，别把「停在哪」改掉
    if (e.size.height <= 0) return;
    const near = e.offset.y + e.size.height >= e.contentSize.height - 40;
    // 离底远不等于你翻走了：分页、Markdown 排版、输入框变高也会把底部推远，这时位置没往上走。
    // 只有位置真的往上走（且不是内容变短被带上去的）才算你在翻历史，否则继续贴底
    const movedUp =
      e.offset.y < scrollY - 1 && e.contentSize.height >= contentH;
    if (near || movedUp) {
      atBottom = near;
      gliding = false;
    } else if (atBottom && !gliding) scroll?.scrollToEnd({ animated: false });
    showTop.set(e.offset.y > 200);
    showBottom.set(!atBottom);
    scrollY = e.offset.y;
    contentH = e.contentSize.height;
    pickAsked();
  };
  // 已经整条滚出顶部的提问里，离当前视口最近的那条
  const pickAsked = () => {
    let best: string | null = null;
    let bestTop = -1;
    for (const [key, s] of userSpans)
      if (scrollY > askedTarget(s.top) + 4 && s.top > bestTop) {
        best = key;
        bestTop = s.top;
      }
    if (askedKey() !== best) askedKey.set(best);
  };
  const onUserLayout = (key: string, top: number, bottom: number) => {
    userSpans.set(key, { top, bottom });
    pickAsked();
  };
  const asked = computed(() => {
    const key = askedKey();
    if (!key) return null;
    const it = items().find((i) => i.key === key);
    return it && it.kind === "user" ? it : null;
  });
  const toAsked = () => {
    const key = askedKey();
    const s = key ? userSpans.get(key) : undefined;
    if (!s) return;
    atBottom = false;
    scroll?.scrollTo({ y: askedTarget(s.top), animated: true });
  };
  const toTop = () => {
    atBottom = false;
    scroll?.scrollTo({ y: 0, animated: true });
  };
  const toBottom = () => {
    atBottom = true;
    gliding = true;
    scroll?.scrollToEnd({ animated: true });
  };
  effect(() => {
    items();
    myDecisions();
    myClosed();
    tr.live();
    props.undelivered?.();
    untracked(() => {
      if (atBottom)
        setTimeout(() => scroll?.scrollToEnd({ animated: false }), 0);
    });
  });

  const canSend = () =>
    (!!draft().trim() || files.items().length > 0) &&
    !sending() &&
    !files.busy();
  const submit = async () => {
    // 正在 /resume 挑会话：输入框里的字是筛选词，不发
    if (skills.picking()) return;
    if (!canSend()) return;
    const text = withAttachments(draft(), files.items());
    sending.set(true);
    error.set(null);
    try {
      await getApi().sendMessage(props.taskId, text);
      draft.set("");
      files.clear();
      atBottom = true;
    } catch (e) {
      error.set(`发送失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      sending.set(false);
    }
  };
  const answering = signal(false);
  const answer = async (
    allow: boolean,
    edited?: string,
    form?: { id: string; values: Record<string, unknown> },
  ) => {
    answering.set(true);
    error.set(null);
    try {
      await getApi().confirmTool(props.taskId, allow, edited, form);
    } catch (e) {
      error.set(`没有回答上：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      answering.set(false);
    }
  };
  const press = (keys: string) => {
    error.set(null);
    getApi()
      .sendKeys(props.taskId, keys)
      .catch((e: unknown) =>
        error.set(
          `按键没发出去：${e instanceof Error ? e.message : String(e)}`,
        ),
      );
  };
  // 按 Esc 打断，先问一句免得误触；只在它正在跑、对话露着时占这个键，弹窗自己的 Esc 优先
  const interruptible = () => props.alive() && props.running();
  let asking = false;
  const confirmInterrupt = async () => {
    if (asking) return;
    asking = true;
    const id = props.taskId;
    try {
      const { action } = await AlertDialog.show({
        title: "打断 Claude？",
        description: "它会停下手上这一步，已经做完的改动会保留。",
        actions: [
          { id: "cancel", label: "继续干活", role: "cancel" },
          { id: "interrupt", label: "打断", role: "destructive" },
        ],
        closeOnEscape: true,
      });
      // 弹窗开着时它可能已经跑完，或你切到了别的任务：这时不再发 Esc
      if (action === "interrupt" && props.taskId === id && interruptible())
        press("\x1b");
    } finally {
      asking = false;
    }
  };
  effect(() => {
    if (!props.visible() || !interruptible()) return;
    // always：光标在输入框里时，不加的话 Esc 会被输入框吃掉
    return keymap.bind("escape", () => void confirmInterrupt(), {
      when: "always",
    });
  });

  return (
    <DropZone a={files} class="flex-1 gap-2">
      <View class="flex-1">
        <Scroll
          ref={(r: ScrollRef) => (scroll = r)}
          onScroll={onScroll}
          class="flex-1"
        >
          <View
            testID="chat-list"
            selectable
            class="gap-3 py-3"
            onLayout={(e) => {
              // 藏起来时塌成 0：不动
              if (e.bounds.size.height <= 0) return;
              // 分页加载完、Markdown 排版完内容才长高：停在底部就继续贴底
              if (atBottom) scroll?.scrollToEnd({ animated: false });
            }}
          >
            <If
              when={!loadingAll() || items().length > 0}
              else={
                <Text class="text-xs text-muted-foreground">加载对话…</Text>
              }
            >
              <If
                when={timeline().length > 0}
                else={
                  <Text class="text-xs text-muted-foreground">还没有对话</Text>
                }
              >
                <Each of={timeline()} key={(r) => r.key}>
                  {(r) => (
                    <If
                      when={r().kind === "closed"}
                      else={
                        <Bubble
                          it={() => (r() as Extract<TimelineRow, { kind: "item" }>).item}
                          onUserLayout={onUserLayout}
                        />
                      }
                    >
                      <ClosedDecision d={() => (r() as Extract<TimelineRow, { kind: "closed" }>).d} />
                    </If>
                  )}
                </Each>
              </If>
            </If>
            <Each of={myDecisions()} key={(d) => d.id}>
              {(d) => (
                <View
                  testID={`chat-decision-${d().id}`}
                  class="gap-3 rounded-md border border-primary/40 bg-card"
                >
                  <View class="flex-row items-center gap-2 px-4 pt-3">
                    <Text class="flex-1 text-sm font-semibold text-foreground">
                      {`等你决定：${d().question}`}
                    </Text>
                  </View>
                  <DecisionCard d={d} embedded />
                </View>
              )}
            </Each>
            <If when={tr.live()}>
              {(text) => (
                <Text testID="chat-live" class="text-sm text-foreground">
                  {`${text()}▍`}
                </Text>
              )}
            </If>
            <If when={props.undelivered?.()}>
              {(text) => (
                <View testID="chat-undelivered" class="gap-3">
                  <Bubble it={() => undeliveredItem(text())} />
                  <If when={!props.running()}>
                    <Text testID="chat-preparing" class="text-xs text-muted-foreground">
                      {props.compacting?.()
                        ? "对话太长，先压缩上下文，一般不到一分钟，完了接着做…"
                        : "已收到，排队等开跑…"}
                    </Text>
                  </If>
                </View>
              )}
            </If>
            <If when={props.running() && !tr.live()}>
              <View class="flex-row items-center gap-1.5">
                {/* 常驻 + hidden 切换：If 跟文字挂在同一行里切分支会把文字冲掉（nsh 96acc34） */}
                <View class={waitingYou() ? "" : "hidden"}>
                  <Icon name="triangle-alert" color="warning" size={12} strokeWidth={2.5} />
                </View>
                <View class={!waitingYou() && props.background?.() ? "" : "hidden"}>
                  <Icon name="hourglass" color="muted-foreground" size={12} strokeWidth={2} />
                </View>
                <Text testID="chat-working" class={`text-xs ${waitingYou() ? "text-warning-text" : "text-muted-foreground"}`}>
                  {waitingYou()
                    ? props.pending?.() ? "它在等你确认，见下面的卡片" : "它在等你回答上面的问题"
                    : props.background?.()
                      ? `在等后台：${props.background?.()}，回来会接着做`
                      : "Claude 正在干活…"}
                </Text>
              </View>
            </If>
          </View>
        </Scroll>
        <If when={asked()}>
          {(a) => (
            <Button
              testID="chat-asked"
              accessibilityLabel="跳到你问的这条"
              onPress={toAsked}
              class="absolute left-3 right-3 top-2 flex-row items-center gap-2 rounded-lg border border-border bg-popover px-3 py-1.5 shadow-md hover:bg-muted active:bg-muted"
            >
              <Icon name="arrow-up-to-line" size={14} color="muted-foreground" />
              <Text class="shrink-0 text-xs text-muted-foreground">你问的</Text>
              <Text class="flex-1 text-sm text-foreground line-clamp-1">
                {(a().text || "［附件］").replace(/\s+/g, " ")}
              </Text>
            </Button>
          )}
        </If>
        <View class="absolute bottom-3 right-3 gap-2">
          <If when={showTop()}>
            <Button
              testID="chat-to-top"
              accessibilityLabel="滚到顶部"
              onPress={toTop}
              class="h-8 w-8 items-center justify-center rounded-full border border-border bg-background shadow-sm active:bg-muted"
            >
              <Icon name="arrow-up-to-line" size={16} color="foreground" />
            </Button>
          </If>
          <If when={showBottom()}>
            <Button
              testID="chat-to-bottom"
              accessibilityLabel="滚到底部"
              onPress={toBottom}
              class="h-8 w-8 items-center justify-center rounded-full border border-border bg-background shadow-sm active:bg-muted"
            >
              <Icon name="arrow-down-to-line" size={16} color="foreground" />
            </Button>
          </If>
        </View>
      </View>

      <If when={(!props.pending?.() && props.dialog?.()) || null}>
        {(d) => (
          <DialogBar
            d={d}
            alive={props.alive}
            onCancel={() => press("\x1b")}
            onShowTerminal={props.onShowTerminal}
          />
        )}
      </If>
      <If when={props.pending?.()?.form ? props.pending() : null}>
        {(p) => (
          <FormCard
            p={p}
            busy={answering}
            onAnswer={(allow, values) =>
              void answer(allow, undefined, { id: p()?.toolUseId ?? "", values })
            }
          />
        )}
      </If>
      <If when={props.pending?.()?.form ? null : (props.pending?.() ?? null)}>
        {(p) => (
          <ConfirmCard
            p={p}
            busy={answering}
            onAnswer={(allow, edited) => void answer(allow, edited)}
            onShowTerminal={props.onShowTerminal}
          />
        )}
      </If>
      <View class="gap-2">
        <SkillSuggestList s={skills} testID="chat-skills" />
        <View class="flex-row items-end gap-2">
          <Input
            testID="chat-input"
            autoFocus={props.autoFocus}
            multiline
            submitBehavior="submit"
            value={draft()}
            onChange={({ value }) => draft.set(value)}
            onSubmit={() => void submit()}
            onPaste={(e) => void files.paste(e)}
            placeholder={
              props.running()
                ? "接着说（它会在这一步做完后看到）· Shift+回车换行"
                : "接着说… · 回车发送，Shift+回车换行"
            }
            class="max-h-40 min-h-9 flex-1 rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground"
          />
          <SendButton testID="chat-send" disabled={!canSend()} busy={sending()} onPress={() => void submit()} />
        </View>
        <AttachmentList a={files} testID="chat-files" />
        <If when={error()}>
          {(e) => <Text class="text-xs text-destructive">{e()}</Text>}
        </If>
        <If when={props.task()}>
          {(t) => (
            <View testID="chat-status" class="flex-row flex-wrap items-center gap-x-3 gap-y-1.5">
              <Text class="text-xs text-muted-foreground">
                {props.statusText(t())} · {formatTime(t().createdAt)}
                {t().costUsd === null ? "" : ` · $${t().costUsd!.toFixed(2)}`}
              </Text>
              <ModelPicker t={t} />
              <If when={t().contextTokens}>
                {(n) => <ContextMeter used={n()} model={t().model ?? null} />}
              </If>
            </View>
          )}
        </If>
      </View>
    </DropZone>
  );
}
