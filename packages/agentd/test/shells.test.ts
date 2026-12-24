import { existsSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import { listSessions, listShellsIn, openShell, sessionOf } from '../src/pty/shells.js'
import { Terminals, type PtyProc, type PtySpawn } from '../src/pty/terminals.js'

class FakeProc implements PtyProc {
  pid = 1
  private exit: ((e: { exitCode: number }) => void)[] = []
  written: string[] = []
  onData() {}
  onExit(cb: (e: { exitCode: number }) => void) {
    this.exit.push(cb)
  }
  write(d: string) {
    this.written.push(d)
  }
  resize() {}
  kill() {
    for (const cb of this.exit) cb({ exitCode: 0 })
  }
}

let root: string
let terminals: Terminals
let spawned: { file: string; args: string[]; cwd: string; env: Record<string, string>; proc: FakeProc }[]
const spawn: PtySpawn = (file, args, o) => {
  const proc = new FakeProc()
  spawned.push({ file, args, cwd: o.cwd, env: o.env, proc })
  return proc
}
const task = { cwd: '/w/repo', createdAt: '2026-12-04T00:00:00Z' }
const deps = () => ({ terminals, getTask: (id: string) => (id === 'tk1' ? task : null) })

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'pa-shells-'))
  terminals = new Terminals({ dir: join(root, 'terminals'), onOutput: () => {}, onState: () => {} })
  spawned = []
})

test('opens a login shell in the directory, without the parent Claude Code session markers', () => {
  const s = openShell({ terminals, spawn, shell: '/bin/zsh', env: { PATH: '/bin', CLAUDECODE: '1' }, now: () => 'T' }, { taskId: 'tk1', cwd: root })
  expect(s).toMatchObject({ kind: 'shell', taskId: 'tk1', cwd: root, alive: true, createdAt: 'T' })
  expect(s.id).toMatch(/^sh-/)
  expect(spawned[0]).toMatchObject({ file: '/bin/zsh', args: ['-l'], cwd: root })
  expect(spawned[0].env.CLAUDECODE).toBeUndefined()
  expect(spawned[0].env.TERM).toBe('xterm-256color')
  expect(terminals.write(s.id, 'ls\r')).toBe(true)
  expect(spawned[0].proc.written).toEqual(['ls\r'])
})

test('带 command 时 shell 起来就替你敲进去执行', () => {
  openShell({ terminals, spawn }, { taskId: null, cwd: root, command: 'meegle auth login' })
  expect(spawned[0].proc.written).toEqual(['meegle auth login\r'])
})

test('refuses a directory that does not exist', () => {
  expect(() => openShell({ terminals, spawn }, { taskId: null, cwd: join(root, 'missing') })).toThrow('目录不存在')
  expect(spawned).toEqual([])
})

test('lists a task: its claude terminal first, then its shells; global shells apart', () => {
  terminals.attach('tk1', new FakeProc())
  const a = openShell({ terminals, spawn }, { taskId: 'tk1', cwd: root })
  const g = openShell({ terminals, spawn }, { taskId: null, cwd: root })
  expect(listSessions('tk1', deps()).map((s) => [s.id, s.kind])).toEqual([
    ['tk1', 'claude'],
    [a.id, 'shell'],
  ])
  expect(listSessions(null, deps()).map((s) => s.id)).toEqual([g.id])
  // 按目录列：同一个 worktree 里不管哪条对话开的都算，全局的不算
  const b = openShell({ terminals, spawn }, { taskId: 'tk2', cwd: root })
  expect(listShellsIn(root, terminals).map((s) => s.id)).toEqual([a.id, b.id])
  expect(listShellsIn('/elsewhere', terminals)).toEqual([])
  expect(sessionOf('tk1', deps())).toMatchObject({ kind: 'claude', cwd: '/w/repo', title: 'claude' })
})

test('an exited shell stays as a read-only tab until it is forgotten', async () => {
  const s = openShell({ terminals, spawn }, { taskId: null, cwd: root })
  await terminals.kill(s.id)
  expect(sessionOf(s.id, deps())).toMatchObject({ alive: false })
  expect(existsSync(terminals.logPath(s.id))).toBe(true)
  await terminals.forget(s.id)
  expect(sessionOf(s.id, deps())).toBeNull()
  expect(existsSync(terminals.logPath(s.id))).toBe(false)
})
