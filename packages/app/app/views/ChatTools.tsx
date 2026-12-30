import { Text, View, computed } from "nsh";
import { Button } from "nsh/base";
import type { OpenState } from "../openState";
import { resultDiffs, resultText } from "../tool-result";
import { Disclosure } from "./Chrome";
import { LinkText } from "./LinkText";

/** 一个文件的改动：行首是 + / - / 空格，和 diff 一样 */
export interface ChatDiff {
  file: string;
  add: number;
  del: number;
  lines: string[];
}

/** 一次工具调用；result 还没有就是还在跑（或那一轮断了） */
export interface ToolCall {
  id: string;
  name: string;
  summary: string;
  /** 命令 / 参数原文，展开时看 */
  input: string;
  result?: { block: unknown; extra: unknown; error: boolean };
}

/** 没展开时露出几行：和终端里一样先看个大概 */
const PREVIEW_LINES = 4;
const PREVIEW_DIFF_LINES = 8;

const lineClass = (l: string) =>
  l.startsWith("+") ? "bg-success/10 text-success-text" : l.startsWith("-") ? "bg-destructive/10 text-destructive" : "text-muted-foreground";

function DiffLines(props: { d: () => ChatDiff; full: () => boolean }) {
  const shown = () => (props.full() ? props.d().lines : props.d().lines.slice(0, PREVIEW_DIFF_LINES));
  return (
    <View class="overflow-hidden rounded border border-border bg-background">
      <View class="flex-row items-center gap-2 border-b border-border px-2 py-1">
        <Text class="flex-1 text-xs text-foreground line-clamp-1">{props.d().file}</Text>
        <Text class="text-xs text-success-text">{`+${props.d().add}`}</Text>
        <Text class="text-xs text-destructive">{`-${props.d().del}`}</Text>
      </View>
      <Each of={shown()} key={(_, i) => i}>
        {(l) => <Text class={`px-2 font-mono text-xs ${lineClass(l())}`}>{l() || " "}</Text>}
      </Each>
    </View>
  );
}

/** 一次调用：一行摘要 + 输出开头几行，点一下看完整的命令和输出 */
function ToolRow(props: { c: () => ToolCall; running: () => boolean; opened: OpenState }) {
  const fullKey = () => `tool-${props.c().id}`;
  const full = () => props.opened.isOpen(fullKey());
  const toggle = () => props.opened.toggle(fullKey());
  const diffs = computed(() => resultDiffs(props.c().result?.extra));
  const output = computed(() => (props.c().result ? resultText(props.c().result!.block) : ""));
  const lines = computed(() => (output() ? output().split("\n") : []));
  const hidden = () =>
    diffs().length > 0
      ? diffs().reduce((n, d) => n + Math.max(0, d.lines.length - PREVIEW_DIFF_LINES), 0)
      : Math.max(0, lines().length - PREVIEW_LINES);
  const failed = () => props.c().result?.error === true;
  // 改文件的看 diff 就够了，那句「已更新」不用再显示；出错了一定要看到原文
  const showOutput = () => diffs().length === 0 || failed();
  return (
    <View testID={`tool-${props.c().id}`} class="gap-1">
      <Button testID={`tool-${props.c().id}-toggle`} onPress={toggle} class="flex-row items-start gap-1.5 active:opacity-60">
        <View class="pt-0.5">
          <Disclosure open={full()} />
        </View>
        <Text class={`flex-1 text-xs text-muted-foreground ${full() ? "" : "line-clamp-1"}`}>
          <Text class="font-medium text-foreground">{props.c().name}</Text>
          {`  ${full() ? props.c().input : props.c().summary}`}
        </Text>
        <Text class={`shrink-0 text-xs ${failed() ? "text-destructive" : "text-muted-foreground"}`}>
          {failed() ? "出错" : props.c().result ? "" : props.running() ? "在跑…" : "没有结果"}
        </Text>
      </Button>
      <If when={props.c().result}>
        <View class="gap-1 pl-4">
          <Each of={diffs()} key={(d, i) => `${i}-${d.file}`}>
            {(d) => <DiffLines d={d} full={full} />}
          </Each>
          <If when={showOutput()}>
            <LinkText
              testID={`tool-${props.c().id}-output`}
              class={`font-mono text-xs ${failed() ? "text-destructive" : "text-muted-foreground"}`}
              text={() => (output() ? (full() ? output() : lines().slice(0, PREVIEW_LINES).join("\n")) : "（没有输出）")}
            />
          </If>
          <If when={!full() && hidden() > 0}>
            <Button testID={`tool-${props.c().id}-more`} onPress={toggle} class="self-start active:opacity-60">
              <Text class="text-xs text-primary">{`还有 ${hidden()} 行`}</Text>
            </Button>
          </If>
        </View>
      </If>
    </View>
  );
}

/** 连着的几次工具调用收成一行；点开逐条看命令、输出和改动 */
export function ToolGroup(props: { key_: () => string; calls: () => ToolCall[]; running: () => boolean; opened: OpenState }) {
  const openKey = () => `tools-${props.key_()}`;
  const open = () => props.opened.isOpen(openKey());
  const calls = props.calls;
  const errors = () => calls().filter((c) => c.result?.error).length;
  const names = () => [...new Set(calls().map((c) => c.name))].join("、");
  return (
    <View class="gap-1 self-stretch">
      <Button testID={openKey()} onPress={() => props.opened.toggle(openKey())} class="max-w-full flex-row items-center gap-1.5 self-start active:opacity-60">
        <Disclosure open={open()} />
        <Text class="shrink text-xs text-muted-foreground line-clamp-1">
          {calls().length === 1 ? `${calls()[0].name}  ${calls()[0].summary}` : `用了 ${calls().length} 次工具：${names()}`}
        </Text>
        <Text class={`shrink-0 text-xs text-destructive ${errors() ? "" : "hidden"}`}>{calls().length === 1 ? "出错" : `${errors()} 次出错`}</Text>
      </Button>
      <If when={open()}>
        <View class="gap-2 rounded-md bg-muted px-3 py-2">
          <Each of={calls()} key={(c, i) => c.id || i}>
            {(c) => <ToolRow c={c} running={props.running} opened={props.opened} />}
          </Each>
        </View>
      </If>
    </View>
  );
}

/** 能收起的一段文字：思考过程、后台任务带回来的结果、斜杠命令的输出 */
export function FoldedText(props: { testID: string; title: () => string; text: () => string; open?: boolean; mono?: boolean; opened: OpenState }) {
  const open = () => props.opened.isOpen(props.testID, props.open ?? false);
  return (
    <View class="gap-1 self-stretch">
      <Button testID={props.testID} disabled={!props.text()} onPress={() => props.opened.toggle(props.testID)} class="max-w-full flex-row items-center gap-1.5 self-start active:opacity-60">
        <Disclosure open={open() && !!props.text()} />
        <Text class="shrink text-xs text-muted-foreground line-clamp-1">{props.title()}</Text>
      </Button>
      <If when={open() && props.text()}>
        <View class="rounded-md bg-muted px-3 py-2">
          <LinkText testID={`${props.testID}-text`} class={`text-xs text-foreground ${props.mono ? "font-mono" : ""}`} text={props.text} />
        </View>
      </If>
    </View>
  );
}
