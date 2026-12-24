import { execFileSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { committedDiff, fileDiff, listChanges, listCommitted, parseChanges, parseNameStatus, parseNumstat, safeRelative } from '../src/changes.js'

test('parses modified, staged-added, deleted, renamed, untracked and conflicted files', () => {
  const out = [
    '1 .M N... 100644 100644 100644 a b src/x.ts',
    '1 A. N... 000000 100644 100644 0 b new.ts',
    '1 D. N... 100644 000000 000000 a 0 gone.ts',
    '2 R. N... 100644 100644 100644 a b R100 to name.ts',
    'from.ts',
    '? notes/todo.md',
    'u UU N... 100644 100644 100644 100644 a b c both.ts',
    '',
  ].join('\0')
  expect(parseChanges(out)).toEqual([
    { file: 'both.ts', oldFile: null, status: 'C', staged: false },
    { file: 'gone.ts', oldFile: null, status: 'D', staged: true },
    { file: 'new.ts', oldFile: null, status: 'A', staged: true },
    { file: 'notes/todo.md', oldFile: null, status: 'U', staged: false },
    { file: 'src/x.ts', oldFile: null, status: 'M', staged: false },
    { file: 'to name.ts', oldFile: 'from.ts', status: 'R', staged: true },
  ])
})

test('parses numstat including renames and binaries', () => {
  const m = parseNumstat(['3\t1\tsrc/x.ts', '-\t-\tlogo.png', '0\t0\t', 'from.ts', 'to.ts', ''].join('\0'))
  expect(m.get('src/x.ts')).toEqual({ additions: 3, deletions: 1 })
  expect(m.get('logo.png')).toEqual({ additions: null, deletions: null })
  expect(m.get('to.ts')).toEqual({ additions: 0, deletions: 0 })
})

test('rejects paths outside the worktree', () => {
  expect(safeRelative('src/a.ts')).toBe('src/a.ts')
  for (const bad of ['', '/etc/passwd', '../x', 'a/../../x', '.', 'a\0b']) expect(safeRelative(bad)).toBeNull()
})

test('lists and diffs a real repo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pa-changes-'))
  try {
    const git = (...a: string[]) => execFileSync('git', a, { cwd: dir })
    git('init', '-q', '-b', 'feat/x')
    await writeFile(join(dir, 'a.txt'), 'one\ntwo\n')
    await writeFile(join(dir, 'b.txt'), 'bye\n')
    git('add', '.')
    git('-c', 'user.email=a@b', '-c', 'user.name=a', 'commit', '-q', '-m', 'init')
    await writeFile(join(dir, 'a.txt'), 'one\n2\nthree\n')
    await rm(join(dir, 'b.txt'))
    await writeFile(join(dir, 'new.txt'), 'x\ny')
    expect(await listChanges(dir)).toEqual([
      { file: 'a.txt', oldFile: null, status: 'M', staged: false, additions: 2, deletions: 1 },
      { file: 'b.txt', oldFile: null, status: 'D', staged: false, additions: 0, deletions: 1 },
      { file: 'new.txt', oldFile: null, status: 'U', staged: false, additions: 2, deletions: 0 },
    ])
    expect((await fileDiff(dir, 'a.txt')).diff).toContain('+three')
    expect((await fileDiff(dir, 'new.txt')).diff).toContain('+x')
    git('rm', '-q', '--cached', 'b.txt')
    expect((await fileDiff(dir, 'b.txt')).diff).toContain('-bye')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('parses name-status of committed changes including renames and copies', () => {
  const out = ['M', 'src/x.ts', 'A', 'new.ts', 'D', 'gone.ts', 'R087', 'from.ts', 'to.ts', 'C100', 'a.ts', 'copy.ts', ''].join('\0')
  expect(parseNameStatus(out)).toEqual([
    { file: 'copy.ts', oldFile: null, status: 'A', staged: true },
    { file: 'gone.ts', oldFile: null, status: 'D', staged: true },
    { file: 'new.ts', oldFile: null, status: 'A', staged: true },
    { file: 'src/x.ts', oldFile: null, status: 'M', staged: true },
    { file: 'to.ts', oldFile: 'from.ts', status: 'R', staged: true },
  ])
})

test('lists committed changes against the merge-base with the target branch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pa-committed-'))
  try {
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=a', ...a], { cwd: dir })
    git('init', '-q', '-b', 'master')
    await writeFile(join(dir, 'a.txt'), 'one\n')
    await writeFile(join(dir, 'old.txt'), 'keep\nme\nhere\n')
    git('add', '.')
    git('commit', '-q', '-m', 'init')
    git('checkout', '-q', '-b', 'feat/x')
    await writeFile(join(dir, 'a.txt'), 'one\ntwo\n')
    git('mv', 'old.txt', 'renamed.txt')
    git('commit', '-qam', 'feat 1')
    await writeFile(join(dir, 'b.txt'), 'b\n')
    git('add', '.')
    git('commit', '-q', '-m', 'feat 2')
    // 基准往前走了不影响：只看 merge-base 之后本分支的
    git('checkout', '-q', 'master')
    await writeFile(join(dir, 'master-only.txt'), 'x\n')
    git('add', '.')
    git('commit', '-q', '-m', 'on master')
    git('checkout', '-q', 'feat/x')
    // 没提交的不算进来
    await writeFile(join(dir, 'a.txt'), 'dirty\n')

    const c = await listCommitted(dir, null)
    expect(c.base).toBe('master')
    expect(c.commits).toBe(2)
    expect(c.files).toEqual([
      { file: 'a.txt', oldFile: null, status: 'M', staged: true, additions: 1, deletions: 0 },
      { file: 'b.txt', oldFile: null, status: 'A', staged: true, additions: 1, deletions: 0 },
      { file: 'renamed.txt', oldFile: 'old.txt', status: 'R', staged: true, additions: 0, deletions: 0 },
    ])
    const d = await committedDiff(dir, 'a.txt', c.mergeBase!, null)
    expect(d.diff).toContain('+two')
    expect(d.diff).not.toContain('dirty')
    expect((await committedDiff(dir, 'renamed.txt', c.mergeBase!, 'old.txt')).diff).toContain('rename from old.txt')
    await expect(committedDiff(dir, 'a.txt', '--output=x', null)).rejects.toThrow()
    // 指定的目标分支不存在就往下退；都没有就是 null
    expect((await listCommitted(dir, 'nope')).base).toBe('master')
    git('branch', '-q', '-m', 'master', 'trunk')
    expect(await listCommitted(dir, null)).toEqual({ base: null, mergeBase: null, commits: 0, files: [] })
    expect((await listCommitted(dir, 'trunk')).commits).toBe(2)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
