import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { classify, isMeegleWrite, type ClassifyOptions } from "./classify.js";
import {
  basename,
  lex,
  parseGit,
  simplify,
  unwrap,
  type ParsedGit,
  type Tok,
} from "./shell.js";
import { collectVars, resolveRefspec, type Vars } from "./vars.js";

export interface GuardContext {
  paused: boolean;
  protectedBranches: string[];
  /** 命令执行时的目录（优先用 hook 输入里的 cwd） */
  cwd: string;
  currentBranch: (cwd: string) => Promise<string | null>;
  classifyOptions?: ClassifyOptions;
  /** 能当场问用户（终端里跑的交互式 claude）：Slack 发消息不直接拒，改成弹确认框让你点头 */
  canAsk?: boolean;
  /** 装了 Slack 插件时回来源会话要填的参数；给了就不准再用 reply_slack */
  sourceVia?: string | null;
  /** 这次调用是用 Slack 插件回本任务的来源会话：不用问，直接放行 */
  sourceReply?: boolean;
  /** agentd 自己发的消息也经 Slack 插件（装了插件），带「via Claude」标志 */
  badged?: boolean;
  /** 分析 Meegle 评论的任务：不准自己写 Meegle（发评论、推节点、改字段），回复走 reply_meegle_comment（有代码依据）或由你在卡片上点「发送」 */
  meegleReadOnly?: boolean;
}

/** ask：放不放行交给用户在终端的确认框里定（只在 canAsk 时出现） */
export type GuardDecision =
  | { allow: true; ask?: string; updatedInput?: Record<string, unknown> }
  | { allow: false; reason: string };

const ALLOW: GuardDecision = { allow: true };
const deny = (reason: string): GuardDecision => ({ allow: false, reason });

export const REASONS = {
  paused: "总开关已关闭",
  force: "禁止 force push",
  allOrMirror: "禁止 --all / --mirror 推送",
  unresolved: "无法确定推送目标分支",
  sourceUnclear:
    '推送来源的变量可能为空（会删掉远端分支）或不是提交号：先 C=$(git rev-parse --verify <提交>)，再推 "${C:?}:refs/heads/<分支>"',
  switched: "推送前切换了分支或目录，请显式写出目标分支",
  noVerify: "禁止跳过 pre-push 钩子",
  hooksPath: "禁止改写 git 钩子路径",
  gitConfigEnv: "禁止改写 git 配置环境",
  merge: "合并 PR/MR 需要用户亲自操作",
  slackSend: "Slack 消息只能用 reply_slack 回到当前会话",
  slackSource: (args: string) =>
    `Slack 消息只能回到当前会话：用 Slack 插件的 slack_send_message，${args}，其余参数不要带`,
  replyViaPlugin: (args: string) =>
    `不要用 reply_slack：改用 Slack 插件的 slack_send_message，${args}。插件不可用就用 request_decision 交给用户`,
  slackAsk:
    "要用你的身份在 Slack 发消息（不是回当前会话），确认后才会发出",
  slackAskUnbadged:
    "要用你的身份在 Slack 发消息，这条不会带「via Claude」标志（没走 Slack 插件），确认后才会发出",
  meegleWrite:
    "这个任务不能写 Meegle：代码里明确查到答案的用 reply_meegle_comment 回；其他要回的用 request_decision，suggestion 写回复正文，用户点「发送」才发；推节点、改字段交给用户",
  worktree: "agent 可以用 git worktree add 新开 worktree，但不能移动、删除 worktree，也不能用 EnterWorktree / ExitWorktree 切换",
  branchSwitch: "不能切换分支：任务的 worktree 和分支是派活时定好的",
  protectedBranch: (b: string) => `禁止推送到受保护分支 ${b}`,
} as const;

/** Claude Code 自带的进出 worktree 工具（SDK 里也用 disallowedTools 关掉了，这里兜底） */
export const WORKTREE_TOOLS = new Set(["EnterWorktree", "ExitWorktree"]);

// 放行带显式预期值的 --force-with-lease=<ref>:<sha>（远端被别人更新会拒绝，不会盖掉他人提交）；裸 --force / 裸 --force-with-lease / -f / +refspec 仍禁止
const FORCE_LONG = /^(--force|--force-with-lease|--force-if-includes)$/;
const PUSH_OPTS_WITH_VALUE = new Set([
  "-o",
  "--push-option",
  "--repo",
  "--receive-pack",
  "--exec",
  "--recurse-submodules",
]);

export function matchesBranch(branch: string, pattern: string): boolean {
  const re = new RegExp(
    "^" +
      pattern
        .split("*")
        .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*") +
      "$",
  );
  return re.test(branch);
}

function resolveDir(cwd: string, dir: string): string {
  const d = dir.replace(/^~(?=\/|$)/, process.env.HOME ?? "~");
  return isAbsolute(d) ? d : resolve(cwd, d);
}

interface ShellState {
  cwd: string;
  /** cd 到了看不懂的地方 */
  cwdUncertain: boolean;
  /** 同一条命令里切过分支 */
  branchSwitched: boolean;
  /** 当前这段脚本里的变量赋值，和正在看第几条命令 */
  vars: Vars;
  at: number;
}

