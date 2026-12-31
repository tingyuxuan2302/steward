// 任务的伪终端：claude 在里面跑，输出存一段在内存里、整段落盘，客户端打开时先重放再接实时输出。
import { appendFileSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, rmSync, writeSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import pty from 'node-pty'

export interface PtyProc {
  readonly pid: number
  onData(cb: (data: string) => void): void
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): void
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
}

export type PtySpawn = (file: string, args: string[], o: { cwd: string; env: Record<string, string>; cols: number; rows: number }) => PtyProc

/** node-pty 的安装目录：启动时就定下来，之后仓库改名、删掉了才对得出来 */
const PTY_DIR = dirname(createRequire(import.meta.url).resolve('node-pty/package.json'))

/** 起不来时 node-pty 只会说「posix_spawnp failed.」：按能查到的情况说清楚缺了什么，都对不上返回 null */
export function spawnProblem(file: string, cwd: string, ptyDir = PTY_DIR): string | null {
  // 起终端要用装在 node_modules 里的小程序；agentd 自己已经在内存里，目录没了照样跑，只有起新终端会失败
  if (!existsSync(ptyDir)) return `agentd 的安装目录不在了（${ptyDir}），多半是仓库改名或挪走了：在新位置重新安装 agentd 之后才能起新的会话`
  if (isAbsolute(file) && !existsSync(file)) return `找不到 ${file}，可能被卸载或正在升级`
  if (!existsSync(cwd)) return `目录不存在：${cwd}`
  return null
}

export const nodePtySpawn: PtySpawn = (file, args, o) => {
  // 可执行文件、目录不在时 node-pty 不报错，进程只是一声不吭地退出，所以先查
  const problem = spawnProblem(file, o.cwd)
  if (problem) throw new Error(problem)
  const p = pty.spawn(file, args, { name: 'xterm-256color', cwd: o.cwd, env: o.env, cols: o.cols, rows: o.rows })
  return {
    pid: p.pid,
    onData: (cb) => void p.onData(cb),
    onExit: (cb) => void p.onExit(cb),
    write: (d) => p.write(d),
    resize: (c, r) => p.resize(c, r),
    kill: (s) => p.kill(s),
  }
}

/** 没人看时终端的大小 */
export const DEFAULT_SIZE = { cols: 120, rows: 40 }

/** 内存里留多少输出（字符数）；落盘的是全量，重放只读最后这么多 */
export const REPLAY_CHARS = 2_000_000

/** 你自己开的终端（shell）的说明；claude 的终端不带，由任务提供 */
export interface SessionMeta {
  kind: 'shell'
  taskId: string | null
  cwd: string
  title: string
  createdAt: string
}

interface Session {
  proc: PtyProc
  /** 最近的输出 */
  buffer: string
  cols: number
  rows: number
  /** 日志一直开着追加：每段输出都 open/close 一次会把主线程堵住（终端刷新很频繁，安全软件还会在 close 时扫描） */
  logFd: number | null
}

export interface TerminalsOptions {
  /** 每个任务一个 <taskId>.log */
  dir: string
  onOutput: (taskId: string, data: string) => void
  onState: (taskId: string, alive: boolean) => void
  replayChars?: number
}

export class Terminals {
  private sessions = new Map<string, Session>()
  /** 进程退出后还留着，直到 forget：页签还在，只是变成只读 */
  private metas = new Map<string, SessionMeta>()
  private exitWaiters = new Map<string, (() => void)[]>()
  private readonly replayChars: number

  constructor(private o: TerminalsOptions) {
    mkdirSync(o.dir, { recursive: true })
    this.replayChars = o.replayChars ?? REPLAY_CHARS
  }

  logPath(taskId: string): string {
    if (!/^[A-Za-z0-9-]+$/.test(taskId)) throw new Error(`任务 id 不合法：${taskId}`)
    return join(this.o.dir, `${taskId}.log`)
  }

  /** 接管一个刚起来的进程；同一任务之前的进程必须已经退出 */
  attach(taskId: string, proc: PtyProc, size = DEFAULT_SIZE, meta?: SessionMeta): void {
    if (this.sessions.has(taskId)) throw new Error(`任务 ${taskId} 的终端还在运行`)
    if (meta) this.metas.set(taskId, meta)
    // 先建好日志：跑过终端的任务即使还没输出，也查得到（info 不为 null）
    const s: Session = { proc, buffer: '', cols: size.cols, rows: size.rows, logFd: openSync(this.logPath(taskId), 'a') }
    this.sessions.set(taskId, s)
    proc.onData((data) => {
      s.buffer += data
      if (s.buffer.length > this.replayChars * 1.25) s.buffer = s.buffer.slice(-this.replayChars)
      writeLog(s, data)
      this.o.onOutput(taskId, data)
    })
    proc.onExit(() => {
      if (s.logFd !== null) {
        try {
          closeSync(s.logFd)
        } catch {
          // 忽略
        }
        s.logFd = null
      }
      if (this.sessions.get(taskId) === s) this.sessions.delete(taskId)
      this.o.onState(taskId, false)
      for (const w of this.exitWaiters.get(taskId) ?? []) w()
      this.exitWaiters.delete(taskId)
    })
    this.o.onState(taskId, true)
  }

