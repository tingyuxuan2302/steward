import { describe, expect, it } from 'vitest'
import { ChannelMeegle, boundMeegleIds } from '../src/slack/channel-meegle.js'
import type { SlackApi, SlackMessage } from '../src/slack/client.js'

const BIND =
  'Update group binding notification\nAcme プロジェクト管理 · 需求 · #24100004\n<https://project.larksuite.com/acme/story/detail/24100004?tabKey=detail|【商家】批量导入流程优化> binded'
const COMMENT =
  'Requirement Comment Notification · #24100004\n<https://project.larksuite.com/acme/story/detail/24100005?tab_key=comment|x> has a new comment'

const msg = (channel: string, text: string): SlackMessage => ({
  channel,
  channelName: 'c',
  isDm: false,
  ts: '1.1',
  threadTs: null,
  userId: 'U',
  userName: 'meegle',
  text,
  permalink: '',
  isBot: false,
})

describe('boundMeegleIds', () => {
  it('只认绑定通知里的需求号', () => {
    expect(boundMeegleIds([COMMENT, BIND])).toEqual(['24100004'])
    expect(boundMeegleIds(['随便说说 story/detail/12345678 binded'])).toEqual([])
  })
})

describe('ChannelMeegle', () => {
  const make = (results: SlackMessage[] | Error) => {
    const queries: string[] = []
    const slack = {
      searchMessages: async (q: string) => {
        queries.push(q)
        if (results instanceof Error) throw results
        return results
      },
    } as unknown as SlackApi
    let now = 0
    const cm = new ChannelMeegle(() => slack, () => now)
    return { cm, queries, tick: (ms: number) => (now += ms) }
  }

  it('按频道搜绑定通知，别的频道的结果不算，查到的缓存起来', async () => {
    const { cm, queries } = make([msg('C0EXAMPLE01', BIND), msg('C0OTHER00', BIND.replace(/24100004/g, '11111111'))])
    expect(await cm.ids('C0EXAMPLE01')).toEqual(['24100004'])
    expect(await cm.ids('C0EXAMPLE01')).toEqual(['24100004'])
    expect(queries).toEqual(['in:<#C0EXAMPLE01> binded'])
  })

  it('没查到 10 分钟后重查；Slack 出错不缓存；私信和乱填的不查', async () => {
    const { cm, queries, tick } = make([])
    expect(await cm.ids('C0EXAMPLE01')).toEqual([])
    await cm.ids('C0EXAMPLE01')
    expect(queries).toHaveLength(1)
    tick(10 * 60_000 + 1)
    await cm.ids('C0EXAMPLE01')
    expect(queries).toHaveLength(2)
    expect(await cm.ids('D0123456')).toEqual([])
    expect(await cm.ids('> binded OR x')).toEqual([])
    expect(queries).toHaveLength(2)

    const bad = make(new Error('boom'))
    expect(await bad.cm.ids('C0EXAMPLE01')).toEqual([])
    await bad.cm.ids('C0EXAMPLE01')
    expect(bad.queries).toHaveLength(2)
  })
})
