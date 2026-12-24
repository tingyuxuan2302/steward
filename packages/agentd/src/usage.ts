// Claude 订阅用量：用本机 Claude Code 存在钥匙串里的 OAuth 凭据，定时拉官方用量接口，只放内存。
import { execFile } from 'node:child_process'
import type { ClaudeUsage, UsageWindow } from '@personal-agent/protocol'

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'

interface RawWindow {
  utilization?: number | null
  resets_at?: string | null
}
interface RawLimit {
  kind?: string
  percent?: number | null
  resets_at?: string | null
  scope?: { model?: { display_name?: string | null } | null } | null
}
export interface RawUsage {
  five_hour?: RawWindow | null
  seven_day?: RawWindow | null
  limits?: RawLimit[] | null
}

const win = (w: RawWindow | null | undefined): UsageWindow | null =>
  w && typeof w.utilization === 'number' ? { percent: Math.round(w.utilization), resetsAt: w.resets_at ?? null } : null

/** 接口原始返回 → 客户端要的形状；按模型的周额度取 limits 里带 model 的 weekly_scoped */
export function parseUsage(raw: RawUsage, fetchedAt: Date): ClaudeUsage {
  const models = (raw.limits ?? [])
    .filter((l) => l.kind === 'weekly_scoped' && l.scope?.model?.display_name && typeof l.percent === 'number')
    .map((l) => ({ name: l.scope!.model!.display_name!, percent: l.percent!, resetsAt: l.resets_at ?? null }))
  return { fiveHour: win(raw.five_hour), sevenDay: win(raw.seven_day), models, fetchedAt: fetchedAt.toISOString(), error: null }
}

/** 从钥匙串读 Claude Code 的 access token；没登录过返回 null */
export function readClaudeToken(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null)
      try {
        resolve(JSON.parse(stdout).claudeAiOauth?.accessToken ?? null)
      } catch {
        resolve(null)
      }
    })
  })
}

export interface UsagePollerDeps {
  token?: () => Promise<string | null>
  fetchUsage?: (token: string) => Promise<RawUsage>
  now?: () => Date
}

async function defaultFetch(token: string): Promise<RawUsage> {
  const r = await fetch(USAGE_URL, {
    headers: { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
    signal: AbortSignal.timeout(10_000),
  })
  if (r.status === 401) throw new Error('Claude 登录已过期，打开一次 Claude Code 会自动续上')
  if (!r.ok) throw new Error(`用量接口返回 ${r.status}`)
  return (await r.json()) as RawUsage
}

export class UsagePoller {
  private current: ClaudeUsage | null = null
  private busy = false

  constructor(private deps: UsagePollerDeps = {}) {}

  usage(): ClaudeUsage | null {
    return this.current
  }

  /** 拉一次；返回结果有没有变（变了才需要推给客户端） */
  async tick(): Promise<boolean> {
    if (this.busy) return false
    this.busy = true
    const before = JSON.stringify(this.current)
    const now = (this.deps.now ?? (() => new Date()))()
    try {
      const token = await (this.deps.token ?? readClaudeToken)()
      if (!token) throw new Error('本机没有 Claude Code 登录凭据')
      this.current = parseUsage(await (this.deps.fetchUsage ?? defaultFetch)(token), now)
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e)
      // 失败时留着上一次的数字，只标出错因
      this.current = this.current
        ? { ...this.current, error }
        : { fiveHour: null, sevenDay: null, models: [], fetchedAt: now.toISOString(), error }
    } finally {
      this.busy = false
    }
    return JSON.stringify(this.current) !== before
  }
}
