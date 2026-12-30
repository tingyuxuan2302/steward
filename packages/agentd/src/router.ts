// 把来源事件变成任务：找第一个匹配的剧本，渲染提示词，带上回复目标。
import type { SlackTrigger, Task } from '@personal-agent/protocol'
import type { Ledger } from './ledger/ledger.js'
import { renderPrompt, type Playbook } from './playbooks.js'
import type { SlackMessage } from './slack/client.js'

export interface RouteDeps {
  playbooks: Playbook[]
  ledger: Ledger
  defaultCwd: string
  /** 取上下文（线程里的，或私信最近几条；已格式化的文本）；失败时返回空串 */
  threadContext: (m: SlackMessage) => Promise<string>
}

/** 私信顶层消息按整个私信算一个会话；线程按线程；频道里的单条 @ 各算各的 */
export function slackObjectKey(m: Pick<SlackMessage, 'channel' | 'threadTs' | 'isDm' | 'ts'>): string {
  return m.threadTs ? `slack:${m.channel}:${m.threadTs}` : m.isDm ? `slack:${m.channel}` : `slack:${m.channel}:${m.ts}`
}

/** 第一个匹配这条消息的剧本 */
export function findSlackPlaybook(playbooks: Playbook[], m: Pick<SlackMessage, 'isDm'>): Playbook | null {
  return playbooks.find((p) => p.trigger.source === 'slack' && (m.isDm ? p.trigger.dm !== false : p.trigger.mention !== false)) ?? null
}

export async function routeSlack(m: SlackMessage, deps: RouteDeps): Promise<Task | null> {
  const pb = findSlackPlaybook(deps.playbooks, m)
  if (!pb) return null
  const objectKey = slackObjectKey(m)
  const trigger: SlackTrigger = {
    kind: 'slack',
    channel: m.channel,
    channelName: m.channelName,
    isDm: m.isDm,
    ts: m.ts,
    // 回到对方那条消息的线程里：线程里的回同一线程，顶层的（私信也一样）以那条消息开线程
    replyThreadTs: m.threadTs ?? m.ts,
    permalink: m.permalink,
    userId: m.userId,
    userName: m.userName,
    playbookId: pb.id,
    model: pb.model ?? null,
  }
  const thread = m.threadTs || m.isDm ? await deps.threadContext(m).catch(() => '') : ''
  const prompt = renderPrompt(pb.prompt, {
    text: m.text,
    userName: m.userName,
    where: m.isDm ? '私信' : `#${m.channelName}`,
    channelName: m.channelName,
    permalink: m.permalink,
    isDm: String(m.isDm),
    thread,
  })
  return deps.ledger.createTask({ source: 'slack', prompt, cwd: pb.cwd ?? deps.defaultCwd, objectKey, trigger })
}
