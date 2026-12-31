import { List, Scroll, Text, View, computed, effect, keymap, signal, untracked } from "nsh";
import { AlertDialog, Button, Input, TextView } from "nsh/base";
import type { InputRef, ListRef } from "nsh";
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
import { ActionButton } from "./ActionButton";
import type { Transcript } from "../transcript";
import {
  AttachmentList,
  DropZone,
  SentAttachments,
} from "./AttachmentBar";
import { formatTime, queuedReason, toolLabel } from "../format";
import { Icon } from "./Icon";
import { MD_CLASSES } from "./markdown";
import { ContextMeter } from "./ContextMeter";
import { ModelPicker } from "./ModelPicker";
import { DecisionCard } from "./DecisionCard";
import { SkillSuggestList, createSkillSuggest } from "./SkillSuggest";
import { clock, closedDecisions, decisions, repoMrUrl, upsertTasks } from "../store";
import { refreshWorktrees } from "./WorktreePicker";
import { go, markFreshTask, route } from "../nav";
import { createInputHistory } from "../inputHistory";
import { createOpenState, type OpenState } from "../openState";
import { MarkdownBlock } from "./MarkdownBlock";
import { LinkText } from "./LinkText";
import { linkMarkdown, mrResolver, mrUrlsIn, type MrUrl } from "../links";
import { SendButton } from "./Chrome";
import { ChatRow, type ChatSide } from "./ChatRow";
import { FoldedText, ToolGroup, type ToolCall } from "./ChatTools";
import { TerminalPane } from "./TerminalPane";
import { plain } from "../tool-result";

/** at：这条消息在 transcript 里的时间，用来把已收掉的卡片插回当时的位置 */
export type ChatItem =
  | { kind: "user"; key: string; at: string; text: string; files?: PendingAttachment[] }
  | { kind: "assistant"; key: string; at: string; text: string }
  | { kind: "tools"; key: string; at: string; calls: ToolCall[] }
  /** 能展开的一段：思考过程、后台任务带回来的结果、斜杠命令的输出 */
  | { kind: "folded"; key: string; at: string; title: string; text: string; open?: boolean; mono?: boolean }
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

/** 这一行是谁说的；居中的提示（已打断、上下文已压缩）不属于任何一方 */
export const rowSide = (r: TimelineRow): ChatSide | null =>
  r.kind === "closed" ? "claude" : r.item.kind === "user" ? "user" : r.item.kind === "note" ? null : "claude";

/** 要带头像的行：换了一方说话的第一条 */
export function headRows(rows: readonly TimelineRow[]): Set<string> {
  const out = new Set<string>();
  let prev: ChatSide | null = null;
  for (const r of rows) {
    const side = rowSide(r);
    if (side && side !== prev) out.add(r.key);
    prev = side;
  }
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

/** 展开时看的参数：Bash 是整条命令，其余逐项列出来 */
function toolInput(input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const text =
    typeof i.command === "string"
      ? i.command
      : Object.entries(i)
          .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
          .join("\n");
  return text.length > 8000 ? `${text.slice(0, 8000)}…` : text;
}

const tagText = (raw: string, tag: string) =>
  raw.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))?.[1]?.trim() ?? "";

/** 斜杠命令的输出（/cost、/context 等） */
const commandOutput = (raw: string) =>
  plain(tagText(raw, "local-command-stdout") || tagText(raw, "local-command-stderr")).trim();

/** 终端里会显示的系统消息：命令输出、压缩完成、API 出错正在重试 */
function systemItem(m: Record<string, unknown>, key: string, at: string): ChatItem | null {
  if (m.subtype === "compact_boundary") return { kind: "note", key, at, text: "上下文已压缩" };
  if (m.subtype === "api_error") {
    const e = m.error as { formatted?: unknown; message?: unknown } | undefined;
    const why = str(e?.formatted) || str(e?.message) || "API 出错";
    return { kind: "note", key, at, text: `${why}，正在重试（第 ${String(m.retryAttempt ?? "?")} 次，最多 ${String(m.maxRetries ?? "?")} 次）` };
  }
  const text = m.subtype === "local_command" ? commandOutput(str(m.content)) : "";
  return text ? { kind: "folded", key, at, title: "命令输出", text, open: true, mono: true } : null;
}

/** 用户消息里 claude 自己塞的东西：斜杠命令的回显、系统提醒 */
function userText(raw: string): ChatItem["kind"] | null {
  const t = raw.trim();
  if (
    !t ||
    t.startsWith("<system-reminder>") ||
    t.startsWith("<local-command-std") ||
    t.startsWith("<local-command-caveat>")
  )
    return null;
  if (t.startsWith("[Request interrupted")) return "note";
  return "user";
}

/** 终端里粘贴发出的文字会被 Claude Code 包成 <pasted_content id="…">…</pasted_content id="…">，气泡里只要里面的正文 */
const PASTED_TAG = /<\/?pasted_content(?:\s+id="[^"]*")?>/g;
const unwrapPasted = (raw: string) => raw.replace(PASTED_TAG, "").trim();

