import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { HookHub } from '../src/pty/hooks.js'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'

test('钩子带上来的 cwd 交给 onCwd；token 不对的不报', async () => {
  const seen: [string, string][] = []
  const hub = new HookHub({ onCwd: (id, cwd) => seen.push([id, cwd]) })
  const token = hub.register('t1', {}, () => ({}) as never)
  await hub.handle('t1', token, 'PostToolUse', { cwd: '/repo/a' })
  await hub.handle('t1', 'bad', 'PostToolUse', { cwd: '/evil' })
  await hub.handle('t1', token, 'Stop', {})
  expect(seen).toEqual([['t1', '/repo/a']])
})

test('claude 当前目录记在 ledger 里，重新打开库还在', async () => {
  const paths = resolvePaths(await mkdtemp(join(tmpdir(), 'live-cwd-')))
  await ensureDataDir(paths)
  let ledger = Ledger.open(paths)
  const t = ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/tmp' })
  expect(ledger.liveCwd(t.id)).toBeNull()
  ledger.setLiveCwd(t.id, '/repo/a')
  ledger.close()
  ledger = Ledger.open(paths)
  expect(ledger.liveCwd(t.id)).toBe('/repo/a')
  ledger.close()
})
