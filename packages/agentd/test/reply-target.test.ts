import { expect, test } from 'vitest'
import { parseSlackPermalink, replyTargetOf } from '../src/slack/reply-target.js'

test('parses Slack message links into a thread to reply in', () => {
  expect(parseSlackPermalink('https://acme.slack.com/archives/C01ABC/p1796288566092849')).toEqual({
    channel: 'C01ABC', threadTs: '1796288566.092849', permalink: 'https://acme.slack.com/archives/C01ABC/p1796288566092849',
  })
  // 线程里的回复：回到所在线程
  expect(parseSlackPermalink('https://acme.slack.com/archives/C01ABC/p1796288600000001?thread_ts=1796288566.092849&cid=C01ABC')?.threadTs).toBe('1796288566.092849')
  for (const bad of ['', 'not a url', 'https://evil.com/archives/C1/p1796288566092849', 'https://acme.slack.com/archives/C1', 'https://acme.slack.com/archives/C1/p123']) {
    expect(parseSlackPermalink(bad)).toBeNull()
  }
})

test('a Slack trigger wins over a bound conversation', () => {
  const bound = { channel: 'D9', threadTs: '1.0', permalink: null }
  expect(replyTargetOf({ trigger: null, replyTarget: bound })).toBe(bound)
  expect(replyTargetOf({ trigger: null, replyTarget: null })).toBeNull()
  const trigger = { kind: 'slack', channel: 'D1', channelName: 'a', isDm: true, ts: '10.1', replyThreadTs: null, permalink: 'https://x/p1', userId: 'U', userName: 'a', playbookId: 'qa', model: null } as const
  expect(replyTargetOf({ trigger, replyTarget: bound })).toEqual({ channel: 'D1', threadTs: null, permalink: 'https://x/p1' })
})
