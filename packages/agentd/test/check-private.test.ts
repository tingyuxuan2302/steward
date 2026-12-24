import { execFileSync } from 'node:child_process'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { parseTerms, scanForPrivateTerms, scanPush } from '../../../scripts/check-private.js'

test('scanForPrivateTerms reports file and line, case-insensitive', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pa-scan-'))
  const f = join(dir, 'a.ts')
  await writeFile(f, 'a\nfoo.Internal.example\nclean\n')
  expect(await scanForPrivateTerms([f], ['internal.example', '  ', ''])).toEqual([{ file: f, line: 2, term: 'internal.example' }])
})

test('terms: comments are skipped, /…/ is a regex', () => {
  const ms = parseTerms(['# 注释', '/\\bABC\\b/', 'acme'])
  expect(ms.map((m) => m.term)).toEqual(['/\\bABC\\b/', 'acme'])
  expect(ms[0].test('xabcx')).toBe(false)
  expect(ms[0].test('the abc page')).toBe(true)
})

test('scanPush checks every unpushed commit: a term added then removed later is still caught', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pa-push-'))
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' }).trim()
  const commit = async (text: string, msg: string) => {
    await writeFile(join(dir, 'a.ts'), text)
    git('add', 'a.ts')
    git('commit', '-qm', msg)
    return git('rev-parse', 'HEAD')
  }
  git('init', '-q')
  const zero = '0'.repeat(40)
  const push = (sha: string, ref = 'refs/heads/x') => scanPush(dir, 'origin', `refs/heads/x ${sha} ${ref} ${zero}\n`, ['secretco'])

  const pushed = await commit('SecretCo\n', 'old')
  git('update-ref', 'refs/remotes/origin/main', pushed)
  // 远端已有的不再报；删掉私有词的提交也不报
  const clean = await commit('ok\n', 'clean up')
  expect(push(clean)).toEqual([])

  const bad = await commit('ok\nsecretco\n', 'add')
  const fixed = await commit('ok\n', 'remove')
  expect(push(fixed)).toEqual([{ file: `${bad.slice(0, 8)} a.ts`, line: 2, term: 'secretco' }])
  expect(push(clean, 'refs/heads/secretco-x')).toHaveLength(1)
  expect(push(zero)).toEqual([])

  git('reset', '-q', '--hard', clean)
  expect(push(await commit('ok2\n', 'talk about SecretCo'))[0].file).toContain('提交说明')
})
