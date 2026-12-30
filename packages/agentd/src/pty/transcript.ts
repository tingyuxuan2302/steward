// 读 claude 自己写的会话 jsonl，把主线的 user / assistant 消息追加进任务的执行日志。
import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** claude 存会话的位置：~/.claude/projects/<cwd 里非字母数字换成 -> /<sessionId>.jsonl */
export function sessionFile(cwd: string, sessionId: string, home = homedir()): string {
  return join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`)
}

export const fileSize = (path: string): number => {
  try {
    return statSync(path).size
  } catch {
    return 0
  }
}

/** 终端里会显示、对话也要看得到的系统消息：斜杠命令的输出、压缩完成、API 出错正在重试 */
const SYSTEM_SHOWN = new Set(['local_command', 'compact_boundary', 'api_error'])

/** 要进执行日志的行：主线（不是子 agent）的 user / assistant 消息，和上面这几种系统消息 */
export function keepLine(o: Record<string, unknown>): boolean {
  if (o.isSidechain === true) return false
  return o.type === 'user' || o.type === 'assistant' || (o.type === 'system' && SYSTEM_SHOWN.has(String(o.subtype)))
}

/** /goal 的进展：claude 每次想停下都会核对一遍目标，把结果写进会话日志 */
export function goalStatusOf(o: Record<string, unknown>): { met: boolean; set: boolean } | null {
  const a = o.attachment as { type?: unknown; met?: unknown; sentinel?: unknown } | undefined
  if (o.isSidechain === true || a?.type !== 'goal_status') return null
  return { met: a.met === true, set: a.sentinel === true }
}

export class TranscriptTail {
  private path: string | null = null
  private offset = 0
  private partial = ''
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    private onEntry: (message: Record<string, unknown>) => void,
    private intervalMs = 500,
    private onGoal: (g: { met: boolean; set: boolean }) => void = () => {},
  ) {}

  /** 从 offset 开始跟这个文件；换了文件（续跑换了会话）就从新文件的 offset 接着读 */
  follow(path: string, offset: number): void {
    if (this.path === path) return
    this.flush()
    this.path = path
    this.offset = offset
    this.partial = ''
    this.timer ??= setInterval(() => this.flush(), this.intervalMs)
    this.timer.unref?.()
  }

  get following(): string | null {
    return this.path
  }

  /** 把文件里新写的完整行读出来 */
  flush(): void {
    const path = this.path
    if (!path || !existsSync(path)) return
    const fd = openSync(path, 'r')
    try {
      const size = fstatSync(fd).size
      if (size < this.offset) this.offset = 0 // 文件被截断重写
      if (size === this.offset) return
      const buf = Buffer.alloc(size - this.offset)
      readSync(fd, buf, 0, buf.length, this.offset)
      this.offset = size
      const text = this.partial + buf.toString('utf8')
      const lines = text.split('\n')
      this.partial = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const o = JSON.parse(line) as Record<string, unknown>
          const goal = goalStatusOf(o)
          if (goal) this.onGoal(goal)
          if (keepLine(o)) this.onEntry(o)
        } catch {
          // 坏行跳过
        }
      }
    } finally {
      closeSync(fd)
    }
  }

  stop(): void {
    this.flush()
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }
}