/** 图片消息在气泡里的占位，不是你打的字 */
const IMAGE_TEXT = "［图片］";

/** 会话 jsonl 的主线消息 → 对话气泡：连着的工具调用并成一组，工具结果不显示 */
export function toChat(entries: readonly TranscriptEntry[]): ChatItem[] {
  const out: ChatItem[] = [];
  /** 还没等到结果的调用：结果在后面的 user 消息里，按 id 对上 */
  const waiting = new Map<string, ToolCall>();
  const push = (it: ChatItem) => {
    const last = out[out.length - 1];
    if (it.kind === "tools" && last?.kind === "tools")
      last.calls.push(...it.calls);
    else out.push(it);
  };
  for (const e of entries) {
    const m = (e.message ?? {}) as Record<string, unknown>;
    // 会话压缩后插进来的摘要也是 user 消息，但不是你说的话；「上下文已压缩」另有一条系统消息
    if (m.isMeta === true || m.isCompactSummary === true) continue;
    // claude 自己记的时间才是真正发出的时间；e.at 是写进日志的时间，导入的旧会话全是导入那一刻
    const at = str(m.timestamp) || e.at;
    if (m.type === "system") {
      const it = systemItem(m, `${e.seq}-0`, at);
      const last = out[out.length - 1];
      // 一直在重试：只留最新的一条
      if (it && m.subtype === "api_error" && last?.kind === "note" && last.text.includes("正在重试（")) out[out.length - 1] = it;
      else if (it) push(it);
      continue;
    }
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
          return push({ kind: "user", key, at, text: IMAGE_TEXT });
        if (b.type === "tool_result") {
          const call = waiting.get(str(b.tool_use_id));
          if (call) call.result = { block: b, extra: m.toolUseResult, error: b.is_error === true };
          waiting.delete(str(b.tool_use_id));
          return;
        }
        if (b.type !== "text") return;
        const raw = str(b.text);
        if (raw.trimStart().startsWith("<task-notification>"))
          return push({ kind: "folded", key, at, title: `后台任务：${tagText(raw, "summary") || tagText(raw, "status") || "有结果了"}`, text: tagText(raw, "result") });
        const out = commandOutput(raw);
        if (out && raw.trimStart().startsWith("<local-command-std"))
          return push({ kind: "folded", key, at, title: "命令输出", text: out, open: true, mono: true });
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
        else if (b.type === "thinking" && str(b.thinking).trim())
          push({ kind: "folded", key, at, title: "思考过程", text: str(b.thinking).trim() });
        else if (b.type === "tool_use") {
          const call: ToolCall = {
            id: str(b.id) || key,
            name: toolName(str(b.name)),
            summary: toolSummary(str(b.name), b.input),
            input: toolInput(b.input),
          };
          waiting.set(call.id, call);
          push({ kind: "tools", key, at, calls: [call] });
        }
      }
    });
  }
  return out;
}

/** 此刻正在跑的那一步：最后一组工具里还没等到结果的 */
export function runningCall(items: readonly ChatItem[]): ToolCall | null {
  const last = items[items.length - 1];
  return last?.kind === "tools" ? (last.calls.findLast((c) => !c.result) ?? null) : null;
}

