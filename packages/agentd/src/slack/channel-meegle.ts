// 需求群绑定的 Meegle 需求号：Meegle 建群（或把需求绑到已有群）时，机器人会在群里发一条
// 「Update group binding notification … story/detail/<id> … binded」。拿到这个号就能对上 feat/m-<id>-* 的 worktree。
import type { SlackApi } from './client.js'

export const CHANNEL_ID_RE = /^[CG][A-Z0-9]{6,}$/

/** 从消息文字里取绑定的需求号：只认绑定通知，群里讨论里顺带提到的其他需求不算 */
export function boundMeegleIds(texts: string[]): string[] {
  const ids: string[] = []
  for (const t of texts) {
    if (!/binding notification/i.test(t) || !/\bbinded\b|\bbound\b/i.test(t)) continue
    for (const m of t.matchAll(/\/(?:story|issue)\/detail\/(\d{6,})/g)) if (!ids.includes(m[1])) ids.push(m[1])
  }
  return ids
}

type Cached = { ids: string[]; at: number }
/** 绑定关系几乎不变：查到了缓存一天，没查到 10 分钟后再试（群可能刚绑上） */
const HIT_TTL = 24 * 3600_000
const MISS_TTL = 10 * 60_000

export class ChannelMeegle {
  private cache = new Map<string, Cached>()
  private inflight = new Map<string, Promise<string[]>>()

  constructor(
    private slack: () => SlackApi | null,
    private now: () => number = Date.now,
  ) {}

  async ids(channel: string): Promise<string[]> {
    if (!CHANNEL_ID_RE.test(channel)) return []
    const c = this.cache.get(channel)
    if (c && this.now() - c.at < (c.ids.length ? HIT_TTL : MISS_TTL)) return c.ids
    const running = this.inflight.get(channel)
    if (running) return running
    const p = this.lookup(channel).finally(() => this.inflight.delete(channel))
    this.inflight.set(channel, p)
    return p
  }

  private async lookup(channel: string): Promise<string[]> {
    const slack = this.slack()
    if (!slack) return []
    let ids: string[]
    try {
      const hits = await slack.searchMessages(`in:<#${channel}> binded`, 20)
      ids = boundMeegleIds(hits.filter((m) => m.channel === channel).map((m) => m.text))
    } catch {
      return [] // Slack 一时出错不缓存，下次再查
    }
    this.cache.set(channel, { ids, at: this.now() })
    return ids
  }
}