  alive(taskId: string): boolean {
    return this.sessions.has(taskId)
  }

  /** 终端里那个进程的 pid；没在跑返回 null */
  pid(taskId: string): number | null {
    return this.sessions.get(taskId)?.proc.pid ?? null
  }

  /** 进程还活着的终端 id（任务的和 shell 的都有） */
  aliveIds(): string[] {
    return [...this.sessions.keys()]
  }

  /** 跑过终端（活着或留有输出）才有 */
  info(taskId: string): { alive: boolean } | null {
    if (this.sessions.has(taskId)) return { alive: true }
    return existsSync(this.logPath(taskId)) ? { alive: false } : null
  }

  /** 带说明的终端（shell），按开的先后 */
  list(): (SessionMeta & { id: string; alive: boolean })[] {
    return [...this.metas].map(([id, m]) => ({ ...m, id, alive: this.sessions.has(id) }))
  }

  meta(id: string): SessionMeta | null {
    return this.metas.get(id) ?? null
  }

  /** 结束进程并忘掉它：说明和日志都删掉 */
  async forget(id: string): Promise<void> {
    await this.kill(id)
    this.metas.delete(id)
    rmSync(this.logPath(id), { force: true })
  }

  write(taskId: string, data: string): boolean {
    const s = this.sessions.get(taskId)
    if (!s) return false
    s.proc.write(data)
    return true
  }

  resize(taskId: string, cols: number, rows: number): void {
    const s = this.sessions.get(taskId)
    if (!s || (s.cols === cols && s.rows === rows)) return
    s.cols = cols
    s.rows = rows
    try {
      s.proc.resize(cols, rows)
    } catch {
      // 进程刚退出
    }
  }

  /** 结束终端里的进程；返回它退出时 resolve 的 promise（不在跑则立即 resolve） */
  kill(taskId: string): Promise<void> {
    const s = this.sessions.get(taskId)
    if (!s) return Promise.resolve()
    const exited = new Promise<void>((resolve) => this.exitWaiters.set(taskId, [...(this.exitWaiters.get(taskId) ?? []), resolve]))
    try {
      s.proc.kill('SIGHUP')
    } catch {
      // 已经退出
    }
    // 不理 SIGHUP 的话 3 秒后强杀
    const t = setTimeout(() => {
      if (this.sessions.get(taskId) === s) {
        try {
          s.proc.kill('SIGKILL')
        } catch {
          // 已经退出
        }
      }
    }, 3000)
    t.unref?.()
    return exited.finally(() => clearTimeout(t))
  }

  killAll(): Promise<void> {
    return Promise.all([...this.sessions.keys()].map((id) => this.kill(id))).then(() => {})
  }

  /** 给新订阅的客户端重放：活着的用内存里那段，否则读日志末尾 */
  replay(taskId: string): string {
    const s = this.sessions.get(taskId)
    if (s) return s.buffer
    const path = this.logPath(taskId)
    if (!existsSync(path)) return ''
    const fd = openSync(path, 'r')
    try {
      const size = fstatSync(fd).size
      // 按字节读末尾；UTF-8 中间截断的头几个字节由解码器替换掉
      const len = Math.min(size, this.replayChars * 2)
      const buf = Buffer.alloc(len)
      readSync(fd, buf, 0, len, size - len)
      return buf.toString('utf8')
    } finally {
      closeSync(fd)
    }
  }

  /** 往日志里加一行说明（例如续跑分隔），也推给正在看的客户端 */
  note(taskId: string, text: string): void {
    const data = `\r\n\x1b[2m${text}\x1b[0m\r\n`
    const s = this.sessions.get(taskId)
    if (s?.logFd != null) writeLog(s, data)
    else {
      try {
        appendFileSync(this.logPath(taskId), data)
      } catch {
        // 忽略
      }
    }
    if (s) s.buffer += data
    this.o.onOutput(taskId, data)
  }
}

function writeLog(s: Session, data: string): void {
  if (s.logFd === null) return
  try {
    writeSync(s.logFd, data)
  } catch {
    // 落盘失败不影响实时输出
  }
}
