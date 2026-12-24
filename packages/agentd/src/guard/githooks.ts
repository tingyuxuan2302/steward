// 执行时兜底：agentd 给 SDK 子进程注入 core.hooksPath，指向这里生成的钩子目录。
// pre-push 按受保护分支拒绝推送；所有钩子随后转交给仓库自己的钩子（.git/hooks 或仓库配置的 core.hooksPath）。
// 这一层覆盖 PreToolUse 看不懂的写法：脚本文件、git 别名、python -c 等。
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const HOOK_NAMES = [
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit', 'prepare-commit-msg',
  'commit-msg', 'post-commit', 'pre-rebase', 'post-checkout', 'post-merge', 'pre-push', 'post-rewrite', 'pre-auto-gc',
  'reference-transaction', 'push-to-checkout', 'sendemail-validate', 'post-index-change',
]

const DISPATCH = `#!/bin/sh
# Steward 的 git 钩子分发器（自动生成，勿改）
name="$1"; shift
if [ "$name" = "pre-push" ]; then
  input=$(cat)
  # 名单优先读 agentd 实时写出的文件：config.yaml 热改后已开的会话也跟着变；没有文件才退回启动时注入的环境变量
  list="$(dirname "$0")/protected-branches"
  if [ -f "$list" ]; then protected=$(cat "$list"); else protected=$PA_PROTECTED_BRANCHES; fi
  set -f
  for line in $(printf '%s\\n' "$input" | awk '{print $3}'); do
    branch="\${line#refs/heads/}"
    for p in $protected; do
      case "$branch" in
        $p) echo "steward: 禁止推送到受保护分支 $branch" >&2; exit 1 ;;
      esac
    done
  done
  set +f
fi
orig=$(env -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 git config --get core.hooksPath 2>/dev/null)
if [ -z "$orig" ]; then
  orig="$(git rev-parse --git-common-dir)/hooks"
fi
case "$orig" in
  /*) ;;
  *) top=$(git rev-parse --show-toplevel 2>/dev/null) && orig="$top/$orig" ;;
esac
hook="$orig/$name"
if [ -x "$hook" ]; then
  if [ "$name" = "pre-push" ]; then
    printf '%s\\n' "$input" | "$hook" "$@"
    exit $?
  fi
  exec "$hook" "$@"
fi
exit 0
`

export function installGitHooks(dir: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '_dispatch'), DISPATCH, { mode: 0o755 })
  chmodSync(join(dir, '_dispatch'), 0o755)
  for (const name of HOOK_NAMES) {
    const file = join(dir, name)
    writeFileSync(file, `#!/bin/sh\nexec "$(dirname "$0")/_dispatch" ${name} "$@"\n`, { mode: 0o755 })
    chmodSync(file, 0o755)
  }
}

/** 把受保护分支名单写到钩子目录里：pre-push 每次现读，config.yaml 热改不用重开会话 */
export function writeProtectedBranches(dir: string, protectedBranches: string[]): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'protected-branches'), `${protectedBranches.join('\n')}\n`)
}

/** 注入给 SDK 子进程的环境变量（命令行级 git 配置，优先于仓库和全局配置）。 */
export function gitHookEnv(dir: string, protectedBranches: string[]): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: dir,
    PA_PROTECTED_BRANCHES: protectedBranches.join(' '),
  }
}
