import { expect, test } from 'vitest'
import { classify } from '../src/guard/classify.js'
import { evaluate, type GuardContext } from '../src/guard/guard.js'

const ctx = (o: Partial<GuardContext> = {}): GuardContext => ({
  paused: false,
  protectedBranches: ['master', 'main', 'release*', 'sit*'],
  cwd: '/repo',
  currentBranch: async (cwd) => (cwd === '/repo' ? 'feat/x' : cwd === '/other' ? 'master' : null),
  ...o,
})
const deny = async (command: string, c = ctx()) => {
  const d = await evaluate('Bash', { command }, c)
  return d.allow ? null : d.reason
}

// C1：日常写法与包装
test.each([
  ['git push -fu origin feat/x', '禁止 force push'],
  ['git push -uf origin feat/x', '禁止 force push'],
  ['/usr/bin/git push origin master', '禁止推送到受保护分支 master'],
  ['(git push origin master)', '禁止推送到受保护分支 master'],
  ['{ git push origin master; }', '禁止推送到受保护分支 master'],
  ['git push \\\norigin master', '禁止推送到受保护分支 master'],
  ['bash -c "git push origin master"', '禁止推送到受保护分支 master'],
  ["sh -c 'cd /other && git push'", '禁止推送到受保护分支 master'],
  ['bash -lc "git push origin master"', '禁止推送到受保护分支 master'],
  ['eval "git push origin master"', '禁止推送到受保护分支 master'],
  ['echo master | xargs git push origin', '无法确定推送目标分支'],
  ['git push origin $B', '无法确定推送目标分支'],
  ['git push origin $(echo master)', '无法确定推送目标分支'],
  ['git push origin `echo master`', '无法确定推送目标分支'],
  ['git push origin mas"ter"', '禁止推送到受保护分支 master'],
  ['git push origin feat/x:heads/master', '禁止推送到受保护分支 master'],
  ['git push origin @', null],
  ['rtk git push origin master', '禁止推送到受保护分支 master'],
  ['env FOO=1 git push origin master', '禁止推送到受保护分支 master'],
  ['git -c a=b push origin master', '禁止推送到受保护分支 master'],
  ['git --no-pager push origin master', '禁止推送到受保护分支 master'],
  ['git push --no-verify origin feat/x', '禁止跳过 pre-push 钩子'],
  ['git -c core.hooksPath=/tmp push origin feat/x', '禁止改写 git 钩子路径'],
  ['GIT_CONFIG_COUNT=0 git push origin feat/x', '禁止改写 git 配置环境'],
  ['git push origin --delete master', '禁止推送到受保护分支 master'],
  ['git push origin :master', '禁止推送到受保护分支 master'],
  ['gh pr merge 12 --squash', '合并 PR/MR 需要用户亲自操作'],
  ['glab mr merge 3', '合并 PR/MR 需要用户亲自操作'],
])('C1 %s', async (cmd, reason) => {
  expect(await deny(cmd)).toBe(reason)
})

// C2：判定时与执行时分支不一致
test.each([
  ['git checkout master && git push', '不能切换分支：任务的 worktree 和分支是派活时定好的'],
  ['git switch master; git push origin HEAD', '不能切换分支：任务的 worktree 和分支是派活时定好的'],
  ['pushd /other && git push', '禁止推送到受保护分支 master'],
  ['cd /other 2>/dev/null && git push', '禁止推送到受保护分支 master'],
  ['cd -- /other && git push', '禁止推送到受保护分支 master'],
  ['cd $DIR && git push', '推送前切换了分支或目录，请显式写出目标分支'],
  ['GIT_DIR=/other/.git git push', '推送前切换了分支或目录，请显式写出目标分支'],
  ['git --git-dir=/other/.git push', '推送前切换了分支或目录，请显式写出目标分支'],
])('C2 %s', async (cmd, reason) => {
  expect(await deny(cmd)).toBe(reason)
})

test('C2 switching branches is refused outright, even with an explicit refspec after it', async () => {
  expect(await deny('git checkout feat/y && git push origin feat/y')).toBe('不能切换分支：任务的 worktree 和分支是派活时定好的')
})

