// 把 agent 工具包成进程内 MCP 服务（工具名为 mcp__agent__<name>）。
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { approvalLinkHint, approvalObjects } from "../approval/settings.js";
import { recallAnswer } from "../learning/learner.js";
import { replyMeegleComment } from "../meegle/reply.js";
import {
  addTodo,
  completeTodo,
  listWorktreesTool,
  proposeDev,
  replySlack,
  sendSlackMessage,
  requestDecision,
  useWorktree,
  waitForApproval,
  waitForReply,
  watchMr,
  type AgentToolContext,
} from "./tools.js";

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const fail = (e: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: `失败：${e instanceof Error ? e.message : String(e)}`,
    },
  ],
  isError: true,
});

export function agentToolServer(ctx: AgentToolContext) {
  return createSdkMcpServer({
    name: "agent",
    version: "0.1.0",
    tools: [
      tool(
        "reply_slack",
        "没装 Slack 插件时用；系统提示里有「回本任务的 Slack 来源会话」一节就按那一节用插件发。在本任务的 Slack 会话里以用户身份回复：Slack 触发的任务回到触发消息（私信直接回，频道里回在线程中），派活时绑定了 Slack 消息的回到那条消息的线程。也用它向提问的人反问。只能发到这个会话；没有会话时会报错。Slack 触发的任务里，如果用户本人已经在那条消息之后亲自回复了，就不会发出，并告诉你不要再回。",
        {
          text: z
            .string()
            .min(1)
            .describe("要发出的回复，简洁、对方能直接看懂"),
        },
        async (args) => replySlack(ctx, args).then(text, fail),
      ),
      // 只有 Meegle 评论触发的任务才有
      ...(ctx.ledger.getTask(ctx.task.id)?.commentTarget
        ? [
            tool(
              "reply_meegle_comment",
              "以用户身份直接回复触发本任务的 Meegle 评论，不经用户确认。只用于：对方问的是代码里能查到的事实，而且你在代码里明确查到了答案。推断的、线上环境和数据的、排期、承诺、是不是缺陷、修不修，一律用 request_decision。开头自动 @ 找用户的人；用户已经亲自回过、或这批评论已经回过一条时不会发。",
              {
                text: z
                  .string()
                  .min(1)
                  .describe("回复正文，先说结论，口语、简短；不要写 @"),
                evidence: z
                  .array(
                    z.object({
                      file: z.string().min(1).describe("代码文件的绝对路径"),
                      ref: z
                        .string()
                        .optional()
                        .describe("看的是哪个分支，如 origin/master；看的是磁盘上的文件就不填"),
                      quote: z
                        .string()
                        .min(1)
                        .describe("从这个文件原样抄的、能证明结论的代码，要连续，不要省略"),
                    }),
                  )
                  .min(1)
                  .max(5)
                  .describe("代码依据，逐条核对原文，对不上不会发"),
              },
              async (args) => replyMeegleComment(ctx, args).then(text, fail),
            ),
          ]
        : []),
      tool(
        "send_slack_message",
        "以用户本人身份在 Slack 发消息：私信别人（channel_id 填对方用户 ID 或私信频道 ID）、发到某个频道、或回到某个线程（带 thread_ts）。这是备用：对外发 Slack 消息默认用 Slack 插件的 slack_send_message，会话里没有这个工具时才用它。回本任务来源会话不要用它。发私信后对方回了会自动接着这个会话叫你继续。",
        {
          channel_id: z
            .string()
            .min(1)
            .describe("发到哪：用户 ID（U 开头，发私信）或频道 ID（C/D/G 开头）"),
          message: z.string().min(1).describe("消息正文，Slack mrkdwn"),
          thread_ts: z
            .string()
            .optional()
            .describe("回到某个线程时填线程根消息的 ts"),
        },
        async (args) => sendSlackMessage(ctx, args).then(text, fail),
      ),
      tool(
        "recall_answer",
        "取用户以前亲自给出的答案原文。系统提示里列出的「用户以前亲自答过」的问题，有可能和眼前的是同一个时，用编号来取；一次可以取几条比对。",
        {
          ids: z
            .array(z.string().min(4))
            .min(1)
            .max(5)
            .describe("清单方括号里的编号"),
        },
        async (args) =>
          Promise.resolve()
            .then(() => recallAnswer(ctx.ledger, args.ids))
            .then(text, fail),
      ),
      tool(
        "request_decision",
        "把定不了的事交给用户决定（例如排期、优先级、承诺，或者查不到确定答案）。调用后立即结束本轮。",
        {
          question: z.string().min(1).describe("需要用户决定的问题，一句话"),
          context: z.string().describe("背景：原消息说了什么、你查到了什么"),
          suggestion: z
            .string()
            .optional()
            .describe("你建议的回复原文或做法；用户可一键采纳发送"),
          notify: z
            .boolean()
            .optional()
            .describe(
              "是否给用户发 Slack 提醒，默认 true；只是记一笔的事传 false",
            ),
        },
        async (args) => requestDecision(ctx, args).then(text, fail),
      ),
      tool(
        "wait_for_reply",
        "任务还没做完、要等别人回话才能继续时调用（例如在 Slack 上问了对方要数据、要确认）：本轮结束后任务记为「等待回复」而不是「已完成」。对方在本任务的 Slack 会话里回了会自动叫你接着做。调用后结束本轮；不要再为同一件事 add_todo。",
        {
          who: z.string().min(1).max(20).describe("在等谁，例如「小林」"),
          about: z
            .string()
            .min(1)
            .max(60)
            .describe(
              "等对方给什么，一句话，例如「给一个有画像的客户编号，用来验角色名展示」",
            ),
        },
        async (args) => waitForReply(ctx, args).then(text, fail),
      ),
      tool(
        "wait_for_approval",
        "提交了审批（拿到审批单链接，例如建/改权限点、策略、菜单），要等审批通过才能接着做（挂菜单、发布、推进需求状态等）时调用：本轮结束后任务记为「等待回复」，agentd 每分钟查一次审批单，有结果了会接着这个会话叫你继续，并带上审批人和审批意见。不要再为「等审批 / 催审批」add_todo。调用后结束本轮。",
        {
          url: z
            .string()
            .min(1)
            .describe(`审批单链接，${approvalLinkHint()}`),
          about: z
            .string()
            .min(1)
            .max(60)
            .describe(
              "等的是什么、通过后要做什么，一句话，例如「order.reopen_manage，通过后挂菜单并发 HK canary」",
            ),
          business: z
            .string()
            .min(1)
            .optional()
            .describe(
              `${approvalObjects() ? `在 ${approvalObjects()!.server} 提交的审批再传：提交时用的业务 key（${approvalObjects()!.businesses.join("、")}）` : "没有配置对象查询，不用传"}。审批系统查不了时按对象状态兜底`,
            ),
          keys: z
            .array(z.string().min(1))
            .max(20)
            .optional()
            .describe(
              "和 business 一起传：这张单里改动的对象 key，如 [\"order.reopen_manage\"]；菜单写 objectKey（组 key/节点 key）",
            ),
        },
        async (args) => waitForApproval(ctx, args).then(text, fail),
      ),
      tool(
        "watch_mr",
        "提了 GitLab MR（任何仓库、任何目标分支）后立刻调用，一个 MR 登记一次。agentd 每 2 分钟查一次：MR 流水线、合入、合入后的流水线、各环境的部署。部署成功后接着这个会话叫你去 Meegle 推进状态、写评论；失败或被关闭也会叫你。调用后可以继续本轮。",
        {
          url: z.string().min(1).describe("MR 链接"),
          deploys: z
            .array(
              z.object({
                env: z
                  .string()
                  .regex(/^(release|saas|tor|nightly|sit|canary)\d*$/)
                  .describe("环境，和部署分支 / 标签的前缀一致，例如 release、saas、sit、canary3"),
                regions: z
                  .array(z.enum(["hk", "us", "sg", "jp"]))
                  .min(1)
                  .describe("这个环境要发的地区，按用户说的或需求判断，只发美国就只填 us；不分地区的填 hk"),
              }),
            )
            .max(6)
            .describe(
              "合入后代码会部署到哪些环境。目标分支是 release / saas / sit / canary 就填它自己；合进主分支的，填这个仓库主分支接下来会发的环境（例如先 sit 再 release，都填）；合进集成分支的填它的验收环境。合进别的功能分支、不会触发部署的填空数组，合入就算完",
            ),
          apps: z
            .array(z.string().min(1))
            .max(20)
            .describe(
              "受影响、需要部署的应用名，和部署 job 名里的一致，例如 shop、shop-next、admin；只改了共享包就填受影响的应用。仓库不分应用时填空数组",
            ),
          item_ids: z
            .array(z.string().regex(/^\d{6,}$/))
            .max(20)
            .optional()
            .describe("这个 MR 对应的 Meegle 需求 / 缺陷号，有几个填几个；不传就按当前分支 / 会话认"),
        },
        async (args) => watchMr(ctx, args).then(text, fail),
      ),
      tool(
        "add_todo",
        "把要用户本人动手去做的事记进他的待办（例如录屏、找人确认、去某个页面操作）。不需要用户拍板，只是别让这件事丢了。调用后可以继续本轮。不要用它提醒用户去处理 request_decision / propose_dev 发出的卡片：卡片已经在他面前了，再记一条只会让他重复处理。",
        {
          title: z
            .string()
            .min(1)
            .max(40)
            .describe(
              "要做什么、为谁，一句话，例如「用 iPhone 16 模拟器录 demo-app 手机端素材发给小黄」",
            ),
          detail: z
            .string()
            .max(200)
            .optional()
            .describe(
              "只写用户动手时要用到的：入口/链接、测试数据（ID、账号）、交付物或回给谁，最多 3 行。不写你的分析、背景、推理过程，不重复 title",
            ),
          due: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/)
            .optional()
            .describe("对方给了截止日期时填 YYYY-MM-DD"),
          replaceId: z
            .string()
            .optional()
            .describe(
              "本会话已有待办、这次是同一件事的新进展时填它的 id：title/detail 整条替换成你传的最新版本",
            ),
          separate: z
            .boolean()
            .optional()
            .describe(
              "本会话已有待办、但这次是另一件新的事时传 true，新记一条",
            ),
        },
        async (args) => addTodo(ctx, args).then(text, fail),
      ),
      tool(
        "complete_todo",
        "待办里的事已经由你替用户做完了（例如用户让你代发回复、你发出去了；让你去某个页面操作、你操作完了）时调用，直接勾掉那条待办。不要在最终回复里写「待办里那条可以勾掉了」让用户自己去勾。只在事情确实做完时调用；用户本人还要动手的部分没做完就不要勾。",
        {
          id: z
            .string()
            .optional()
            .describe("要勾掉的待办 id（add_todo 返回的）。本会话只有一条未完成待办时可以不填"),
        },
        async (args) => completeTodo(ctx, args).then(text, fail),
      ),
      tool(
        "list_worktrees",
        "列出本机各仓库的 worktree：路径、分支、分支里的 Meegle 需求号、最近提交、未提交文件数；★ 标出本会话之前用过的。用来判断消息说的是哪个分支上的功能。",
        {
          query: z
            .string()
            .optional()
            .describe(
              "关键词粗筛（需求号、模块名、分支名片段），空格分隔任一命中；不传列全部",
            ),
        },
        async (args) => listWorktreesTool(ctx, args).then(text, fail),
      ),
      tool(
        "use_worktree",
        "认定本会话说的是某个 worktree 上的功能：记下来让后续消息沿用。代码问答查这个目录（只读）。",
        {
          path: z
            .string()
            .min(1)
            .describe("list_worktrees 给出的 worktree 绝对路径"),
        },
        async (args) => useWorktree(ctx, args).then(text, fail),
      ),
      tool(
        "propose_dev",
        "消息需要改代码时，先提议在哪个 worktree 开发、怎么改，交给用户确认；确认后会在那里另起任务开发。方案里还有要用户拍板的事放进 openQuestions。调用后立即结束本轮，不要改任何文件。",
        {
          worktree: z
            .string()
            .optional()
            .describe("在已有的需求 worktree 里开发：它的绝对路径"),
          newWorktree: z
            .object({
              repo: z
                .string()
                .min(1)
                .describe("主仓目录名，例如 shop-admin"),
              branch: z
                .string()
                .min(1)
                .describe("新分支名，按该仓库的命名习惯"),
            })
            .optional()
            .describe(
              "没有合适的已有 worktree 时：用户确认后由 agentd 基于最新远端主分支新开（目录 agentd 定），你不要自己 git worktree add",
            ),
          question: z
            .string()
            .min(1)
            .describe(
              "一句话：要用户确认什么，例如「在 shop-onboarding 里修订单详情页的备注字段？」",
            ),
          context: z
            .string()
            .describe(
              "原消息要点；为什么判定是这个 worktree（需求号、分支、改过的文件等依据）",
            ),
          plan: z
            .string()
            .min(1)
            .describe(
              "打算怎么改：改哪些文件、改成什么、怎么验证；用户可以改过再确认",
            ),
          openQuestions: z
            .array(
              z.object({
                question: z
                  .string()
                  .min(1)
                  .describe(
                    "一句话问题，例如「跟进表单的拖拽排序要不要一起改成同样的规则？」",
                  ),
                options: z
                  .array(z.string().min(1))
                  .max(4)
                  .optional()
                  .describe(
                    "这个问题的 2~4 个候选答案，要和问题本身对应、能直接当决定用，推荐的放第一个并在末尾标「（推荐）」。例如「一起改（推荐）」「只改关闭原因页」，不要千篇一律给「改 / 不改」。答案只能开放填写时不传。用户总能不选、自己写",
                  ),
              }),
            )
            .max(5)
            .optional()
            .describe(
              "除了「在这里开发」之外还要用户拍板的事（像 AskUserQuestion 那样：每条一个问题 + 针对它的候选答案）。用户确认开发时必须逐条回答，答案会交给开发任务。有这类问题必须放在这里，不要只写在 plan 或你的总结里",
            ),
          blockers: z
            .array(
              z.object({
                question: z
                  .string()
                  .min(1)
                  .describe(
                    "一句话说清卡在哪、要怎么解决，例如「技术文档 403 打不开，列表和变更记录的接口从哪拿？」",
                  ),
                options: z
                  .array(z.string().min(1))
                  .max(3)
                  .optional()
                  .describe(
                    "怎么拿到的 1~3 个候选做法，推荐的放第一个并标「（推荐）」，例如「我去找 xx 要接口文档贴给你（推荐）」「先帮我申请文档权限」。「先什么都不做，等我指示」会自动补上，不要自己写",
                  ),
              }),
            )
            .max(3)
            .optional()
            .describe(
              "卡住开发、要先解决的阻塞：没有接口文档、文档打不开（403 / 无权限）、缺接口或模板 ID、设计稿打不开等。有阻塞时用户不能确认开发，会先告诉你怎么解决；这时 openQuestions 只留不依赖接口的问题，依赖接口的等拿到接口后重新提案再问",
            ),
          notify: z
            .boolean()
            .optional()
            .describe("是否给用户发 Slack 提醒，默认 true"),
        },
        async (args) => proposeDev(ctx, args).then(text, fail),
      ),
    ],
  });
}
