import type { QueuedFor, Task } from '@personal-agent/protocol'
import type { Ledger } from './ledger/ledger.js'

export interface TaskQueueDeps {
  ledger: Ledger
  /** 同时跑几个任务，0 为不限 */
  maxConcurrency: number
  run: (t: Task, signal: AbortController) => Promise<Task>
  /** 某个任务结束、运行位释放之后调用（此时 counts() 已是新值）。 */
  onSettled?: () => void
  /** 电脑是不是真醒着；合盖期间的短暂唤醒里先排着，等真醒了再开跑。不传就不检查 */
  awake?: () => Promise<boolean>
  /** 没醒时隔多久再看一次 */
  awakeRetryMs?: number
}

export class TaskQueue {
  private pending: Task[] = []
  private stopped = false
  private checkingAwake = false
  private running = new Map<string, { task: Task; abort: AbortController }>()

  constructor(private deps: TaskQueueDeps) {}

  enqueue(t: Task): void {
    this.pending.push(t)
    this.kick()
  }

  /** 你在对话里接着说的话：不排队、不受并发上限和暂停限制，马上开跑 */
  startNow(t: Task): void {
    // 正在退出：留着排队状态，下次启动接着跑
    if (!this.stopped) this.start(t)
  }

  counts(): { running: number; queued: number } {
    // 任务已有最终结果、只是运行位还没释放（SDK 子进程在退出）的，不再算进行中
    const final = new Set(['done', 'failed', 'cancelled', 'waiting_you'])
    const running = [...this.running.keys()].filter((id) => !final.has(this.deps.ledger.getTask(id)?.status ?? 'done')).length
    return { running, queued: this.pending.length }
  }

  /** 运行中和排队中的任务（退出时记下来，下次启动接着跑） */
  ids(): string[] {
    return [...this.running.keys(), ...this.pending.map((t) => t.id)]
  }

  /** config.yaml 改了并发上限：调大立刻多开，调小不打断正在跑的 */
  setMaxConcurrency(n: number): void {
    this.deps.maxConcurrency = n
    this.kick()
  }

  cancel(taskId: string): boolean {
    const i = this.pending.findIndex((t) => t.id === taskId)
    if (i >= 0) {
      this.pending.splice(i, 1)
      this.deps.ledger.updateTask(taskId, { status: 'cancelled', error: '已取消', finishedAt: new Date().toISOString() })
      return true
    }
    const r = this.running.get(taskId)
    if (r) {
      r.abort.abort()
      return true
    }
    return false
  }

  /** 关机：不再启动新任务；运行中的以 reason 中止（Runner 据此记为中断），排队的留给下次启动恢复。 */
  shutdown(reason: unknown = 'agentd-shutdown'): void {
    this.stopped = true
    for (const r of this.running.values()) r.abort.abort(reason)
  }

  /** 尝试启动排队中的任务；暂停解除后由外部调用。 */
  kick(): void {
    if (!this.deps.awake || this.deps.ledger.getPaused()) return this.drain()
    if (this.checkingAwake || this.stopped || !this.pending.length) return
    this.checkingAwake = true
    void this.deps
      .awake()
      .catch(() => true)
      .then((ok) => {
        this.checkingAwake = false
        if (ok) this.drain()
        else {
          if (!this.stopped) for (const t of this.pending) this.noteWait(t, 'asleep')
          setTimeout(() => this.kick(), this.deps.awakeRetryMs ?? 5000).unref?.()
        }
      })
  }

  private drain(): void {
    if (this.stopped) return
    if (this.deps.ledger.getPaused()) {
      for (const t of this.pending) this.noteWait(t, 'paused')
      return
    }
    const busyKeys = new Set([...this.running.values()].map((r) => r.task.objectKey).filter((k): k is string => k !== null))
    const limit = this.deps.maxConcurrency || Infinity
    for (let i = 0; i < this.pending.length && this.running.size < limit; ) {
      const t = this.pending[i]
      if (t.objectKey !== null && busyKeys.has(t.objectKey)) {
        i++
        continue
      }
      this.pending.splice(i, 1)
      if (t.objectKey !== null) busyKeys.add(t.objectKey)
      this.start(t)
    }
    for (const t of this.pending) this.noteWait(t, t.objectKey !== null && busyKeys.has(t.objectKey) ? 'same_object' : 'limit')
  }

  /** 记下还在排的任务在等什么（客户端照着显示）；没变就不写，免得反复推送 */
  private noteWait(t: Task, why: QueuedFor): void {
    const cur = this.deps.ledger.getTask(t.id)
    if (cur?.status === 'queued' && cur.queuedFor !== why) this.deps.ledger.updateTask(t.id, { queuedFor: why })
  }

  private start(t: Task): void {
    const abort = new AbortController()
    this.running.set(t.id, { task: t, abort })
    void Promise.resolve()
      .then(() => this.deps.run(t, abort))
      .catch((e: unknown) => {
        const current = this.deps.ledger.getTask(t.id)
        if (current && !['done', 'failed', 'cancelled', 'waiting_you'].includes(current.status)) {
          this.deps.ledger.updateTask(t.id, { status: 'failed', error: e instanceof Error ? e.message : String(e), finishedAt: new Date().toISOString() })
        }
      })
      .finally(() => {
        this.running.delete(t.id)
        this.kick()
        this.deps.onSettled?.()
      })
  }
}