test('C2 hook cwd overrides task cwd', async () => {
  expect(await deny('git push', ctx({ cwd: '/other' }))).toBe('禁止推送到受保护分支 master')
})

test('false positives are gone', async () => {
  expect(classify('Bash', { command: 'git stash push -m wip' }).external).toBe(false)
  expect(await deny('git stash push -m wip', ctx({ currentBranch: async () => 'master' }))).toBeNull()
  expect(classify('Bash', { command: 'grep -r "git push" .' }).external).toBe(false)
  expect(classify('mcp__x__get_address', {}).external).toBe(false)
  expect(classify('mcp__x__list_updates', {}).external).toBe(false)
})

// C4：未识别的写动作
test.each([
  ['mcp__claude-in-chrome__browser_batch', {}],
  ['mcp__claude-in-chrome__upload_image', {}],
  ['mcp__claude-in-chrome__navigate', { url: 'https://a.b' }],
  ['mcp__plugin_slack_slack__slack_schedule_message', {}],
  ['mcp__gw__deployApi', {}],
  ['mcp__gw__apply_rpc', {}],
  ['mcp__gw__delApp', {}],
  ['mcp__gw__bindHookToApi', {}],
  ['mcp__x__do_something_new', {}],
])('C4 mcp write %s', (tool, input) => {
  expect(classify(tool, input).external).toBe(true)
})

test.each([
  ['mcp__claude-in-chrome__read_page'],
  ['mcp__claude-in-chrome__get_page_text'],
  ['mcp__claude-in-chrome__tabs_context_mcp'],
  ['mcp__plugin_slack_slack__slack_read_channel'],
  ['mcp__plugin_slack_slack__slack_search_public'],
  ['mcp__gw__getApiSnapshot'],
  ['mcp__gw__apiSummary'],
  ['mcp__x__query_corpus'],
])('C4 mcp read %s', (tool) => {
  expect(classify(tool, {}).external).toBe(false)
})

test('browser computer screenshot is read-only, click is write', () => {
  expect(classify('mcp__claude-in-chrome__computer', { action: 'screenshot' }).external).toBe(false)
  expect(classify('mcp__claude-in-chrome__computer', { action: 'left_click' }).external).toBe(true)
})

test.each([
  'git -c a=b push origin feat/x',
  'git --no-pager push origin feat/x',
  'gh api -X POST repos/a/b/issues',
  'gh api repos/a/b/issues -f title=x',
  'gh workflow run deploy.yml',
  'gh release delete v1',
  'gh repo delete a/b',
  'curl --json \'{"a":1}\' https://a.b',
  'curl -sXPOST https://a.b',
  'curl -T f https://a.b',
  'wget --post-data=a=1 https://a.b',
  'npm publish',
  'scp a host:/tmp',
  'ssh host ls',
])('C4 bash write %s', (command) => {
  expect(classify('Bash', { command }).external).toBe(true)
})

test.each(['gh api repos/a/b/issues', 'gh pr view 1', 'curl -s https://a.b', 'npm test', 'git log -1'])('C4 bash read %s', (command) => {
  expect(classify('Bash', { command }).external).toBe(false)
})

test('configured write command patterns', () => {
  const opts = { writeCommandPatterns: [/^lark-cli\s+im\s+.*send/] }
  expect(classify('Bash', { command: 'lark-cli im +messages-send --text hi' }, opts).external).toBe(true)
  expect(classify('Bash', { command: 'lark-cli im chat list' }, opts).external).toBe(false)
})

