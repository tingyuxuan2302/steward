import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import { gitHookEnv, installGitHooks, writeProtectedBranches } from '../src/guard/githooks.js'

let root: string
let work: string
let hooksDir: string
let env: NodeJS.ProcessEnv

const git = (args: string[], cwd = work, e: NodeJS.ProcessEnv = env) => spawnSync('git', args, { cwd, env: e, encoding: 'utf8' })

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pa-hooks-'))
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', join(root, 'remote.git')])
  work = join(root, 'work')
  execFileSync('git', ['clone', '-q', join(root, 'remote.git'), work])
  execFileSync('git', ['-C', work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'])
  hooksDir = join(root, 'agent-hooks')
  installGitHooks(hooksDir)
  env = { ...process.env, ...gitHookEnv(hooksDir, ['master', 'main', 'release*', 'sit*']) }
})

test('push to a protected branch is rejected by the pre-push hook', () => {
  const r = git(['push', 'origin', 'HEAD:master'])
  expect(r.status).not.toBe(0)
  expect(r.stderr).toContain('禁止推送到受保护分支 master')
})

test('wildcard patterns match nested names and are not globbed against files', () => {
  writeFileSync(join(work, 'release-notes.txt'), 'x')
  const r = git(['push', 'origin', 'HEAD:release/2026-11'])
  expect(r.status).not.toBe(0)
  expect(r.stderr).toContain('禁止推送到受保护分支 release/2026-11')
})

test('push to a feature branch goes through', () => {
  const r = git(['push', 'origin', 'HEAD:feat/x'])
  expect(r.status).toBe(0)
})

test('aliases and scripts are covered because the hook runs at push time', () => {
  git(['config', 'alias.p', 'push'])
  writeFileSync(join(root, 'deploy.sh'), `#!/bin/sh\ncd "${work}" && git p origin HEAD:main\n`)
  chmodSync(join(root, 'deploy.sh'), 0o755)
  const r = spawnSync(join(root, 'deploy.sh'), { env, encoding: 'utf8' })
  expect(r.status).not.toBe(0)
  expect(r.stderr).toContain('禁止推送到受保护分支 main')
})

test("the repo's own pre-push hook still runs", () => {
  const marker = join(root, 'ran')
  const hook = join(work, '.git', 'hooks', 'pre-push')
  writeFileSync(hook, `#!/bin/sh\ncat > /dev/null\ntouch "${marker}"\n`)
  chmodSync(hook, 0o755)
  expect(git(['push', 'origin', 'HEAD:feat/y']).status).toBe(0)
  expect(existsSync(marker)).toBe(true)
})

test('a repo-level core.hooksPath (husky style) is honoured', () => {
  const marker = join(root, 'husky-ran')
  mkdirSync(join(work, '.husky'))
  writeFileSync(join(work, '.husky', 'pre-push'), `#!/bin/sh\ntouch "${marker}"\nexit 1\n`)
  chmodSync(join(work, '.husky', 'pre-push'), 0o755)
  git(['config', 'core.hooksPath', '.husky'])
  const r = git(['push', 'origin', 'HEAD:feat/z'])
  expect(existsSync(marker)).toBe(true)
  expect(r.status).not.toBe(0)
})

test('other hooks are forwarded too', () => {
  const marker = join(root, 'commit-msg-ran')
  const hook = join(work, '.git', 'hooks', 'commit-msg')
  writeFileSync(hook, `#!/bin/sh\ntouch "${marker}"\n`)
  chmodSync(hook, 0o755)
  expect(git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']).status).toBe(0)
  expect(existsSync(marker)).toBe(true)
})

test('the list agentd writes wins over the env a running session started with, so config edits apply without reopening it', () => {
  expect(git(['push', 'origin', 'HEAD:sit']).status).not.toBe(0)
  writeProtectedBranches(hooksDir, ['master', 'main', 'release*'])
  expect(git(['push', 'origin', 'HEAD:sit']).status).toBe(0)
  const r = git(['push', 'origin', 'HEAD:master'])
  expect(r.status).not.toBe(0)
  expect(r.stderr).toContain('禁止推送到受保护分支 master')
})
