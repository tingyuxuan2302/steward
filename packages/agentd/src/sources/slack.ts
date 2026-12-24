// Slack 来源：每次轮询用搜索找「别人发给我的私信」和「@我」的新消息。
// 只处理上线之后的消息（首次轮询只记起点）；搜索有索引延迟，所以回看 10 分钟、靠事件表去重。
import type { Ledger } from '../ledger/ledger.js'
import type { SlackApi, SlackMessage } from '../slack/client.js'

export const SLACK_LOOKBACK_SECONDS = 600

export interface SlackSourceDeps {
  client: SlackApi
  ledger: Ledger
  /** 我自己的 Slack 用户 ID */
  me: string
  now?: () => Date
}

const day = (d: Date) => d.toISOString().slice(0, 10)

export class SlackSource {
  constructor(private deps: SlackSourceDeps) {}

  async poll(): Promise<SlackMessage[]> {
    const { client, ledger, me } = this.deps
    const now = (this.deps.now ?? (() => new Date()))()
    const since = ledger.getCursor('slack.since')
    if (!since) {
      ledger.setCursor('slack.since', String(Math.floor(now.getTime() / 1000)))
      return []
    }
    const latest = Number(ledger.getCursor('slack.latest') ?? since)
    const floor = Math.max(Number(since), latest - SLACK_LOOKBACK_SECONDS)
    // after: 是按天、不含当天，往前多取一天，再按 ts 精确过滤
    const after = day(new Date((floor - 86400) * 1000))
    const results = [
      ...(await client.searchMessages(`is:dm -from:<@${me}> after:${after}`)),
      ...(await client.searchMessages(`<@${me}> -from:<@${me}> after:${after}`)),
    ]
    const seen = new Set<string>()
    const fresh: SlackMessage[] = []
    for (const m of results.sort((a, b) => Number(a.ts) - Number(b.ts))) {
      const key = `${m.channel}:${m.ts}`
      if (seen.has(key)) continue
      seen.add(key)
      if (Number(m.ts) <= floor || m.userId === me || m.isBot) continue
      if (!ledger.recordEvent('slack', key, m)) continue
      fresh.push(m)
    }
    const maxTs = Math.max(latest, ...results.map((m) => Number(m.ts)).filter((n) => Number.isFinite(n)))
    ledger.setCursor('slack.latest', String(maxTs))
    return fresh
  }
}