/** 卡片是怎么收掉的，一句话 */
export function closedOutcome(d: Decision): string {
  const a = d.answer;
  const quote = (t: string | null | undefined) =>
    t?.trim() ? `：「${t.trim().replace(/\s+/g, " ").slice(0, 120)}」` : "";
  if (d.status === "dismissed" || a?.action === "dismiss") return "你忽略了这张卡";
  switch (a?.action) {
    case "replied":
      return `你已在 ${d.commentTarget ? "Meegle" : "Slack"} 亲自回复${quote(a.text)}，卡片自动收起`;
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
function ClosedDecision(props: { d: () => Decision; mrUrl?: MrUrl; opened: OpenState }) {
  const openKey = () => `closed-${props.d().id}`;
  const open = () => props.opened.isOpen(openKey());
  return (
    <View
      testID={`chat-closed-decision-${props.d().id}`}
      class="gap-2 self-stretch rounded-xl border border-border/60 bg-muted/40 px-3 py-2"
    >
      <Button
        testID={`chat-closed-decision-${props.d().id}-toggle`}
        onPress={() => props.opened.toggle(openKey())}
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
              mrUrl={props.mrUrl}
            />
          </If>
          <If when={props.d().suggestion?.trim()}>
            <MarkdownBlock
              testID={`chat-closed-decision-${props.d().id}-suggestion`}
              label="它建议的回复"
              text={() => props.d().suggestion ?? ""}
              mrUrl={props.mrUrl}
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

/** 代码块右上角的一键复制（内置动作：复制后短暂显示对勾） */
const CODE_ACTIONS = [{ id: "copy", label: "复制代码" }];
/** 复制按钮默认只在悬停时出现，这里常显；右边留出它的位置，免得压住长命令 */
const CHAT_MD_CLASSES = { ...MD_CLASSES, codeBlock: "pr-10", codeBlockHeader: "opacity-100" };

function Bubble(props: {
  it: () => ChatItem;
  /** 这一方连着说的第一条：带头像 */
  head: () => boolean;
  /** 它还在跑：没等到结果的调用是「在跑」，不是断了 */
  running?: () => boolean;
  onHeight?: (height: number) => void;
  opened: OpenState;
  mrUrl?: MrUrl;
}) {
  const it = props.it;
  const text = () => (it() as { text?: string }).text ?? "";
  return (
    <If
      when={it().kind !== "note"}
      else={<Text class="self-center text-xs text-muted-foreground">{`—— ${text()} ——`}</Text>}
    >
      <ChatRow
        id={it().key}
        side={it().kind === "user" ? "user" : "claude"}
        head={props.head()}
        onHeight={(h) => props.onHeight?.(h)}
      >
        <If when={it().kind === "tools"}>
          <ToolGroup
            key_={() => it().key}
            calls={() => (it() as { calls?: ToolCall[] }).calls ?? []}
            running={() => props.running?.() ?? false}
            opened={props.opened}
          />
        </If>
        <If when={it().kind === "folded"}>
          <FoldedText
            testID={`chat-folded-${it().key}`}
            title={() => (it() as { title?: string }).title ?? ""}
            text={text}
            open={(it() as { open?: boolean }).open}
            mono={(it() as { mono?: boolean }).mono}
            opened={props.opened}
          />
        </If>
        <If when={it().kind === "assistant"}>
          <View testID={`chat-bubble-${it().key}`} class="max-w-full rounded-2xl border border-border bg-card px-3 py-2">
            <TextView
              testID={`chat-msg-${it().key}`}
              markdown={linkMarkdown(text(), props.mrUrl)}
              selectable
              links="open"
              classes={CHAT_MD_CLASSES}
              codeBlockActions={CODE_ACTIONS}
            />
          </View>
        </If>
        <If when={it().kind === "user" ? it().at : ""}>
          {(at) => (
            <Text testID={`chat-time-${it().key}`} class="text-xs text-muted-foreground">
              {formatTime(at(), clock())}
            </Text>
          )}
        </If>
        <If when={it().kind === "user"}>
          <View testID={`chat-bubble-${it().key}`} class="max-w-[85%] gap-2 rounded-2xl bg-primary/15 px-3 py-2">
            <If when={text()}>
              <LinkText class="text-sm text-foreground" text={text} mrUrl={props.mrUrl} />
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
        </If>
      </ChatRow>
    </If>
  );
}

/** 框里带编号的选项（「❯ 1. Yes」）：按数字键就是选它。编号要从 1 连着排，免得把正文里的列表当成选项 */
export function dialogOptions(text: string): { key: string; label: string }[] {
  let out: { key: string; label: string }[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(?:❯\s*)?([1-9])\.\s*(\S.*)$/);
    if (!m) continue;
    if (m[1] === "1") out = [];
    if (Number(m[1]) === out.length + 1) out.push({ key: m[1], label: m[2].trim() });
  }
  return out.length >= 2 ? out : [];
}

/** claude 此刻的真实画面，直接嵌在对话里：能看、能点进去按键 */
function LiveScreen(props: { taskId: string; running: () => boolean; onDismiss: () => void }) {
  return (
    <View testID="chat-screen" class="h-80 overflow-hidden rounded-md border border-border bg-background">
      <TerminalPane id={props.taskId} kind="claude" running={props.running} onDismiss={props.onDismiss} />
    </View>
  );
}

/**
 * claude 停在一个框上等你（斜杠命令的面板、画不成表单的 MCP 请求）：不进会话日志，在输入框上面摆一张卡。
 * 有编号选项的给按钮，点了就选；其余的（要打字、要勾选）下面直接是它的画面，就地操作。
 */
function DialogBar(props: {
  d: () => TerminalDialog;
  alive: () => boolean;
  screen: () => boolean;
  onScreen: () => void;
  /** 按键还没送到：先别按别的 */
  busy: () => boolean;
  onPick: (key: string) => Promise<void>;
  onCancel: () => Promise<void>;
}) {
  // 卡片收起的那一下 d() 可能已经是 null
  const options = computed(() => dialogOptions(props.d()?.text ?? ""));
  return (
    <View testID="chat-dialog" class="gap-2 rounded-md border border-warning bg-warning-subtle p-3">
      <View class="flex-row items-center gap-2">
        <Icon name="triangle-alert" size={16} color="warning-text" />
        <Text class="flex-1 text-sm font-semibold text-warning-text">
          {props.d().from ? `MCP「${props.d().from}」弹了个表单在等你填` : "Claude 在等你回答"}
        </Text>
      </View>
      <If when={!props.screen() && props.d().text}>
        {(t) => (
          <Scroll class="max-h-40 rounded border border-border bg-background">
            <Text testID="chat-dialog-text" class="px-2 py-1.5 text-xs text-foreground">
              {t()}
            </Text>
          </Scroll>
        )}
      </If>
      <View class="flex-row flex-wrap items-center gap-2">
        <Each of={options()} key={(o) => o.key}>
          {(o) => (
            <ActionButton
              testID={`chat-dialog-option-${o().key}`}
              disabled={!props.alive() || props.busy()}
              onPress={() => props.onPick(o().key)}
              class="rounded-md bg-primary px-3 py-1 active:opacity-70 disabled:opacity-40"
            >
              <Text class="text-sm text-primary-foreground">{o().label}</Text>
            </ActionButton>
          )}
        </Each>
        <ActionButton
          testID="chat-dialog-cancel"
          disabled={!props.alive() || props.busy()}
          onPress={props.onCancel}
          class="rounded-md bg-control px-3 py-1 active:opacity-70 disabled:opacity-40"
        >
          <Text class="text-sm text-foreground">取消（Esc）</Text>
        </ActionButton>
        <Button testID="chat-dialog-screen" onPress={props.onScreen} class="rounded-md bg-control px-3 py-1 active:opacity-70">
          <Text class="text-sm text-foreground">{props.screen() ? "收起画面" : "在这里操作"}</Text>
        </Button>
      </View>
      <Text class="text-xs text-muted-foreground">答完或取消之前，这里发的话打不进去。</Text>
    </View>
  );
}

/** 这一轮没跑成：把原因原样摆在对话里，就地重新运行。没送到的那句话还在，会一起重发 */
function FailedCard(props: {
  error: () => string;
  undelivered: () => boolean;
  /** claude 还开着（卡在启动界面）：能展开它的画面 */
  alive: () => boolean;
  screen: () => boolean;
  onScreen: () => void;
  busy: () => boolean;
  onRetry: () => Promise<void>;
}) {
  return (
    <View testID="chat-failed" class="gap-2 rounded-md border border-destructive/40 bg-destructive/10 p-3">
      <Text class="text-sm font-semibold text-destructive">{props.undelivered() ? "没跑起来，刚才的话还没送到" : "这一轮出错了"}</Text>
      <Text testID="chat-failed-reason" class="text-xs text-foreground">
        {props.error()}
      </Text>
      <View class="flex-row items-center gap-2">
        <ActionButton testID="chat-failed-retry" disabled={props.busy()} onPress={props.onRetry} class="rounded-md bg-primary px-3 py-1 active:opacity-70 disabled:opacity-40">
          <Text class="text-sm text-primary-foreground">重新运行</Text>
        </ActionButton>
        <If when={props.alive()}>
          <Button testID="chat-failed-screen" onPress={props.onScreen} class="rounded-md bg-control px-3 py-1 active:opacity-70">
            <Text class="text-sm text-foreground">{props.screen() ? "收起画面" : "展开画面"}</Text>
          </Button>
        </If>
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
  onAnswer: (allow: boolean, values: Record<string, unknown>) => Promise<void>;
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
        <ActionButton
          testID="chat-form-accept"
          disabled={props.busy() || !ready()}
          onPress={() => props.onAnswer(true, payload())}
          class="rounded-md bg-primary px-3 py-1 active:opacity-70 disabled:opacity-40"
        >
          <Text class="text-sm text-primary-foreground">同意</Text>
        </ActionButton>
        <ActionButton
          testID="chat-form-decline"
          disabled={props.busy()}
          onPress={() => props.onAnswer(false, {})}
          class="rounded-md bg-control px-3 py-1 active:opacity-70 disabled:opacity-40"
        >
          <Text class="text-sm text-foreground">拒绝</Text>
        </ActionButton>
      </View>
    </View>
  );
}

/** claude 在终端里弹了确认框：在对话里摆出来，点允许 / 拒绝；Slack 消息的正文可以先改了再发 */
function ConfirmCard(props: {
  p: () => PendingConfirm;
  busy: () => boolean;
  onAnswer: (allow: boolean, edited?: string) => Promise<void>;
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
        <ActionButton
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
        </ActionButton>
        <ActionButton
          testID="chat-confirm-deny"
          disabled={props.busy()}
          onPress={() => props.onAnswer(false)}
          class="rounded-md bg-control px-3 py-1 active:opacity-70 disabled:opacity-40"
        >
          <Text class="text-sm text-foreground">拒绝</Text>
        </ActionButton>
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
  // ↑↓ 翻这个对话里你发过的话
  let input: InputRef | null = null;
  const inputFocused = signal(false);
  const composing = signal(false);
  const history = createInputHistory({
    draft,
    setDraft: (v) => {
      draft.set(v);
      // 等新的字进了输入框再挪光标
      setTimeout(() => draft() === v && input?.setSelection(v.length), 0);
    },
    sent: () => {
      const waiting = props.undelivered?.();
      return [...items(), ...(waiting ? [undeliveredItem(waiting)] : [])].flatMap((i) =>
        i.kind === "user" && i.text !== IMAGE_TEXT ? [i.text] : [],
      );
    },
  });
  // 打「/」弹出可调起的 skill
  const skills = createSkillSuggest({
    at: () => ({ task: props.taskId }),
    draft,
    setDraft: (v) => draft.set(v),
    muted: history.browsing,
    // /resume：挑中的会话导入成任务（agentd 带钩子接着它），打开它的对话
    onResume: async (c) => {
      const task = await getApi().importClaudeSession(c.id);
      void refreshWorktrees();
      markFreshTask(task.id);
      go({ name: "task", id: task.id });
    },
  });

  effect(() => {
    // 输入法选字、skill 清单、/resume 挑会话都要用上下键，让给它们
    if (!props.visible() || !inputFocused() || composing() || sending()) return;
    if (skills.picking() || (skills.open() && skills.matches().length > 0)) return;
    const keys = {
      ...(history.canUp() ? { up: history.up } : {}),
      ...(history.canDown() ? { down: history.down } : {}),
    };
    if (Object.keys(keys).length === 0) return;
    return keymap.bind(keys, { when: "always", overFocused: true, repeat: true });
  });

  // 停在底部时跟着新消息滚、往上翻时不动，都由 List 自己管（maintainVisibleContentPosition）；
  // 这里只记停没停在底部：藏起来再露出来、从别处跳回来时要用
  let list: ListRef | null = null;
  let atBottom = true;
  // 离底部这么近就算停在底部
  const END_NEAR = 40;
  // 右下角「到顶 / 到底」按钮：只在离开那一头时出现
  const showTop = signal(false);
  const showBottom = signal(false);
  let scrollY = 0;
  // 点了「滚到底部」，动画还在路上：没到底也不算你翻走了
  let gliding = false;
  // 行里的展开状态：行会被回收，记在这儿
  const opened = createOpenState();
  // 量过的行高：算顶上那条「你问的」盖住了哪几行
  const heights = new Map<string, number>();
  const ROW_GAP = 12;
  // 你发的、已经滚过去的里最近那条，顶上挂一条「你问的」，点了跳回去
  const askedKey = signal<string | null>(null);
  // 跳回某条提问时停的位置：它正好露在顶栏（自身 + 一点余量）下面；滚得比这更下才算「滚过了」
  const ASKED_TOP = 60;
  const toEnd = (animated = false) => {
    atBottom = true;
    list?.scrollToEnd({ animated });
  };

  // 对话要从头看：一页拉完（agentd 每页都要从头扫文件，分页串行拉长对话很慢）；老版本 agentd 每页最多给 500，接着拉
  effect(() => {
    void props.taskId;
    untracked(() => {
      // 切到另一个 worktree / 任务：不管上一个翻到哪，都从最底部看起
      atBottom = true;
      showTop.set(false);
      showBottom.set(false);
      heights.clear();
      scrollY = 0;
      gliding = false;
      askedKey.set(null);
      loadingAll.set(true);
      const step = (): Promise<void> =>
        tr.unloaded() > 0 || tr.log().length === 0
          ? tr
              .loadMore(5000)
              .then(() => (tr.unloaded() > 0 ? step() : undefined))
          : Promise.resolve();
      step()
        .catch((e: unknown) =>
          error.set(
            `加载对话失败：${e instanceof Error ? e.message : String(e)}`,
          ),
        )
        .finally(() => {
          loadingAll.set(false);
          setTimeout(() => atBottom && toEnd(), 0);
        });
    });
  });

  // 在等你（卡片、确认框、表单）：别写「正在干活」
  const waitingYou = () => !!props.awaiting?.() || !!props.pending?.();
  const items = computed(() => toChat(tr.all()));
  // 拼成一个字符串再比：没有新 MR 时值不变，来新消息不用把每条都重新认一遍链接
  const mentionedMrs = computed(() =>
    mrUrlsIn(items().map((i) => ("text" in i ? i.text : ""))).join("\n"),
  );
  const mrUrl = computed(() =>
    mrResolver(mentionedMrs().split("\n").filter(Boolean), repoMrUrl(props.task())),
  );
  const step = computed(() => (props.running() ? runningCall(items()) : null));
  /** 这一轮跑了多久：从你最近一句话算起，不到一分钟不写 */
  const elapsed = computed(() => {
    const from = items().findLast((i) => i.kind === "user")?.at;
    const min = from ? Math.floor((clock().getTime() - Date.parse(from)) / 60_000) : 0;
    return !(min >= 1) ? "" : min < 60 ? `已 ${min} 分钟` : `已 ${Math.floor(min / 60)} 小时 ${min % 60} 分`;
  });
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
  // 消息还没拉到时先空着（显示「加载对话…」），别让已收掉的卡片单独冒出来，看着像对话只有这几张
  const timeline = computed(() =>
    loadingAll() && items().length === 0 ? [] : interleaveClosed(items(), myClosed()),
  );
  const heads = computed(() => headRows(timeline()));
  // 对话流后面还跟着的几行（等你决定的卡片、正在输出、没送到的话、在干活）接着算头像
  const tailSide = computed(() => {
    const last = timeline()[timeline().length - 1];
    return last ? rowSide(last) : null;
  });
  const claudeWasLast = () => tailSide() === "claude" || myDecisions().length > 0;

  const onScroll = (e: {
    offset: { y: number };
    size: { height: number };
    contentSize: { height: number };
  }) => {
    // 页签藏起来时滚动区塌成 0 高：这时的位置不算数，别把「停在哪」改掉
    if (e.size.height <= 0) return;
    const near = e.offset.y + e.size.height >= e.contentSize.height - END_NEAR;
    if (near || e.offset.y < scrollY - 1) gliding = false;
    atBottom = near || gliding;
    showTop.set(e.offset.y > 200);
    showBottom.set(!atBottom);
    scrollY = e.offset.y;
    void pickAsked();
  };
  // 已经整条滚出顶部的提问里，离当前视口最近的那条。没露面的行没有坐标，按行号找
  let picking = false;
  let pickAgain = false;
  const pickAsked = async () => {
    // 滚动时每帧都来：上一次还没量完就只记一笔，量完再补一次
    if (picking) {
      pickAgain = true;
      return;
    }
    picking = true;
    try {
      do {
        pickAgain = false;
        const at = await list?.measureScrollPosition();
        const rows = timeline();
        // 就在最顶上：第一条提问虽然挨着顶边，但没滚过去
        if (!at || scrollY <= 4) {
          askedKey.set(null);
          continue;
        }
        // top：第 i 行的上沿离视口顶多远
        let i = at.index;
        let top = -at.offset;
        while (i < rows.length && top < ASKED_TOP - 4) {
          top += (heights.get(rows[i].key) ?? ASKED_TOP) + ROW_GAP;
          i++;
        }
        askedKey.set(rows.slice(0, i).findLast(isUserRow)?.key ?? null);
      } while (pickAgain);
    } finally {
      picking = false;
    }
  };
  const isUserRow = (r: TimelineRow) => r.kind === "item" && r.item.kind === "user";
  const asked = computed(() => {
    const key = askedKey();
    if (!key) return null;
    const it = items().find((i) => i.key === key);
    return it && it.kind === "user" ? it : null;
  });
  const toAsked = () => {
    const key = askedKey();
    const index = timeline().findIndex((r) => r.key === key);
    if (index < 0) return;
    atBottom = false;
    list?.scrollToIndex({ index, viewOffset: ASKED_TOP, animated: true });
  };
  const toTop = () => {
    atBottom = false;
    list?.scrollToOffset({ offset: 0, animated: true });
  };
  const toBottom = () => {
    gliding = true;
    toEnd(true);
  };
  // 从侧边栏、提醒、搜索又跳到这条对话：id 没变，页面不会重建，要自己回到最底部。
  // 正藏着（在看终端、diff）也先记下，露出来时 onLayout 会贴底；点页签切回来不走 go()，仍停在原处
  effect(() => {
    const r = route();
    if (r.name !== "task" || r.id !== props.taskId) return;
    untracked(() => {
      atBottom = true;
      gliding = false;
      // 之前的滚动可能还有位置没报上来：别拿它跟旧位置比，误判成你又往上翻
      scrollY = 0;
      setTimeout(() => atBottom && toEnd(), 0);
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
      toEnd();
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
  const pressing = signal(false);
  const press = async (keys: string, dialog?: string) => {
    pressing.set(true);
    error.set(null);
    await getApi()
      .sendKeys(props.taskId, keys, dialog)
      .catch((e: unknown) =>
        error.set(
          `按键没发出去：${e instanceof Error ? e.message : String(e)}`,
        ),
      )
      .finally(() => pressing.set(false));
  };
  // 框和失败卡片下面能就地展开 claude 的画面。没有编号选项的框只能在画面里答，默认展开；你手动开合过以你的为准
  const dialog = computed(() => (props.pending?.() ? null : (props.dialog?.() ?? null)));
  const failure = computed(() => {
    const t = props.task();
    return t?.status === "failed" ? (t.error ?? "没有留下原因") : null;
  });
  const screenChoice = signal<boolean | null>(null);
  const hasScreenCard = computed(() => !!dialog() || (!!failure() && props.alive()));
  effect(() => {
    void props.taskId;
    if (!hasScreenCard()) untracked(() => screenChoice.set(null));
  });
  const screenShown = computed(
    () => hasScreenCard() && (screenChoice() ?? (!!dialog() && dialogOptions(dialog()!.text).length === 0)),
  );
  const toggleScreen = () => screenChoice.set(!screenShown());
  const retrying = signal(false);
  const retry = async () => {
    if (retrying()) return;
    retrying.set(true);
    error.set(null);
    try {
      upsertTasks([await getApi().retryTask(props.taskId)]);
    } catch (e) {
      error.set(`重新运行失败：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      retrying.set(false);
    }
  };
  // 按 Esc 打断，先问一句免得误触；它没停下（在跑、排队、压缩、启动）且对话露着时占这个键，弹窗自己的 Esc 优先
  const queued = () => props.task()?.status === "queued";
  // computed：值没变就不重新绑键，免得盖过后开的弹窗、斜杠补全的 Esc
  const interruptible = computed(() => props.running() || queued());
  const stop = async (background: boolean) => {
    error.set(null);
    try {
      if (background) await getApi().stopBackground(props.taskId);
      else await getApi().interrupt(props.taskId);
    } catch (e) {
      error.set(`没有停成：${e instanceof Error ? e.message : String(e)}`);
    }
  };
  let asking = false;
  const confirmInterrupt = async () => {
    if (asking) return;
    asking = true;
    const id = props.taskId;
    // 在等后台时这一轮已经说完，Esc 发给 claude 没有用，要停的是后台活
    const waiting = props.background?.() ?? null;
    const notStarted = queued();
    try {
      const { action } = await AlertDialog.show({
        title: waiting ? "停止等待？" : notStarted ? "停止这个任务？" : "打断 Claude？",
        description: waiting
          ? `后台任务会一起停掉，没跑完的不会保留：${waiting}。对话还在，可以接着说。`
          : notStarted
            ? "它还没开始做这一轮。停下后对话还在，可以重新运行，也可以接着说。"
            : "它会停下手上这一步，已经做完的改动会保留。",
        actions: [
          { id: "cancel", label: waiting || notStarted ? "继续等" : "继续干活", role: "cancel" },
          { id: "interrupt", label: waiting || notStarted ? "停止" : "打断", role: "destructive" },
        ],
        closeOnEscape: true,
      });
      // 弹窗开着时它可能已经跑完，或你切到了别的任务：这时不再停
      if (action !== "interrupt" || props.taskId !== id || !interruptible()) return;
      // 弹窗开着时后台活回来了、或刚转成等后台：和你确认的不是一回事，说一声，不替你停
      if (!!waiting !== !!props.background?.())
        error.set(
          waiting
            ? "没有停：后台任务刚回来，它已经接着做了。要打断再按一次 Esc"
            : "没有打断：它刚做完这一步，在等后台任务。要停再按一次 Esc",
        );
      else void stop(!!waiting);
    } finally {
      asking = false;
    }
  };
  effect(() => {
    // 画面展开时 Esc 是按给它的，不占；光标在输入框里时画面收不到，照样停
    if (!props.visible() || !interruptible() || (screenShown() && !inputFocused())) return;
    // always：光标在输入框里时，不加的话 Esc 会被输入框吃掉
    return keymap.bind("escape", () => void confirmInterrupt(), {
      when: "always",
    });
  });

  // 对话流后面跟着的：等你决定的卡片、正在输出、没送到的话、在干活。不进虚拟列表的行，一直在
  const tail = () => (
    <View class="gap-3">
      <Each of={myDecisions()} key={(d) => d.id}>
        {(d) => (
          <ChatRow id={`decision-${d().id}`} side="claude" head={tailSide() !== "claude" && myDecisions()[0]?.id === d().id}>
            <View
              testID={`chat-decision-${d().id}`}
              class="gap-3 self-stretch rounded-xl border border-primary/40 bg-card"
            >
              <View class="flex-row items-center gap-2 px-4 pt-3">
                <Text class="flex-1 text-sm font-semibold text-foreground">
                  {`等你决定：${d().question}`}
                </Text>
              </View>
              <DecisionCard d={d} embedded mrUrl={mrUrl()} />
            </View>
          </ChatRow>
        )}
      </Each>
      <If when={tr.live()}>
        {(text) => (
          <ChatRow id="live" side="claude" head={!claudeWasLast()}>
            <View class="max-w-full rounded-2xl border border-border bg-card px-3 py-2">
              <Text testID="chat-live" class="text-sm text-foreground">
                {`${text()}▍`}
              </Text>
            </View>
          </ChatRow>
        )}
      </If>
      <If when={props.undelivered?.()}>
        {(text) => (
          <View testID="chat-undelivered" class="gap-3">
            <Bubble it={() => undeliveredItem(text())} opened={opened} head={() => tailSide() !== "user" || claudeWasLast() || !!tr.live()} mrUrl={mrUrl()} />
            <If when={!props.running() && !failure()}>
              <ChatRow id="preparing" side="claude" head>
                <Text testID="chat-preparing" class="text-xs text-muted-foreground">
                  {props.task()?.status === "cancelled"
                    ? "已停下，这句还没发给它。「重新运行」会带上这句；直接发新的就不带了"
                    : props.compacting?.()
                    ? "对话太长，先压缩上下文，一般不到一分钟，完了接着做…"
                    : `已收到，${(props.task() && queuedReason(props.task()!)) ?? "排队等开跑"}…`}
                </Text>
              </ChatRow>
            </If>
          </View>
        )}
      </If>
      <If when={props.running() && !tr.live()}>
        <ChatRow id="working" side="claude" head={!!props.undelivered?.() || !claudeWasLast()}>
          <View class="flex-row items-center gap-1.5">
            {/* 常驻 + hidden 切换：If 跟文字挂在同一行里切分支会把文字冲掉（nsh 96acc34） */}
            <View class={waitingYou() ? "" : "hidden"}>
              <Icon name="triangle-alert" color="warning" size={12} strokeWidth={2.5} />
            </View>
            <View class={!waitingYou() && props.background?.() ? "" : "hidden"}>
              <Icon name="hourglass" color="muted-foreground" size={12} strokeWidth={2} />
            </View>
            <Text testID="chat-working" class={`shrink text-xs line-clamp-1 ${waitingYou() ? "text-warning-text" : "text-muted-foreground"}`}>
              {waitingYou()
                ? props.pending?.() ? "它在等你确认，见下面的卡片" : "它在等你回答上面的问题"
                : props.background?.()
                  ? `在等后台：${props.background?.()}，回来会接着做`
                  : step()
                    ? `正在跑 ${step()!.name}：${step()!.summary}`
                    : "Claude 正在干活…"}
            </Text>
            <Text testID="chat-elapsed" class={`shrink-0 text-xs text-muted-foreground ${elapsed() ? "" : "hidden"}`}>
              {elapsed()}
            </Text>
          </View>
        </ChatRow>
      </If>
    </View>
  );

  return (
    <DropZone a={files} class="flex-1 gap-2">
      <View class="flex-1">
        <View selectable class="flex-1">
          <List
            testID="chat-list"
            ref={(r: ListRef) => (list = r)}
            each={timeline()}
            keyExtractor={(r) => r.key}
            estimatedItemSize={64}
            initialScrollAtEnd
            maintainVisibleContentPosition={{ autoscrollToBottomThreshold: END_NEAR }}
            onScroll={onScroll}
            onLayout={(e) => {
              // 藏着时塌成 0；露出来、改了大小，之前停在底部就继续贴底
              if (e.bounds.size.height > 0 && atBottom) toEnd();
            }}
            class="flex-1"
            contentClass="gap-3 py-3"
            empty={() => <Text class="text-xs text-muted-foreground">{loadingAll() ? "加载对话…" : "还没有对话"}</Text>}
            footer={tail}
          >
            {(r) => (
              <If
                when={r().kind === "closed"}
                else={
                  <Bubble
                    it={() => (r() as Extract<TimelineRow, { kind: "item" }>).item}
                    head={() => heads().has(r().key)}
                    running={props.running}
                    onHeight={(h) => heights.set(r().key, h)}
                    opened={opened}
                    mrUrl={mrUrl()}
                  />
                }
              >
                <ChatRow id={r().key} side="claude" head={heads().has(r().key)} onHeight={(h) => heights.set(r().key, h)}>
                  <ClosedDecision d={() => (r() as Extract<TimelineRow, { kind: "closed" }>).d} opened={opened} mrUrl={mrUrl()} />
                </ChatRow>
              </If>
            )}
          </List>
        </View>
        <If when={asked()}>
          {(a) => (
            <Button
              testID="chat-asked"
              accessibilityLabel="跳到你问的这条"
              onPress={toAsked}
              class="absolute left-0 right-0 top-0 flex-row items-center gap-2 rounded-b-lg border border-border bg-popover px-3 py-1.5 shadow-md hover:bg-muted active:bg-muted"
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

      <If when={dialog()}>
        {(d) => (
          <DialogBar
            d={d}
            alive={props.alive}
            screen={screenShown}
            onScreen={toggleScreen}
            busy={pressing}
            onPick={(key) => press(key, d()?.at)}
            onCancel={() => press("\x1b")}
          />
        )}
      </If>
      <If when={failure()}>
        {(e) => (
          <FailedCard
            error={e}
            undelivered={() => !!props.undelivered?.()}
            alive={props.alive}
            screen={screenShown}
            onScreen={toggleScreen}
            busy={retrying}
            onRetry={retry}
          />
        )}
      </If>
      <If when={screenShown()}>
        <LiveScreen taskId={props.taskId} running={props.running} onDismiss={toggleScreen} />
      </If>
      <If when={props.pending?.()?.form ? props.pending() : null}>
        {(p) => (
          <FormCard
            p={p}
            busy={answering}
            onAnswer={(allow, values) =>
              answer(allow, undefined, { id: p()?.toolUseId ?? "", values })
            }
          />
        )}
      </If>
      <If when={props.pending?.()?.form ? null : (props.pending?.() ?? null)}>
        {(p) => (
          <ConfirmCard
            p={p}
            busy={answering}
            onAnswer={(allow, edited) => answer(allow, edited)}
          />
        )}
      </If>
      <View class="gap-2">
        <SkillSuggestList s={skills} testID="chat-skills" />
        <View class="flex-row items-end gap-2">
          <Input
            testID="chat-input"
            ref={(r: InputRef) => (input = r)}
            onFocus={() => inputFocused.set(true)}
            onBlur={() => inputFocused.set(false)}
            onSelectionChange={history.onSelection}
            onCompositionChange={(e) => composing.set(e.composing)}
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
          <SendButton testID="chat-send" disabled={!canSend()} busy={sending()} onPress={() => submit()} />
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
