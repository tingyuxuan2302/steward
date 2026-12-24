import { existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { classify, type ClassifyOptions } from "./classify.js";
import {
  basename,
  lex,
  parseGit,
  simplify,
  unwrap,
  type ParsedGit,
  type Tok,
} from "./shell.js";

export interface GuardContext {
  paused: boolean;
  protectedBranches: string[];
  /** 命令执行时的目录（优先用 hook 输入里的 cwd） */
  cwd: string;
  currentBranch: (cwd: string) => Promise<string | null>;
  classifyOptions?: ClassifyOptions;
  /** 能当场问用户（终端里跑的交互式 claude）：Slack 发消息不直接拒，改成弹确认框让你点头 */
  canAsk?: boolean;
}

/** ask：放不放行交给用户在终端的确认框里定（只在 canAsk 时出现） */
export type GuardDecision =
  | { allow: true; ask?: string }
  | { allow: false; reason: string };

const ALLOW: GuardDecision = { allow: true };
const deny = (reason: string): GuardDecision => ({ allow: false, reason });

export const REASONS = {
  paused: "总开关已关闭",
  force: "禁止 force push",
  allOrMirror: "禁止 --all / --mirror 推送",
  unresolved: "无法确定推送目标分支",
  switched: "推送前切换了分支或目录，请显式写出目标分支",
  noVerify: "禁止跳过 pre-push 钩子",
  hooksPath: "禁止改写 git 钩子路径",
  gitConfigEnv: "禁止改写 git 配置环境",
  merge: "合并 PR/MR 需要用户亲自操作",
  slackSend: "Slack 消息只能用 reply_slack 回到当前会话",
  slackAsk:
    "要用你的身份在 Slack 发消息（不是 reply_slack 回当前会话），确认后才会发出",
  slackPlugin:
    "Slack 插件发出的消息会带 Claude 署名，改用 mcp__agent__send_slack_message 发（参数相同：channel_id、message、thread_ts）",
  worktree: "worktree 由用户派活时指定，agent 不能新开、移动或删除 worktree",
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
}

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
    if (t.dynamic) dynamic = true;
    if (v === "--no-verify") return deny(REASONS.noVerify);
    if (FORCE_LONG.test(v) || (/^-[a-zA-Z]+$/.test(v) && v.includes("f")))
      return deny(REASONS.force);
    if (v === "--all" || v === "--mirror" || v === "--branches")
      return deny(REASONS.allOrMirror);
    if (PUSH_OPTS_WITH_VALUE.has(v)) {
      i++;
      continue;
    }
    if (v.startsWith("-")) continue;
    positional.push(t);
  }
  if (dynamic || unknownArgs) return deny(REASONS.unresolved);
  const refspecs = positional.slice(1).map((t) => t.value);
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
  return ALLOW;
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
    return evalScript(inner.script, ctx, st, depth + 1);
  if (inner?.kind === "xargs")
    return evalWords(inner.words, assigns, true, ctx, st, depth);

  const values = words.map((t) => t.value);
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
    if (!op || op.dynamic || ["add", "remove", "move"].includes(op.value))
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
): Promise<GuardDecision> {
  if (depth > 5) return deny(REASONS.unresolved);
  for (const seg of lex(script)) {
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
  // Slack 只允许通过我们自己的 reply_slack 发，目标由任务决定
  // 你在终端前（交互式 claude）就弹确认框，你点头才发；SDK 无人值守跑的没人能问，一律拒
  const slackWrite = (): GuardDecision =>
    ctx.canAsk
      ? { allow: true, ask: REASONS.slackAsk }
      : deny(REASONS.slackSend);
  // 插件的发消息会自动加「Sent using @Claude」：拦下，让它换我们自己的工具发
  if (/^mcp__.*slack.*__slack_(send|schedule)_message$/.test(tool))
    return deny(REASONS.slackPlugin);
  if (tool === "mcp__agent__send_slack_message")
    return ctx.paused ? deny(REASONS.paused) : slackWrite();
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
      { cwd: ctx.cwd, cwdUncertain: false, branchSwitched: false },
      0,
    );
    return rest.allow ? d : rest;
  }
  const command = String((input as { command?: unknown })?.command ?? "");
  return evalScript(
    command,
    ctx,
    { cwd: ctx.cwd, cwdUncertain: false, branchSwitched: false },
    0,
  );
}
