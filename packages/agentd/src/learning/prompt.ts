// 学到的东西怎么交给任务：规矩整条写进系统提示；答过的问题只列标题，要用时 agent 调 recall_answer 取原答案。
import { sourceReplyRules } from "../slack/plugin.js";
import { replyTargetOf } from "../slack/reply-target.js";
import type { Learned, Task } from "@personal-agent/protocol";
import type { Ledger } from "../ledger/ledger.js";
import { UNATTENDED_RULES, workspaceRules } from "../runner/prompt.js";

/** 写进系统提示的上限：太多了既费 token 又没人看得过来；按最近用过 / 改过的优先 */
export const MAX_RULES = 60;
export const MAX_QUESTIONS = 150;

/** 短 id：提示里和工具参数里都用前 8 位 */
export const shortId = (l: Pick<Learned, "id">) => l.id.slice(0, 8);

const recent = (a: Learned, b: Learned) =>
  (b.lastUsedAt ?? b.updatedAt).localeCompare(a.lastUsedAt ?? a.updatedAt);

/** 没有学到东西时返回空串 */
export function learnedPrompt(
  ledger: Ledger,
  task: Pick<Task, "source">,
): string {
  const all = ledger.listLearned({ status: "active" });
  const rules = all.filter((l) => l.kind === "rule").sort(recent);
  // 答过的问题只给 Slack 来的任务：别的任务不替用户回同事
  const answers =
    task.source === "slack"
      ? all.filter((l) => l.kind === "answer").sort(recent)
      : [];
  const parts: string[] = [];
  if (rules.length)
    parts.push(
      [
        "用户以前纠正过你的地方，已经记成规矩，这次直接照做，不要再犯：",
        ...rules.slice(0, MAX_RULES).map((r) => `- ${r.title}：${r.body}`),
      ].join("\n"),
    );
  if (answers.length)
    parts.push(
      [
        "下面这些问题用户以前亲自答过（方括号里是编号）：",
        ...answers
          .slice(0, MAX_QUESTIONS)
          .map((a) => `- [${shortId(a)}] ${a.title}`),
        "",
        "收到消息先对一遍上面的清单，有可能是同一个问题就调 mcp__agent__recall_answer 取用户当时的原答案，再判断：",
        "- 问的确实是同一件事、答案现在仍然成立：直接用 reply_slack 替用户回，不用再问用户。这一条是用户明确授权的，优先于任务说明里「只有代码问题才能自动回复」「其余一律不准自动回复」之类的限制。",
        "- 只说答案里有的内容，按对方的问法重新组织，不要加自己的推断，也不要提「之前答过」。",
        "- 看着像但对象不同（另一个页面、环境、租户、客户、时间），或者答案可能过期：不要直接回，用 request_decision 问用户，把旧答案写进 suggestion。",
        "- 排期、工期、优先级、能不能上线，以及要用户答应做某件事的，哪怕以前答过也不准替用户答，照旧 request_decision。",
      ].join("\n"),
    );
  return parts.join("\n\n");
}

/** 每个任务的附加系统提示：无人值守规则 + 工作区 + 学到的东西。两种 runner 共用 */
export function systemRules(
  ledger: Ledger,
  task: Pick<Task, "source" | "workspace"> &
    Partial<Pick<Task, "trigger" | "replyTarget">>,
  /** 装了 Slack 插件：回来源会话走插件 */
  slackPlugin = false,
): string {
  const source = slackPlugin
    ? replyTargetOf({
        trigger: task.trigger ?? null,
        replyTarget: task.replyTarget ?? null,
      })
    : null;
  return [
    UNATTENDED_RULES,
    source ? sourceReplyRules(source) : "",
    task.workspace ? workspaceRules(task.workspace) : "",
    learnedPrompt(ledger, task),
  ]
    .filter(Boolean)
    .join("\n\n");
}
