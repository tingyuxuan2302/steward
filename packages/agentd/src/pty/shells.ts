// 你自己开的 shell：挂在任务下就在任务目录里开，全局的给什么目录就在哪里开。进程交给 Terminals 管。
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { basename } from 'node:path'
import type { TerminalSession } from '@personal-agent/protocol'
import { childEnv } from '../runner/terminal-runner.js'
import { DEFAULT_SIZE, type PtySpawn, type Terminals } from './terminals.js'

export interface ShellDeps {
  terminals: Terminals
  spawn: PtySpawn
  /** 默认 $SHELL，没有时 /bin/zsh */
  shell?: string
  env?: NodeJS.ProcessEnv
  now?: () => string
}

/** command：shell 起来后替你敲进去执行的命令（比如重新登录），跑完 shell 还留着，看结果、接着用都行 */
export function openShell(deps: ShellDeps, o: { taskId: string | null; cwd: string; cols?: number; rows?: number; command?: string }): TerminalSession {
  let isDir = false
  try {
    isDir = statSync(o.cwd).isDirectory()
  } catch {
    // 不存在
  }
  if (!isDir) throw new Error(`目录不存在：${o.cwd}`)
  const env = deps.env ?? process.env
  const shell = deps.shell ?? env.SHELL ?? '/bin/zsh'
  const id = `sh-${randomUUID()}`
  const proc = deps.spawn(shell, ['-l'], {
    cwd: o.cwd,
    env: childEnv(env, { TERM: 'xterm-256color', COLORTERM: 'truecolor' }),
    cols: o.cols ?? DEFAULT_SIZE.cols,
    rows: o.rows ?? DEFAULT_SIZE.rows,
  })
  const meta = {
    kind: 'shell' as const,
    taskId: o.taskId,
    cwd: o.cwd,
    title: basename(o.cwd) || o.cwd,
    createdAt: (deps.now ?? (() => new Date().toISOString()))(),
  }
  deps.terminals.attach(id, proc, { cols: o.cols ?? DEFAULT_SIZE.cols, rows: o.rows ?? DEFAULT_SIZE.rows }, meta)
  // shell 还在加载 rc 时写进去的字会先攒在输入缓冲里，提示符出来后照常执行
  if (o.command) proc.write(`${o.command}\r`)
  return { id, ...meta, alive: true }
}

/** 某个任务的终端（claude 在前，shell 按开的先后）；taskId 为 null 时是不挂任务的 shell */
export function listSessions(
  taskId: string | null,
  deps: { terminals: Terminals; getTask: (id: string) => { cwd: string; createdAt: string } | null },
): TerminalSession[] {
  const out: TerminalSession[] = []
  if (taskId) {
    const task = deps.getTask(taskId)
    const info = task ? deps.terminals.info(taskId) : null
    if (task && info) out.push({ id: taskId, kind: 'claude', taskId, cwd: task.cwd, title: 'claude', alive: info.alive, createdAt: task.createdAt })
  }
  for (const s of deps.terminals.list()) if (s.taskId === taskId) out.push(s)
  return out
}

/** 某个目录里挂着任务的 shell，不管是从哪条对话开的 */
export function listShellsIn(cwd: string, terminals: Terminals): TerminalSession[] {
  return terminals.list().filter((s) => s.taskId !== null && s.cwd === cwd)
}

/** 一个终端现在的样子：起来 / 退出时推给客户端刷新页签 */
export function sessionOf(id: string, deps: Parameters<typeof listSessions>[1]): TerminalSession | null {
  const m = deps.terminals.meta(id)
  if (m) return listSessions(m.taskId, deps).find((s) => s.id === id) ?? null
  return listSessions(id, deps).find((s) => s.id === id) ?? null
}
