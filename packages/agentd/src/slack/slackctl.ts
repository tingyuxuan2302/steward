// 通过本机 slackctl（读 Slack 桌面端登录态）访问 Slack，不需要建 App。命令与输出见 github.com/Cluas/slackctl
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { filesNote, SlackError, type ConversationInfo, type HistoryMessage, type SlackApi, type SlackFile, type SlackMessage } from './client.js'

export type SlackctlExec = (args: string[]) => Promise<string>

/** 找 slackctl：PATH 里的，或 ~/.local/bin/slackctl */
export function findSlackctl(): string | null {
  for (const dir of (process.env.PATH ?? '').split(':').concat(join(homedir(), '.local', 'bin'))) {
    const p = join(dir, 'slackctl')
    if (dir && existsSync(p)) return p
  }
  return null
}

export function slackctlExec(bin: string): SlackctlExec {
  return (args) =>
    new Promise((resolve, reject) => {
      execFile(bin, args, { timeout: 30000, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) reject(new Error(`slackctl ${args.slice(0, 2).join(' ')} 失败：${(stderr || err.message).trim().split('\n')[0]}`))
        else resolve(stdout)
      })
    })
}

type Json = Record<string, unknown>
const str = (v: unknown) => (v === undefined || v === null ? '' : String(v))

export class SlackctlClient implements SlackApi {
  private workspaceUrl: string | null = null
  private profiles = new Map<string, { name: string | null; isBot: boolean }>()

  constructor(private exec: SlackctlExec) {}

  private async json<T>(args: string[]): Promise<T> {
    return JSON.parse(await this.exec(args)) as T
  }

  async authTest(): Promise<{ userId: string; team: string }> {
    const d = await this.json<Json>(['auth', 'test'])
    // 按 Slack 错误码抛，poller 才认得出是登录失效（invalid_auth 等），提示重新登录
    if (d.ok === false) throw new SlackError(str(d.error) || 'invalid_auth')
    this.workspaceUrl = str(d.url) || null
    return { userId: str(d.user_id), team: str(d.team) }
  }

  async searchMessages(query: string, count = 50): Promise<SlackMessage[]> {
    const d = await this.json<{ messages?: Json[] }>(['search', 'messages', query, '--limit', String(count)])
    return (d.messages ?? []).map((m) => {
      const channel = str(m.channel_id)
      const channelName = str(m.channel_name)
      const permalink = str(m.permalink)
      const fromLink = permalink.match(/[?&]thread_ts=([\d.]+)/)?.[1] ?? null
      const threadTs = str(m.thread_ts) || fromLink
      return {
        channel,
        channelName,
        isDm: channel.startsWith('D') || channelName.startsWith('mpdm-'),
        ts: str(m.ts),
        threadTs: threadTs && threadTs !== str(m.ts) ? threadTs : null,
        userId: str(m.user),
        userName: str(m.user_name),
        text: str(m.text),
        permalink,
        isBot: !m.user,
      }
    })
  }

  async postMessage(o: { channel: string; text: string; threadTs?: string | null }): Promise<{ channel: string; ts: string }> {
    const args = ['message', 'send', o.channel, o.text]
    if (o.threadTs) args.push('--thread-ts', o.threadTs)
    const d = await this.json<Json>(args)
    if (d.ok === false) throw new Error(`发送失败：${str(d.error)}`)
    const ts = str(d.ts) || str((d.message as Json | undefined)?.ts)
    return { channel: str(d.channel) || str(d.channel_id) || o.channel, ts }
  }

  async replies(channel: string, ts: string, limit = 30): Promise<{ userId: string; text: string; ts: string }[]> {
    const list = await this.json<Json[]>(['message', 'list', channel, '--thread-ts', ts, '--limit', String(limit)])
    return list.map((m) => ({ userId: str(m.user), text: str(m.text) || filesNote(m.files), ts: str(m.ts) }))
  }

  async history(channel: string, limit = 20): Promise<HistoryMessage[]> {
    const list = await this.json<Json[]>(['message', 'list', channel, '--limit', String(limit)])
    return list.map((m) => {
      const thread = str(m.thread_ts)
      return { userId: str(m.user), text: str(m.text) || filesNote(m.files), ts: str(m.ts), threadTs: thread && thread !== str(m.ts) ? thread : null }
    })
  }

  /** 私信和群私信的列表：查不到的会话按频道算；碰到不认识的会话时最多每 5 分钟重拉一次（新建的群私信） */
  private dms: { at: number; map: Map<string, ConversationInfo> } | null = null

  async conversationInfo(channel: string): Promise<ConversationInfo | null> {
    if (channel.startsWith('D')) return { kind: 'im', name: '' }
    const stale = !this.dms || (!this.dms.map.has(channel) && Date.now() - this.dms.at > 5 * 60_000)
    if (stale) {
      try {
        const list = await this.json<Json[]>(['channel', 'list', '--types', 'im,mpim', '--limit', '1000'])
        const map = new Map<string, ConversationInfo>()
        for (const c of list) map.set(str(c.id), { kind: c.is_im ? 'im' : 'mpim', name: c.is_im ? '' : str(c.name) })
        this.dms = { at: Date.now(), map }
      } catch {
        if (!this.dms) return null
      }
    }
    return this.dms!.map.get(channel) ?? { kind: 'channel', name: '' }
  }

  async messageFiles(channel: string, ts: string): Promise<SlackFile[]> {
    const m = await this.json<Json>(['message', 'get', channel, ts])
    return ((m.files ?? []) as Json[]).map((f) => ({ id: str(f.id), name: str(f.name) || str(f.id), mimetype: str(f.mimetype) })).filter((f) => f.id)
  }

  async downloadFile(file: SlackFile, dest: string): Promise<void> {
    await this.exec(['file', 'download', file.id, '--output', dest])
  }

  async permalink(channel: string, ts: string): Promise<string | null> {
    if (!this.workspaceUrl) await this.authTest().catch(() => undefined)
    if (!this.workspaceUrl) return null
    return `${this.workspaceUrl.replace(/\/?$/, '/')}archives/${channel}/p${ts.replace('.', '')}`
  }

  /** 用户资料（名字、是否机器人）；查到才缓存，失败下次再试 */
  private async profile(userId: string): Promise<{ name: string | null; isBot: boolean } | null> {
    if (!userId) return null
    const hit = this.profiles.get(userId)
    if (hit) return hit
    try {
      const u = await this.json<Json>(['user', 'get', userId])
      const profile = (u.profile ?? {}) as Json
      const name = str(u.real_name) || str(profile.display_name) || str(profile.real_name) || str(u.name) || null
      const p = { name, isBot: Boolean(u.is_bot) }
      this.profiles.set(userId, p)
      return p
    } catch {
      return null
    }
  }

  async userName(userId: string): Promise<string | null> {
    return (await this.profile(userId))?.name ?? null
  }

  /** Google Calendar、Meegle 这类应用账号也有用户 ID，搜索结果里看不出来，只能查资料 */
  async isBotUser(userId: string): Promise<boolean> {
    return (await this.profile(userId))?.isBot ?? false
  }
}
