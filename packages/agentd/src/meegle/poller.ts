// Meegle 来源：定时拉要我跟进的缺陷和排期缺口，只放内存；变了才通知客户端。
import type { AgentState, MeegleItem } from '@personal-agent/protocol'
import { MeegleError, type MeegleClient } from './cli.js'

export interface MeeglePollerDeps {
  /** 没装 meegle 或没配空间时为 null，off 写明原因 */
  client: MeegleClient | null
  off?: string
  onChange: (items: MeegleItem[]) => void
  now?: () => Date
}

const LOGIN_CMD = 'meegle auth login'
const LOGIN_HINT = `运行 ${LOGIN_CMD} 登录`

export class MeeglePoller {
  private list: MeegleItem[] = []
  private state: AgentState['meegle'] & object

  constructor(private deps: MeeglePollerDeps) {
    this.state = deps.client ? { status: 'off', detail: '正在读取' } : { status: 'off', detail: deps.off ?? '本机没有 meegle' }
  }

  items(): MeegleItem[] {
    return this.list
  }

  status(): AgentState['meegle'] & object {
    return this.state
  }

  /**
   * 登录失效期间探一下是不是已经重新登录了：是的话先把状态改成「正在读取」（客户端的横幅马上撤掉），返回 true 让调用方立刻拉一轮。
   * 一整轮要逐条查需求节点（十几秒），只靠整轮重试，登录后要等很久横幅才消失。
   */
  async checkLogin(): Promise<boolean> {
    const { client } = this.deps
    if (!client || !this.state.login) return false
    const ok = await client.authenticated().catch(() => false)
    if (ok && this.state.login) this.state = { status: 'off', detail: '已重新登录，正在读取' }
    return ok
  }

  /**
   * 拉一轮。缺陷只是一条查询（不到 1 秒），排期要逐条查需求节点（十几秒）：
   * gaps 为 false 时只拉缺陷，排期沿用上一次的，新缺陷能勤快地拉、不用跟着排期一起等。
   */
  async tick(o: { gaps?: boolean } = {}): Promise<void> {
    const { client } = this.deps
    if (!client) return
    const now = (this.deps.now ?? (() => new Date()))()
    const withGaps = o.gaps !== false
    // 只拉缺陷时：状态不是正常的（还没读到过排期、或上次排期失败）就先不动，等整轮去更新
    if (!withGaps && this.state.status !== 'ok') return
    // 两类分开拉：一类失败不影响另一类，失败的那类沿用上一次的结果
    const [bugs, gaps] = await Promise.allSettled([
      client.myOpenBugs(),
      withGaps ? client.scheduleGaps(now) : Promise.resolve(this.list.filter((i) => i.kind !== 'bug')),
    ])
    const prev = (k: (i: MeegleItem) => boolean) => this.list.filter(k)
    const next = [
      ...(bugs.status === 'fulfilled' ? bugs.value : prev((i) => i.kind === 'bug')),
      ...(gaps.status === 'fulfilled' ? gaps.value : prev((i) => i.kind !== 'bug')),
    ]
    const failed = [bugs, gaps].find((r): r is PromiseRejectedResult => r.status === 'rejected')
    if (failed) {
      const e = failed.reason
      this.state =
        e instanceof MeegleError && e.auth
          ? { status: 'off', detail: `meegle 未登录，${LOGIN_HINT}`, login: LOGIN_CMD }
          : { status: 'error', detail: e instanceof Error ? e.message : String(e) }
    } else {
      const n = (k: MeegleItem['kind']) => next.filter((i) => i.kind === k).length
      this.state = { status: 'ok', detail: `缺陷 ${n('bug')} · 漏排期 ${n('unscheduled')} · 未提测 ${n('untested')}${n('submitted') ? ` · 排期内已提测 ${n('submitted')}` : ''}` }
    }
    if (JSON.stringify(next) !== JSON.stringify(this.list)) {
      this.list = next
      this.deps.onChange(next)
    }
  }
}
