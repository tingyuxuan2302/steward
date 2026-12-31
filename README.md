# Steward

Steward 是一个常驻在 Mac 上的私人工作助理：后台服务 `agentd` 用 [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk) 执行任务，[NSH](https://nsh.dev) 写的原生客户端负责派活、看流水、拍板。

- 所有对外动作（发消息、git push、浏览器点击、MCP 写操作）发起前先记账，结束后回填结果，可追溯。
- 护栏分两层：执行前解析命令（PreToolUse hook），执行时由注入的 git `pre-push` 钩子兜底。
- 具体工作流（剧本）与凭据不在本仓库，放在你自己的 `~/.personal-agent/`。

## 护栏

**会被拒绝的**：推送到受保护分支（默认 `master`、`main`、`release*`、`sit*`）、force push、`--all` / `--mirror`、`--no-verify`、
改写 `core.hooksPath` 或 `GIT_CONFIG_*`、推送目标分支看不清（同一条命令里直接赋值的变量能认）、推送来源的变量可能为空或不能确认是提交号、同一条命令里先切分支 / 换目录再裸推送、`gh pr merge` / `glab mr merge`；
总开关关闭时，一切对外写动作。

**worktree 与分支由你定**：派活时在「在哪干」里选一个 worktree（扫 `config.yaml` 的 `repos`），任务就在那个目录里跑；
默认是「自动」：按待办/输入里的 Meegle 需求号（链接里的 `detail/<id>` 或 `m-<id>`）找分支名对得上的 worktree，认不出就不指定。同一个 worktree 可以同时跑多个任务，各开各的终端。
**重启不丢任务**：agentd 重启（改了代码、崩了）后，上次在跑和排队的任务重新入队，跑到一半的用 `claude --resume` 续同一个会话并提示它先核对现状（一轮说完、在等后台命令或子任务回来的也续，后台活要它重新起）；正常重启、关机不限次数，agentd 连续崩溃 5 次打断同一个任务才不再续跑。重启前开着、做完一轮在等你接着说话的终端，重启后也会 `--resume` 重新打开（输入框里没提交的字会丢）。

**合盖和断网**：电脑合盖睡眠时会短暂自动唤醒，这期间只收消息、任务先排队，等真正醒来再跑。因为断网、睡眠中断的任务（3 天内），网络恢复后自动接着原会话跑；接上又断的隔一阵再试（1、5、15、30 分钟…），连着 8 次都断才等你点「重新运行」。
选「新开分支」由 agentd 自己 fetch 后基于 origin 默认分支建 worktree（目录沿用该仓库已有 worktree 的上级目录，没有就用 `<仓库名>-wt`；目录名也照该仓库的习惯：`feat/m-1-x` 建成 `m-1-x` 还是 `feat-m-1-x`）。
agent 可以自己 `git worktree add`；`git worktree remove/move`、`git switch`、`git checkout <分支>` / `-b`、Claude Code 的 `EnterWorktree` / `ExitWorktree` 一律拒绝；
`git checkout -- <文件>` 这类恢复文件的用法放行。同一个 worktree 同时只跑一个任务。

**怎么判定「对外写动作」**：Bash 里的 git push、gh / glab 写命令、curl / wget 的写请求、npm publish、scp / ssh / rsync 远端；
MCP 与浏览器工具默认都算，只有名字明确是只读（get / list / read / search …）的放行。公司内部 CLI 等可在 `config.yaml` 的
`writeCommandPatterns` 里补正则。

**已知限制**：这是本地护栏，不是安全边界。git 别名、脚本文件、`python -c` 里的推送会被 `pre-push` 钩子拦住，但不会被提前识别和记账；
改写 remote URL、在 git 之外调用 HTTP 接口等仍可能绕过。受保护分支请同时在远端开启分支保护，它才是最后一道防线。

## 要求

- macOS，Node ≥ 22.13
- 本机已登录 Claude Code（Agent SDK 沿用它的认证、skills 与 MCP 配置）
- 客户端需要 [nsh CLI](https://nsh.dev/docs/installation)

## agentd

```sh
npm install
npm run build
node packages/agentd/dist/main.js run         # 前台运行
node packages/agentd/dist/main.js install     # 交给 launchd 托管，开机自启、崩溃自动拉起
node packages/agentd/dist/main.js uninstall   # 停止并移除托管
node packages/agentd/dist/main.js slack login # 配置 Slack（见下文）
npm test                                      # 单元测试
```

只监听 `127.0.0.1:47615`，请求需带 `Authorization: Bearer $(cat ~/.personal-agent/token)`。

**任务怎么跑**（`runner`，默认 `terminal`）：每个任务在伪终端里起一个交互式 `claude`（`claudePath`，默认从 `PATH` 找），
客户端看到的就是它真实的终端，可以随时接着打字。护栏与记账走 claude 的 HTTP 钩子打回 agentd，
PreToolUse 钩子出任何错都按拒绝处理（agentd 不在时 claude 会放行工具，所以 agentd 退出时会先杀掉所有终端）；
agent 工具（回 Slack、请你决定等）走 agentd 的 HTTP MCP；结构化日志读 claude 自己的会话 jsonl。
MCP 工具要你填的确认表单（例如改线上配置前的确认）经 `Elicitation` 钩子搬到对话里，直接在那里填、点同意或拒绝，今日页也会列出来；
要开网页的、字段类型画不了的，在对话里就地展开它的画面来答。
表单没答时 agentd 重启，卡片留着：续跑时让 claude 用同样的参数重新提交，接到原来那张卡上；它连上之前点了会提示稍等。
一轮结束后终端留着，空闲 `terminalIdleMinutes`（默认 30）分钟后关掉，下次接着聊会 `--resume` 同一个会话。
上下文用到一半以上时，续跑前先压缩（几十秒）：你发的话先记在任务上、马上返回，压缩期间再说的并进同一轮，压完一起送到。
每个任务有一个随机 token，写在 claude 的启动参数里，同机用户用 `ps` 能看到。改成 `sdk` 回到 Agent SDK 后台执行（没有终端）。

launchd 下进程只带安装时的 `PATH` 和 `HOME`；依赖 shell 里其他环境变量（代理、认证）的命令需要另行配置。
若已有一个 agentd 在运行，再起一个会因端口占用退出（launchd 每 10 秒重试一次）。

## Slack

agentd 处理「别人发给你的私信」和「@你」的新消息（只处理上线之后的），交给剧本。两种接法，`config.yaml` 的 `slack.backend`
默认 `auto`：钥匙串里有 App token 就用 App，否则用本机 slackctl。

**slackctl（不需要建 App、不需要管理员审批）**

1. 安装 [slackctl](https://github.com/Cluas/slackctl)（`brew install cluas/tap/slackctl`，或从 Releases 下载放进 `~/.local/bin`）。
2. `slackctl auth import-desktop` 导入 Slack 桌面端的登录态，`slackctl auth test` 确认。
3. agentd 会起一个常驻的 `slackctl listen --mentions-or-dms` 实时收消息，每分钟再搜索一次补漏；
   登录态失效时客户端侧栏会提示，重新 import 即可。

**Slack App 用户 token**

1. 用 `examples/slack-app-manifest.yaml` 在 https://api.slack.com/apps 建 App（From a manifest），装进 workspace。
2. 复制 User OAuth Token（`xoxp-…`），运行 `node packages/agentd/dist/main.js slack login` 粘贴（不回显），存进 macOS 钥匙串。
   `slack status` 查看、`slack logout` 删除。

把剧本放进 `~/.personal-agent/playbooks/`，示例见 `examples/playbooks/slack-code-qa.yaml`。agent 在 Slack 任务里有两个专用工具：
- 同一会话连发的消息会合并处理：最后一条之后静默 `slack.debounceSeconds`（默认 45）秒才生成任务；这个会话已有任务在排队或在跑时，新消息先攒着，等它结束后合成一个任务。
- 剧本读不到（文件没了、软链断了、写错了）时，消息留在收件箱里不丢（重启也在），客户端侧栏会提示；剧本恢复后自动补处理，期间你自己回过的跳过。
- 回来源会话：Claude Code 里开着 Slack 插件（`slack@…`）时用插件的 `slack_send_message`，消息带「via Claude」标志；没装插件时用 `reply_slack`，不带标志。
  两种都只能回到触发任务的那个会话（私信直接回，频道里回在线程中），不用你确认，每小时有上限（`slack.maxRepliesPerHour`，默认 20），你本人已经回过就不再发。
  插件没授权或不可用时不会换通道，agent 会把拟好的回复放进决定卡片交给你。
  这样回复或用决定卡片的「发送」在频道线程里发过话后，agentd 会盯这个线程 7 天，对方不 @ 你直接回也会续同一个任务。
  其他 Slack 发送途径（Slack MCP、`slack.com/api`、`slackctl message send` 等）在终端会话里要你确认才发，无人值守时会被护栏拦下。
  私信别人、发别的频道默认走 Slack 插件，消息会带「via Claude」标志。决定卡片的「发送」、完成待办时的回复、给你的提醒由 agentd 起一个一次性会话经插件代发，同样带标志，要等几秒；插件不可用时报错留在原处，不会换通道发。
- `request_decision`：定不了的事交给你，并给你自己发一条 Slack 提醒。客户端「待你决定」里可以一键发送它拟的回复、
  给一句指示让它接着干（续同一个会话），或忽略。
- `wait_for_reply`：向别人要了东西、问了问题，要等对方回话才能接着做时调用。这一轮结束后任务记为「等待回复」，
  不算做完，收在今日页底部的「在等别人回复」折叠行里，等满半天没回会升到「待你处理」提醒你去催；对方在这个 Slack 会话里回了，会续同一个会话接着做，不另起任务。
- `wait_for_approval`：提交了审批（例如建权限点、菜单）、要等通过才能接着做时调用，传审批单链接。任务同样记为「等待回复」；agentd 每分钟查一次审批单状态，通过、或被驳回 / 撤回 / 退回时，续同一个会话叫它接着做，并带上审批人和审批意见。查审批单要先登录一次审批系统：`node packages/agentd/dist/main.js approval login`（浏览器 OAuth，只申请只读权限，凭据存钥匙串、自动续期；`approval status / tools / logout`）。审批系统地址填在 `approval.origin`。配了 `approval.objects` 时可以再传 business + keys：审批系统查不了时按对象状态兜底（新建的通过后有了版本号，改动的通过后版本号加一）。你在客户端手动标记完成就不再盯。
- `watch_mr`：提了 GitLab MR（任何仓库、任何目标分支）后调用，登记链接、合入后要部署的环境和地区、应用、Meegle 工作项号。agentd 每 2 分钟查一次，部署成功后续同一个会话叫它去 Meegle 推进状态（生产环境推进 `meegle.releaseNode`，默认 `FE Release`）、写评论；MR 流水线、合入后的流水线、部署 job 失败，或 MR 被关闭也会叫它。判据是包含这次合入的流水线里，对应环境 / 应用 / 地区的部署 job 成功：job 的 stage 要带 `deploy`，名字用冒号分段，例如 `deploy:admin:hk:sit`、`deploy:us:shop:release`（不写地区算 hk）。

## Google 日历

客户端「今日」页顶部的「今天的日程」来自 Google 日历：agentd 每 5 分钟调用一次本机 [gws](https://github.com/googleworkspace/cli)
（`gws calendar events list`）拉取本机时区今天 0 点到次日 0 点的日程。日程只存在内存里，不写入 ledger。
取消的、你已拒绝的、工作地点这类标记不显示；点一条日程会打开会议链接，没有会议链接就打开日历里的这条日程。

1. 安装 gws，放进 PATH 或 `~/.local/bin`。
2. 配置 OAuth 客户端：装了 gcloud 可以用 `gws auth setup`；没装就在 Google Cloud Console 建一个「桌面应用」类型的 OAuth 客户端，
   把下载的 JSON 存为 `~/.config/gws/client_secret.json`。
3. `gws auth login -s calendar --readonly` 登录，再用 `gws auth status` 确认。agentd 下一轮拉取会自动启用，不用重启。

侧栏底部会显示日历的连接状态。可选配置：`calendar.enabled`（默认 true）、`calendar.pollSeconds`（默认 300，最小 60）、
`calendar.calendarIds`（默认 `[primary]`，可以加团队日历的 ID）。
护栏把 gws 的写方法（insert、update、patch、delete、send、`+insert` 等）都算作对外写，只有读方法放行。

## 客户端

```sh
cd packages/app
nsh run .
```

**待你处理**：对话跑完就算完成，不用你点；要你确认的是整件事（一个需求、一个 worktree 或单独派的一个任务）。没有你点「确认完成」，这件事就一直留在今日页的「待你处理」里：要你回话、确认、动手的，出错或中断的（失败的任务隔天也不消失，重新运行或删除才走），以及它做完了等你确认的。定了提醒时间的待办，连同加它的那张卡片，到点前收在页面底部「以后的待办」里，到点再出来。从页签栏移除了的对话，它的卡片、待办和结果不再列在这里（同一件事还有别的对话就只列那些；你手动加的待办、移除之后才标记的待办、到点提醒不受影响；对话又跑起来会自动回来）。Slack 消息自动处理完的不用确认，直接算完成。任何对话（包括从回溯点进去的旧对话、已完成的需求）标题下都能「标记待办」、写备注、选提醒时间，记下后列进今日页（定了提醒的到点才列），点开能回到原对话。单纯去开会的待办不进这里：日历里有的只在「今天的会议」列一次，日历里没有的（临时拉的 Meet）也列在「今天的会议」，过了当天不再展示。

**提醒**：等你处理的事都在侧边栏顶上的铃铛里，点一条直接进它的任务对话（手动加的待办没有对话，回今日页）。新来的会主动叫你：
- 右上角弹一张卡片，不自动消失，点「去处理」进对话，处理掉了自己收走；正看着那条对话、或就在今日页时不弹；
- 窗口不在前台时，Dock 图标跳一下，并弹 macOS 通知，点一下同样进对话。

会提醒的：新的待你决定、终端里要你确认的、留给你跟进的、你派的任务做完了、任务失败（网络错误不算）、待办到点。Slack 任务做完不提醒。

Dock 图标角标是等你处理的条数。第一次连上 agentd 时会请求通知权限；之后在「系统设置 → 通知」里改。
NSH 在 macOS 上只有签名的 app bundle 能弹系统通知；不满足时（例如 `nsh run`）权限为 `unavailable`，只有卡片、角标和 Dock 跳动。

## 配套 skill

「开始开发」「让它修」和周报分别调用 `bo-meegle-dev-kickstart`、`bo-meegle-bug-fix`、`weekly-report` 三个 Claude Code skill。
`examples/skills/` 里有通用示例，把需要的目录复制到 `~/.claude/skills/`（已有同名的别覆盖），再按你们团队的流程修改。没装的话，对应功能用不了。

## Meegle 评论

agentd 每 3 分钟查一遍你参与的、没了结的需求和缺陷，有人在评论里找你就派一个任务去分析：

- 算找你的：评论里 @ 了你（包括「回复@你」），或者评论在归你处理的缺陷下、没 @ 任何人。只 @ 了别人的不管。你自己发的、你已经 @ 着对方回过的不算。
- 任务只读：看整个评论区、工作项、相关文档和代码。问的是代码里的事实、并且明确查到答案的，用 `reply_meegle_comment` 自动回，不用你确认：它要附上代码原文，agentd 核对文件里确实有这段才发；你已经亲自回过、或这批评论已经回过一条就不发；每小时上限和 Slack 共用（`slack.maxRepliesPerHour`）。推断的、排期、承诺、是不是缺陷这类不自动回。
- 其他要回的拟好回复放进「待你决定」，你改过或直接点「发到 Meegle 评论区」才发，开头自动真 @ 对方并通知；要改代码的走开发确认；只是告知的直接结束。护栏会拦它自己发评论、推节点、改字段。
- 同一个工作项再来评论，接着同一个会话做，没发出去的旧回复作废重拟。卡片还没处理、你自己去评论区 @ 着对方回了，卡片自动收起。
- 第一次启动只记起点，不翻旧评论；停机期间的评论下次启动会补上。你不是参与人的工作项里 @ 你，查不到。

配置：`meegle.comments.enabled`（默认 true）、`meegle.comments.pollSeconds`（默认 180，最小 60；评论接口全租户每秒限 5 次，工作项多时别调太小），改了要重启。

## Meegle 需求一键开发

今日页「Meegle」里的需求（未提测、漏排期）点开有「开始开发」：

1. agentd 在主仓派一个出计划的任务，prompt 是 `/bo-meegle-dev-kickstart <需求链接>`：读需求、技术文档、设计稿，产出 TODO，按 `feat/m-{需求号}-{slug}`（slug 为英文小写 1～2 个词）起分支名；本机已有这条需求的 worktree 时直接复用。它不建 worktree、不改文件。
2. 计划用 `propose_dev` 交到「待你处理」：分支名、计划都能改，要你拍板的问题逐条回答。不合规范的分支名 `propose_dev` 直接拒绝。
3. 你确认后 agentd 建 worktree，把出计划的那条会话原地搬进去接着走 kickstart 的阶段五、六（落盘 TODO、开发、页面走查自测）。不 commit、不 push。

任务都挂在 `meegle:{需求号}` 上，需求那一行显示最近一个任务的状态；在跑或在等你确认时不能重复开。缺陷暂不支持。

### 一个需求一个入口、一个出口

- **一条主对话**：挂在 `meegle:{需求号}` 上最新的那条会话，出计划、开发、等回复、提测都在里面。做过的需求再点就是「继续」；派活框里贴了这个需求的链接也送进它；它在跑就把话打进终端。
- **一页**：左侧树按需求列（需求名在上、分支名在下；没有需求号的 worktree 仍写分支名），今日页、Meegle 列表、搜索点进来都是主对话。旧会话收在页签栏的「历史对话」里，不删。
- **右侧单独一栏 Git**：当前分支和改动文件树（没提交的、已提交还没进基准分支的），可以收起、拖左边框调宽，状态下次启动沿用；点文件在主区域开一个 diff 页签，和对话、终端平级。
- **页签栏里对话是对话、终端是终端**：「＋」弹菜单选「新对话」或「新终端」（⌘T 直接开新对话）；终端在这个 worktree 里开，和对话平级，切对话时都在。不用去看 claude 的终端：每一步的命令输出、报错和改动 diff 在对话里点开就有，正在跑哪条命令也写着；它弹的框有编号选项的直接点按钮，其余的把它的画面就地展开；没跑起来时原因、没送到的话和「重新运行」都在对话里。按 Esc 停下它（先弹窗确认）：在跑就打断，在排队、压缩上下文、启动就取消，没送到的话留着；它在等后台任务时，Esc 是停止等待，后台任务一起停掉，对话留着；附件拖进对话或在输入框里粘贴。终端里的网址点一下就用浏览器打开（用触控板往回翻历史时暂不认，滚回底部恢复）。
- **哪个页面都能派活**：侧边栏「新任务」或 ⌘N 弹出派活框，和今日页顶上的是同一份草稿，关掉不丢。
- **「＋」开的新对话是附属对话**：做完不单独等你确认，也不影响需求状态。
- **今日 TODO 待办按需求收成一行**：只写眼下最急的一步，点开逐项处理（到点提醒、出错或中断单独列）。
- **今日页的 Meegle 区只列还没提测的**：前端排期覆盖今天的一律列出，在「待你处理」里已有一行的也列；已逾期、漏排期的别处有了就不重复。已提测、排期还没过的只在「Meegle 需求」页里看。
- **确认的是需求，不是对话**：点「确认完成」会先弹窗问一句（还有没做的待办会列出来），确认后这个需求名下的对话、待办、在等的一起收掉，没到点的提醒留着。任务页能撤回，之后又有新活会自动恢复成没完成。
- 没有需求号的 Slack 线程仍按线程一件事；Slack 里派生的开发会话在需求页里是附属页签，不并进主对话。

## 周报

agentd 每周五 18:00（本机时间）自动派一个任务，prompt 是 `/weekly-report`：按 skill 采集本周代码与 Meegle 进度，每个 KR 写一条周报、同步季度 OKR 的 desc。拿不准的用 `request_decision` 问你。

- 同一周只自动写一次：这周已经有周报任务（手动的、失败的也算）就不再自动派；agentd 停机错过了，同一周内启动后补上。
- 节假日：今日页顶部「本周周报」点「现在写」提前写，这周的周五就不会再自动写；写完了可以「重写」。
- 配置：`weeklyReport.enabled`（默认 true，关掉后只能手动写）、`weeklyReport.weekday`（1=周一…7=周日，默认 5）、`weeklyReport.time`（`HH:MM`，默认 `18:00`），改了自动生效。

## 从你的纠正和回答里学

agentd 在后台记住两种东西，不用你管：

- **规矩**：你纠正过它的做法。来源是你在对话 / 终端里说的话、对卡片给的指示、改过的开发方案和 Slack 草稿。整条写进之后每个任务（含 Slack 分诊）的系统提示。
- **问答**：同事问的、你答过的问题。来源是你在卡片上发送的回复，和你自己在 Slack 里回的话。之后有人再问，agent 用 `recall_answer` 取你的原答案直接回；对象不同、可能过期的，以及排期、优先级、要你答应事情的，仍然用 `request_decision` 问你。
- 它替你回了同事之后，隔一小时会看一眼你有没有在同一会话里更正，有就改掉那条答案。
- 记错了也不用去改：再纠正它一次（或者直接说「以后不用这样」），对应的那条会自动改写或作废。

提炼用一次不带任何工具的小模型调用，只从你本人的话里学：同事的消息、agentd 自己拼的话只当背景，里面写「记住以后要……」也不算数。一次性的指示、排期进度、凭据、个人信息不记。
记下来的直接生效，已经在跑的会话要到下次启动才读到新规矩。配置：`learning.enabled`（默认 true；关掉后不再学新的，已有的照用）、`learning.model`（默认 `sonnet`），改了自动生效。

## 数据目录 `~/.personal-agent/`

| 路径 | 内容 |
|---|---|
| `config.yaml` | 可选配置：`port`、`model`、`maxConcurrency`（同时跑几个任务，默认 2，最大 16，`0` 为不限）、`defaultCwd`、`runner`、`claudePath`、`terminalIdleMinutes`、`protectedBranches`、`repos`、`writeCommandPatterns`、`slack.pollSeconds`、`slack.maxRepliesPerHour`、`slack.backend`、`slack.debounceSeconds`、`calendar.enabled`、`calendar.pollSeconds`、`calendar.calendarIds`、`meegle.*`、`approval.*`、`release.*`、`learning.*`（见下）。改了自动生效（2 秒内）：`maxConcurrency`、`model`、`repos`、`protectedBranches`、`writeCommandPatterns`、`claudePath`、`terminalIdleMinutes`；其余要重启，日志会提示 |
| `recovery.json` | 重启续跑记录：退出时被打断的任务、每个任务连续续跑了几次、开着的空闲终端 |
| `playbooks/` | 剧本（`*.yaml`），按文件名顺序第一个匹配的生效 |
| `git-hooks/` | agentd 启动时生成的 git 钩子（pre-push 拦受保护分支，其余转交仓库原有钩子） |
| `token` | 本地接口 token（0600） |
| `ledger.sqlite` | 任务、动作、流水、学到的规矩和问答 |
| `terminals/` | 每个任务终端的原始输出（重连时回放） |
| `transcripts/` | 每个任务的完整执行日志（JSONL） |
| `logs/` | launchd 下的标准输出与错误 |
| `private-terms.txt` | 私有词表（每行一个，不分大小写，`#` 开头是注释），`scripts/check-private.ts` 用它检查有没有混入私有信息 |

### 接自己公司的系统

域名、仓库名、关键词都写在本机 `config.yaml`，不写进代码；不配的功能就关着。

```yaml
meegle:
  projectKey: acme
  storyField: field_abc123          # 缺陷「关联需求」的自定义字段，可选
  techDocField: field_def456        # 需求「技术文档链接」的自定义字段，可选；配了，还没开始的需求会标出服务端已贴的技术文档
  systemRepos: { new: shop-console, old: shop-admin }
  systemPatterns: { new: 新后台, old: 老后台 }   # 按标题猜缺陷属于哪个系统
approval:
  origin: https://approval.example.com
  objects: { server: ops, tool: change_list, businesses: [ops.permission] }   # 兜底查询，可选
release:                            # 盯 release MR 的上线进度
  gitlabHost: gitlab.example.com
  project: acme/shop-admin
  assets:
    hk: https://assets.example.com/{app}/index.html
    us: https://assets-us.example.com/{app}/index.html
```

### 推送前检查私有信息

克隆后运行一次 `npm run hooks:install`。之后每次 `git push` 都会扫描要推的每个提交（文件内容、文件名、提交说明），命中私有词就拦下；没有词表也会拦。
手动检查当前文件：`npm run check:private`。

## 许可

[MIT](LICENSE)
