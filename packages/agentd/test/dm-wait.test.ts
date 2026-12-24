import { expect, test } from 'vitest'
import { dmWaitKey, dmWaitKeys, sentDm } from '../src/slack/dm-wait.js'

const TOOL = 'mcp__plugin_slack_slack__slack_send_message'
const res = (o: unknown) => [{ type: 'text', text: JSON.stringify(o) }]

test('认出 Slack 插件发出的私信（真实返回格式）', () => {
  const out = res({
    message_link: 'https://x.slack.com/archives/D0EXAMPLE01/p1796803321377869',
    message_context: { message_ts: '1796803321.377869', channel_id: 'D0EXAMPLE01' },
  })
  const d = sentDm(TOOL, { channel_id: 'U0EXAMPLE01', message: 'hi' }, out)
  expect(d).toEqual({ channel: 'D0EXAMPLE01', ts: '1796803321.377869', threadTs: null })
  expect(dmWaitKey(d!)).toBe('slack:D0EXAMPLE01')
})

test('包在 {content} 里、只有链接也认；私信线程按线程挂', () => {
  const d = sentDm(TOOL, { channel_id: 'D1', thread_ts: '10.1', message: 'x' }, { content: res({ message_link: 'https://x.slack.com/archives/D1/p1700000000123456' }) })
  expect(d).toEqual({ channel: 'D1', ts: '1700000000.123456', threadTs: '10.1' })
  expect(dmWaitKey(d!)).toBe('slack:D1:10.1')
})

test('频道消息、别的工具、返回解析不了的都不算', () => {
  expect(sentDm(TOOL, {}, res({ message_context: { message_ts: '1.2', channel_id: 'C1' } }))).toBeNull()
  expect(sentDm('mcp__plugin_slack_slack__slack_send_message_draft', {}, res({ message_context: { message_ts: '1.2', channel_id: 'D1' } }))).toBeNull()
  expect(sentDm(TOOL, {}, 'error: not_in_channel')).toBeNull()
})

test('顶层私信同时挂在私信和这条消息的线程上；线程里发的只挂线程', () => {
  expect(dmWaitKeys({ channel: 'D1', ts: '20.1', threadTs: null })).toEqual(['slack:D1', 'slack:D1:20.1'])
  expect(dmWaitKeys({ channel: 'D1', ts: '20.1', threadTs: '10.1' })).toEqual(['slack:D1:10.1'])
})
