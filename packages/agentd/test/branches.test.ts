import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { BranchWatcher, MrCache, branchStatus, describeGitError, parseStatusV2, pickMr } from '../src/branches.js'


/** 带 .git 的空目录：配假 git 用，branchStatus 认它是个 worktree */
const fakeRepo = async () => {
  const d = await mkdtemp(join(tmpdir(), 'pa-fake-'))
  await writeFile(join(d, '.git'), 'gitdir: /x\n')
  return d
}

test('parses branch, upstream, ahead/behind and dirty files from porcelain v2', () => {
  expect(
    parseStatusV2('# branch.oid abc\n# branch.head feat/a\n# branch.upstream origin/feat/a\n# branch.ab +2 -3\n1 .M N... 100644 100644 100644 a b src/x.ts\n? new.txt\n'),
  ).toEqual({ branch: 'feat/a', upstream: 'origin/feat/a', ahead: 2, behind: 3, dirty: 2 })
  expect(parseStatusV2('# branch.oid abc\n# branch.head feat/b\n')).toEqual({ branch: 'feat/b', upstream: null, ahead: null, behind: null, dirty: 0 })
  expect(parseStatusV2('# branch.oid abc\n# branch.head (detached)\n').branch).toBeNull()
})

test('reads a real repo, and reports a missing directory as gone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pa-branch-'))
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir })
  git('init', '-q', '-b', 'feat/x')
  git('-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', '第一次提交')
  await writeFile(join(dir, 'a.txt'), 'x')
  expect(await branchStatus(dir)).toMatchObject({ exists: true, branch: 'feat/x', upstream: null, ahead: null, dirty: 1, lastSubject: '第一次提交' })
  expect(await branchStatus(join(dir, 'nope'))).toMatchObject({ exists: false, branch: null })
  // 目录在但没有 .git（worktree 删了，dev server 又写回了缓存目录）：也算已删除，不去跑 git
  const leftover = await mkdtemp(join(tmpdir(), 'pa-left-'))
  expect(await branchStatus(leftover, async () => { throw new Error('不该跑 git') })).toMatchObject({ exists: false })
})

test('watcher pushes only when something changed', async () => {
  let out = '# branch.head feat/a\n'
  const pushes: unknown[] = []
  const repo = await fakeRepo()
  const w = new BranchWatcher({ paths: () => [repo, repo], onChange: (i) => pushes.push(i), git: async (a) => (a[0] === 'status' ? out : '') })
  await w.tick()
  await w.tick()
  expect(pushes).toHaveLength(1)
  expect(w.items()).toHaveLength(1)
  out += '? x\n'
  await w.tick()
  expect(pushes).toHaveLength(2)
  expect(w.items()[0].dirty).toBe(1)
})

test('a failed git run on an existing directory keeps the last status instead of reporting it deleted', async () => {
  let fail = false
  const pushes: unknown[] = []
  const repo = await fakeRepo()
  const w = new BranchWatcher({
    paths: () => [repo],
    onChange: (i) => pushes.push(i),
    glab: null,
    git: async (a) => {
      if (fail) throw new Error('Command failed: git status (timeout)')
      return a[0] === 'status' ? '# branch.head feat/a\n' : ''
    },
  })
  await w.tick()
  fail = true
  await w.tick()
  expect(pushes).toHaveLength(1)
  expect(w.items()[0]).toMatchObject({ exists: true, branch: 'feat/a' })
  await expect(branchStatus(repo, async () => { throw new Error('boom') })).rejects.toThrow('boom')
})

const raw = (o: Record<string, unknown>) => ({ iid: 1, state: 'merged', title: 't', web_url: 'u', target_branch: 'master', has_conflicts: false, updated_at: '2026-12-01', ...o })

test('pickMr prefers the open MR, then the most recently updated one', () => {
  expect(pickMr([])).toBeNull()
  expect(pickMr([raw({ iid: 1, updated_at: '2026-12-01' }), raw({ iid: 2, updated_at: '2026-12-05' })])?.iid).toBe(2)
  expect(pickMr([raw({ iid: 1, updated_at: '2026-12-09' }), raw({ iid: 3, state: 'opened', draft: true, updated_at: '2026-11-01' })])).toEqual({
    iid: 3, state: 'opened', draft: true, title: 't', url: 'u', targetBranch: 'master', hasConflicts: false,
  })
})

test('MrCache skips detached and trunk branches, fetches in background, and refetches after the TTL', async () => {
  let now = 0
  let state = 'opened'
  const calls: string[][] = []
  let updates = 0
  const c = new MrCache({ now: () => now, onUpdate: () => updates++, glab: async (a) => (calls.push(a), JSON.stringify([raw({ iid: 7, state })])) })
  expect(c.get('/w', null)).toBeNull()
  expect(c.get('/w', 'master')).toBeNull()
  expect(calls).toHaveLength(0)
  expect(c.get('/w', 'feat/a')).toBeNull()
  c.get('/w', 'feat/a') // 在查着，不重复排
  await new Promise((r) => setTimeout(r, 0))
  expect(calls).toEqual([['mr', 'list', '--source-branch', 'feat/a', '--all', '-F', 'json', '-P', '5']])
  expect(updates).toBe(1)
  expect(c.get('/w', 'feat/a')?.state).toBe('opened')
  now = 59_000
  c.get('/w', 'feat/a')
  expect(calls).toHaveLength(1)
  now = 61_000
  state = 'merged'
  c.get('/w', 'feat/a')
  await new Promise((r) => setTimeout(r, 0))
  expect(calls).toHaveLength(2)
  expect(c.get('/w', 'feat/a')?.state).toBe('merged')
  // 合并了就不用那么勤：5 分钟内不再查
  now = 61_000 + 4 * 60_000
  c.get('/w', 'feat/a')
  expect(calls).toHaveLength(2)
})

test('没有 upstream 的分支（推送没带 -u）也能显示 MR', async () => {
  const repo = await fakeRepo()
  const w = new BranchWatcher({
    paths: () => [repo],
    onChange: () => {},
    git: async (a) => (a[0] === 'status' ? '# branch.head feat/a\n' : ''),
    glab: async () => JSON.stringify([raw({ iid: 534 })]),
  })
  await w.tick()
  await new Promise((r) => setTimeout(r, 0))
  await w.tick()
  w.stop()
  expect(w.items()[0]).toMatchObject({ upstream: null, mr: { iid: 534, state: 'merged' } })
})

test('MrCache treats glab failures as no MR', async () => {
  const c = new MrCache({ onUpdate: () => {}, glab: async () => { throw new Error('not a gitlab repo') } })
  c.get('/w', 'feat/a')
  await new Promise((r) => setTimeout(r, 0))
  expect(c.get('/w', 'feat/a')).toBeNull()
})

test('git 失败日志带上耗时、退出码、是否被超时杀掉和 stderr', () => {
  const killed = Object.assign(new Error('Command failed: git status'), { code: null, signal: 'SIGTERM', killed: true, stderr: '' })
  expect(describeGitError(killed, 15002)).toBe('15002ms code= signal=SIGTERM killed Command failed: git status')
  const fatal = Object.assign(new Error('Command failed: git status\nfatal: x'), { code: 128, stderr: 'fatal: not a git repository\nmore' })
  expect(describeGitError(fatal, 12)).toBe('12ms code=128 fatal: not a git repository')
})