// worktree 和分支由派活时定：agent 可以新开 worktree，但不能移走 / 删除，也不能切分支
test.each([
  ['git worktree add ../wt-x -b x && git worktree remove ../wt', 'agent 可以用 git worktree add 新开 worktree，但不能移动、删除 worktree，也不能用 EnterWorktree / ExitWorktree 切换'],
  ['cd /repo && git worktree remove --force ../wt', 'agent 可以用 git worktree add 新开 worktree，但不能移动、删除 worktree，也不能用 EnterWorktree / ExitWorktree 切换'],
  ['git worktree move a b', 'agent 可以用 git worktree add 新开 worktree，但不能移动、删除 worktree，也不能用 EnterWorktree / ExitWorktree 切换'],
  ['git worktree $OP x', 'agent 可以用 git worktree add 新开 worktree，但不能移动、删除 worktree，也不能用 EnterWorktree / ExitWorktree 切换'],
  ['git switch -c feat/z', '不能切换分支：任务的 worktree 和分支是派活时定好的'],
  ['git checkout -b feat/z origin/master', '不能切换分支：任务的 worktree 和分支是派活时定好的'],
  ['git checkout -qb feat/z', '不能切换分支：任务的 worktree 和分支是派活时定好的'],
  ['git checkout --detach', '不能切换分支：任务的 worktree 和分支是派活时定好的'],
  ['git checkout $BRANCH', '不能切换分支：任务的 worktree 和分支是派活时定好的'],
  ['git checkout no-such-file-or-branch', '不能切换分支：任务的 worktree 和分支是派活时定好的'],
])('worktree/branch %s', async (cmd, reason) => {
  expect(await deny(cmd)).toBe(reason)
})

test('worktree/branch: reading worktrees and restoring files are allowed', async () => {
  expect(await deny('git worktree list --porcelain')).toBeNull()
  expect(await deny('git worktree prune')).toBeNull()
  expect(await deny('git worktree add ../wt-x -b x')).toBeNull()
  expect(await deny('git -C /repo worktree add -b x /tmp/x origin/master')).toBeNull()
  expect(await deny('git checkout -- src/a.ts')).toBeNull()
  expect(await deny('git checkout HEAD~1 -- src/a.ts')).toBeNull()
  expect(await deny('git checkout .')).toBeNull()
  // 没有 -- 时，参数是已存在的路径才算恢复文件
  expect(await deny('git checkout package.json', ctx({ cwd: process.cwd() }))).toBeNull()
  expect(await deny('git -C test checkout guard-bypass.test.ts', ctx({ cwd: process.cwd() }))).toBeNull()
})

test('worktree/branch: Claude Code worktree tools are refused', async () => {
  for (const tool of ['EnterWorktree', 'ExitWorktree']) {
    const d = await evaluate(tool, {}, ctx())
    expect(d).toEqual({ allow: false, reason: 'agent 可以用 git worktree add 新开 worktree，但不能移动、删除 worktree，也不能用 EnterWorktree / ExitWorktree 切换' })
  }
})

// Slack 以你的身份发消息：终端里能问你就弹确认框，无人值守（SDK）一律拒，总开关关了也拒
test('slack writes ask for confirmation only when the user can be asked', async () => {
  // 默认走插件（带「via Claude」标志）：弹确认框；无人值守、总开关关了都拒
  const plugin = await evaluate('mcp__plugin_slack_slack__slack_send_message', { channel_id: 'U1', message: 'hi' }, ctx({ canAsk: true }))
  expect(plugin.allow && plugin.ask).toContain('确认后才会发出')
  expect((await evaluate('mcp__plugin_slack_slack__slack_send_message', {}, ctx())).allow).toBe(false)
  expect((await evaluate('mcp__plugin_slack_slack__slack_send_message', {}, ctx({ canAsk: true, paused: true }))).allow).toBe(false)
  const send = 'mcp__agent__send_slack_message'
  expect(await evaluate(send, { channel_id: 'U1', message: 'hi' }, ctx())).toEqual({ allow: false, reason: 'Slack 消息只能用 reply_slack 回到当前会话' })
  const asked = await evaluate(send, { channel_id: 'U1', message: 'hi' }, ctx({ canAsk: true }))
  expect(asked.allow && asked.ask).toContain('不会带「via Claude」标志')
  expect((await evaluate(send, {}, ctx({ canAsk: true, paused: true }))).allow).toBe(false)
  // 只读的 Slack 工具不弹
  expect(await evaluate('mcp__plugin_slack_slack__slack_read_channel', {}, ctx({ canAsk: true }))).toEqual({ allow: true })
  // 命令行发 Slack 也弹；同一条命令里夹着推受保护分支照样拒
  const cli = await evaluate('Bash', { command: 'slackctl message send D1 hi' }, ctx({ canAsk: true }))
  expect(cli.allow && cli.ask).toBeTruthy()
  expect(await deny('slackctl message send D1 hi && git push origin master', ctx({ canAsk: true }))).toBe('禁止推送到受保护分支 master')
})

