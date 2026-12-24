// 任务的 Slack 回复目标：Slack 触发的看 trigger，其余任务看派活时绑定的会话。
import type { ReplyTarget, Task } from '@personal-agent/protocol'

export function replyTargetOf(task: Pick<Task, 'trigger' | 'replyTarget'>): ReplyTarget | null {
  const t = task.trigger
  if (t) return { channel: t.channel, threadTs: t.replyThreadTs, permalink: t.permalink }
  return task.replyTarget ?? null
}

/**
 * 解析 Slack 消息链接：https://xxx.slack.com/archives/<channel>/p<ts16>[?thread_ts=...]
 * 回复发到这条消息所在的线程（链接本身是线程里的回复时取 thread_ts，否则以这条消息开线程）。
 */
export function parseSlackPermalink(link: string): ReplyTarget | null {
  let u: URL
  try {
    u = new URL(link.trim())
  } catch {
    return null
  }
  if (!/(^|\.)slack\.com$/.test(u.hostname)) return null
  const m = u.pathname.match(/^\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})\/?$/)
  if (!m) return null
  const ts = `${m[2]}.${m[3]}`
  const thread = u.searchParams.get('thread_ts')
  return { channel: m[1]!, threadTs: thread && /^\d+\.\d+$/.test(thread) ? thread : ts, permalink: `${u.origin}${u.pathname}${u.search}` }
}