const startState = (cwd: string): ShellState => ({
  cwd,
  cwdUncertain: false,
  branchSwitched: false,
  vars: collectVars([]),
  at: 0,
});

async function checkPush(
  git: ParsedGit,
  assigns: Tok[],
  unknownArgs: boolean,
  ctx: GuardContext,
  st: ShellState,
): Promise<GuardDecision> {
  if (git.configKeys.includes("core.hookspath")) return deny(REASONS.hooksPath);
  if (assigns.some((a) => /^GIT_CONFIG/.test(a.value)))
    return deny(REASONS.gitConfigEnv);
  const positional: Tok[] = [];
  let dynamic = false;
  for (let i = 0; i < git.args.length; i++) {
    const t = git.args[i];
    const v = t.value;
    if (v === "--no-verify") return deny(REASONS.noVerify);
    if (FORCE_LONG.test(v) || (/^-[a-zA-Z]+$/.test(v) && v.includes("f")))
      return deny(REASONS.force);
    if (v === "--all" || v === "--mirror" || v === "--branches")
      return deny(REASONS.allOrMirror);
    if (PUSH_OPTS_WITH_VALUE.has(v)) {
      if (git.args[i + 1]?.dynamic) dynamic = true;
      i++;
      continue;
    }
    if (v.startsWith("-")) {
      if (t.dynamic) dynamic = true;
      continue;
    }
    positional.push(t);
  }
  if (dynamic || positional[0]?.dynamic || unknownArgs)
    return deny(REASONS.unresolved);
  const refspecs: string[] = [];
  let sourceOk = true;
  for (const t of positional.slice(1)) {
    const r = resolveRefspec(t, st.vars, st.at);
    if (!r.specs) return deny(REASONS.unresolved);
    refspecs.push(...r.specs);
    if (!r.sourceOk) sourceOk = false;
  }
  if (refspecs.some((r) => r.startsWith("+"))) return deny(REASONS.force);

  let cwd = st.cwd;
  let dirUnknown =
    st.cwdUncertain ||
    git.gitDirSet ||
    assigns.some((a) => /^GIT_(DIR|WORK_TREE)=/.test(a.value));
  for (const d of git.dirs) {
    if (d.dynamic) dirUnknown = true;
    else cwd = resolveDir(cwd, d.value);
  }
  const current = async (): Promise<string | null | "switched"> => {
    if (dirUnknown || st.branchSwitched) return "switched";
    return ctx.currentBranch(cwd);
  };

  const targets: (string | null | "switched")[] = [];
  if (refspecs.length === 0) targets.push(await current());
  for (const r of refspecs) {
    let dst = r.includes(":") ? r.slice(r.indexOf(":") + 1) : r;
    if (dst === "") continue;
    if (dst === "HEAD" || dst === "@") {
      targets.push(await current());
      continue;
    }
    dst = dst.replace(/^refs\/heads\//, "").replace(/^heads\//, "");
    if (dst.startsWith("refs/")) continue; // tag 等非分支
    targets.push(dst);
  }
  for (const target of targets) {
    if (target === "switched") return deny(REASONS.switched);
    if (!target) return deny(REASONS.unresolved);
    if (ctx.protectedBranches.some((p) => matchesBranch(target, p)))
      return deny(REASONS.protectedBranch(target));
  }
  return sourceOk ? ALLOW : deny(REASONS.sourceUnclear);
}

const CHECKOUT_SWITCH_OPTS = /^(-[bB]|--orphan|--detach|-d)$|^-[a-zA-Z]*[bB]/;

/**
 * git checkout 是不是在恢复文件（git checkout -- a.ts、git checkout HEAD~1 -- a.ts、git checkout .）而不是切分支。
 * 没有 -- 时，参数全是已存在的路径才算恢复文件；看不懂的一律按切分支处理。
 */
function restoresFiles(git: ParsedGit, st: ShellState): boolean {
  const args = git.args;
  if (args.some((t) => t.dynamic)) return false;
  if (args.some((t) => CHECKOUT_SWITCH_OPTS.test(t.value))) return false;
  if (args.some((t) => t.value === "--")) return true;
  const positional = args
    .filter((t) => !t.value.startsWith("-"))
    .map((t) => t.value);
  if (positional.length === 0) return false;
  if (st.cwdUncertain || git.gitDirSet || git.dirs.some((d) => d.dynamic))
    return false;
  let cwd = st.cwd;
  for (const d of git.dirs) cwd = resolveDir(cwd, d.value);
  return positional.every((p) => p === "." || existsSync(resolveDir(cwd, p)));
}

async function evalWords(
  words: Tok[],
  assigns: Tok[],
  unknownArgs: boolean,
  ctx: GuardContext,
  st: ShellState,
  depth: number,
): Promise<GuardDecision> {
  if (!words.length) return ALLOW;
  const head = basename(words[0].value);

  if (head === "cd" || head === "pushd") {
    const args = words
      .slice(1)
      .filter(
        (t) =>
          t.value !== "--" && !(head === "pushd" && /^-[nN]$/.test(t.value)),
      );
    const target = args[0];
    if (
      !target ||
      target.dynamic ||
      target.value === "-" ||
      /^[+-]\d+$/.test(target.value)
    )
      st.cwdUncertain = true;
    else {
      st.cwd = resolveDir(st.cwd, target.value);
      st.cwdUncertain = false;
    }
    return ALLOW;
  }
  if (head === "popd") {
    st.cwdUncertain = true;
    return ALLOW;
  }

  const inner = unwrap(words);
  if (inner?.kind === "script")
    // 双引号里的变量由外层先展开，里层看到的赋值不作数
    return evalScript(
      inner.script,
      ctx,
      st,
      depth + 1,
      words.some((t) => t.dynamic),
    );
  if (inner?.kind === "xargs")
    return evalWords(inner.words, assigns, true, ctx, st, depth);

  const values = words.map((t) => t.value);
  if (ctx.meegleReadOnly && isMeegleWrite(values))
    return deny(REASONS.meegleWrite);
  const gh = values.findIndex((v) => basename(v) === "gh");
  if (gh >= 0 && values[gh + 1] === "pr" && values[gh + 2] === "merge")
    return deny(REASONS.merge);
  const glab = values.findIndex((v) => basename(v) === "glab");
  if (glab >= 0 && values[glab + 1] === "mr" && values[glab + 2] === "merge")
    return deny(REASONS.merge);

  const git = parseGit(words);
  if (!git) return ALLOW;
  const envBeforeGit = [
    ...assigns,
    ...words.filter((t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t.value)),
  ];
  if (git.sub === "worktree") {
    const op = git.args.find((t) => !t.value.startsWith("-"));
    // add 放行：只多一个目录，不动已有的；remove / move 会弄没别的任务正在用的目录
    if (!op || op.dynamic || ["remove", "move"].includes(op.value))
      return deny(REASONS.worktree);
    return ALLOW;
  }
  if (git.sub === "switch") return deny(REASONS.branchSwitch);
  if (git.sub === "checkout") {
    if (!restoresFiles(git, st)) return deny(REASONS.branchSwitch);
    return ALLOW;
  }
  if (git.sub === "push")
    return checkPush(git, envBeforeGit, unknownArgs, ctx, st);
  return ALLOW;
}

async function evalScript(
  script: string,
  ctx: GuardContext,
  st: ShellState,
  depth: number,
  opaqueVars = false,
): Promise<GuardDecision> {
  if (depth > 5) return deny(REASONS.unresolved);
  const segs = lex(script);
  const vars = collectVars(segs, opaqueVars);
  for (const [at, seg] of segs.entries()) {
    st.vars = vars;
    st.at = at;
    const { assigns, words } = simplify(seg.tokens);
    const d = await evalWords(words, assigns, false, ctx, st, depth);
    if (!d.allow) return d;
  }
  return ALLOW;
}

export async function evaluate(
  tool: string,
  input: unknown,
  ctx: GuardContext,
): Promise<GuardDecision> {
  const c = classify(tool, input, ctx.classifyOptions);
  if (ctx.paused && c.external) return deny(REASONS.paused);
  // 回本任务的来源会话直接放行（装了插件走插件，没装走 reply_slack），发到别处：
  // 你在终端前（交互式 claude）就弹确认框，你点头才发；SDK 无人值守跑的没人能问，一律拒
  const slackWrite = (ask: string = REASONS.slackAsk): GuardDecision =>
    ctx.canAsk
      ? { allow: true, ask }
      : deny(
          ctx.sourceVia
            ? REASONS.slackSource(ctx.sourceVia)
            : REASONS.slackSend,
        );
  if (ctx.sourceReply) return ALLOW;
  if (tool === "mcp__agent__reply_slack" && ctx.sourceVia)
    return deny(REASONS.replyViaPlugin(ctx.sourceVia));
  // 没装 Slack 插件时这个工具发的不带「via Claude」标志，确认框里说明
  if (tool === "mcp__agent__send_slack_message")
    return ctx.paused ? deny(REASONS.paused) : slackWrite(ctx.badged ? REASONS.slackAsk : REASONS.slackAskUnbadged);
  if (
    c.external &&
    /slack/i.test(tool) &&
    tool.startsWith("mcp__") &&
    !tool.startsWith("mcp__agent__")
  )
    return slackWrite();
  if (WORKTREE_TOOLS.has(tool)) return deny(REASONS.worktree);
  if (tool !== "Bash") return ALLOW;
  if (c.external && /slack\.com\/api|slackctl/.test(c.summary)) {
    const d = slackWrite();
    if (!d.allow) return d;
    // 同一条命令里可能还有 push 之类，照常过一遍；都放行才弹确认
    const rest = await evalScript(
      String((input as { command?: unknown })?.command ?? ""),
      ctx,
      startState(ctx.cwd),
      0,
    );
    return rest.allow ? d : rest;
  }
  const command = String((input as { command?: unknown })?.command ?? "");
  return evalScript(
    command,
    ctx,
    startState(ctx.cwd),
    0,
  );
}