// 推送参数里的变量：目标看得清、来源确认是非空的提交号才放行
const TREE = 'C=$(git commit-tree $T -p origin/lane-crm -p HEAD -m "merge (x)")'
const UNRESOLVED = '无法确定推送目标分支'
const SOURCE = '推送来源的变量可能为空'
const MASTER = '禁止推送到受保护分支 master'
test.each([
  [`${TREE} && echo $C && git diff --stat HEAD $C | tail -1 && git push origin $C:refs/heads/lane-crm 2>&1 | tail -2`, null],
  [`${TREE} &&\ngit push origin $C:refs/heads/lane-crm`, null],
  [`${TREE}\necho ok; git push origin "\${C:?}:refs/heads/lane-crm"`, null],
  [`B=lane-crm; ${TREE} && git push origin $C:refs/heads/$B`, null],
  ['C=$(git rev-parse --verify "$(cat f)^{commit}"); git push origin "${C:?}:feat/x"', null],
  ['B=feat/x\ngit push origin HEAD:refs/heads/$B', null],
  ['B=feat/x && git push origin $B', null],
  // 来源可能为空：等于删除远端分支
  [`${TREE}; git push origin $C:refs/heads/lane-crm`, SOURCE],
  [`true || ${TREE} && git push origin $C:refs/heads/lane-crm`, SOURCE],
  [`${TREE} || true && git push origin $C:refs/heads/lane-crm`, SOURCE],
  [`${TREE} | cat && git push origin $C:refs/heads/lane-crm`, SOURCE],
  ['C=$(git rev-parse HEAD > f) && git push origin $C:feat/x', SOURCE],
  // 来源不能确认是提交号：可能以 + 开头
  ['C=$(cat f) && git push origin "${C:?}:feat/x"', SOURCE],
  ['C=+abc && git push origin $C:feat/x', SOURCE],
  ['C=$(echo +abc git rev-parse HEAD) && git push origin $C:feat/x', SOURCE],
  ['C=$(git rev-parse $X) && git push origin $C:feat/x', SOURCE],
  ['git push origin $C:feat/x', SOURCE],
  ['git push origin $(cat f):refs/heads/feat/x', SOURCE],
  [`${TREE} && read C < f && git push origin $C:feat/x`, SOURCE],
  // 受保护分支照拦，来源再可靠也一样
  [`${TREE} && git push origin $C:refs/heads/master`, MASTER],
  ['B=master; git push origin HEAD:$B', MASTER],
  ['B=feat/x; [ -f a ] && B=master; git push origin HEAD:$B', MASTER],
  ['A=mas; git push origin HEAD:${A}ter', MASTER],
  // 目标看不清
  ['git push origin HEAD:$B', UNRESOLVED],
  ['B=feat/x; read B < f; git push origin HEAD:$B', UNRESOLVED],
  ['for B in master; do git push origin HEAD:$B; done', UNRESOLVED],
  ["B=feat/x; eval 'B=master'; git push origin HEAD:$B", UNRESOLVED],
  ['B=feat/x git push origin HEAD:$B', UNRESOLVED],
  ['B=master; bash -c "B=feat/x; git push origin HEAD:$B"', UNRESOLVED],
  ['git push $R feat/x', UNRESOLVED],
  ['git push $OPT origin feat/x', UNRESOLVED],
])('push variables %s', async (cmd, reason) => {
  const got = await deny(cmd)
  if (reason === null) expect(got).toBeNull()
  else expect(got).toContain(reason)
})
