import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import type { Task } from '@personal-agent/protocol'
import { ALREADY_REPLIED, ReplyLimiter } from '../src/agent/tools.js'
import type { Config } from '../src/config.js'
import { Ledger } from '../src/ledger/ledger.js'
import { systemRules } from '../src/learning/prompt.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'
import { toolHooks } from '../src/runner/runner.js'
import { claudeArgs } from '../src/runner/terminal-runner.js'
import { isSourceReply, leanSlack, PLUGIN_SEND, slackPluginKey } from '../src/slack/plugin.js'

let ledger: Ledger
let dir: string
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'pa-plugin-'))
  const p = resolvePaths(dir)
  await ensureDataDir(p)
  ledger = Ledger.open(p)
})

const config = { protectedBranches: [], writeCommandPatterns: [], repos: [] } as unknown as Config
const task = (): Task => {
  const t = ledger.createTask({ source: 'slack', prompt: 'p', cwd: '/', objectKey: 'slack:C1:10.1', trigger: {
    kind: 'slack', channel: 'C1', channelName: 'dev', isDm: false, ts: '10.1', replyThreadTs: '10.1', permalink: 'https://x/p101',
    userId: 'U2', userName: 'alice', playbookId: 'qa', model: null } } as never)
  return ledger.updateTask(t.id, { sessionId: 's1' }) ?? ledger.getTask(t.id)!
}
type Msg = { userId: string; text: string; ts: string }
const hooks = (t: Task, o: { convo?: Msg[]; max?: number; plugin?: string | null; canAsk?: boolean } = {}) =>
  toolHooks(t, {
    ledger, config, currentBranch: async () => null,
    slackPlugin: o.plugin === undefined ? 'slack@slack' : o.plugin,
    replyLimiter: new ReplyLimiter(o.max ?? 20),
    slack: { me: 'U1', poster: {
      postMessage: async () => { throw new Error('不该走 agentd 自己的 token') },
      permalink: async () => null, replies: async () => o.convo ?? [], history: async () => [],
    } },
  }, { canAsk: o.canAsk })
const input = { channel_id: 'C1', thread_ts: '10.1', message: '是前端 bug' }
const sent = (channel: string, ts: string) => [{ type: 'text', text: JSON.stringify({ message_context: { message_ts: ts, channel_id: channel } }) }]

test('无人值守也能用插件回来源会话：不弹确认，自动 @ 提问的人、去掉残留署名', async () => {
  for (const canAsk of [false, true]) {
    const { preToolUse } = hooks(task(), { canAsk })
    expect(await preToolUse(PLUGIN_SEND, { ...input, message: '是前端 bug\n\nSent using <@U0CLAUDEAPP>' }, { toolUseId: `a-${canAsk}` }))
      .toMatchObject({ allow: true })
    expect(await preToolUse(PLUGIN_SEND, input, { toolUseId: `b-${canAsk}` }))
      .toEqual({ allow: true, updatedInput: { ...input, message: '<@U2> 是前端 bug' } })
  }
})

test('我本人回过、超过每小时上限、总开关关了：都不发', async () => {
  const mine = hooks(task(), { convo: [{ userId: 'U1', text: '我来看', ts: '10.5' }] })
  expect(await mine.preToolUse(PLUGIN_SEND, input, { toolUseId: 'a' })).toEqual({ allow: false, reason: ALREADY_REPLIED })
  const capped = hooks(task(), { max: 1 })
  expect((await capped.preToolUse(PLUGIN_SEND, input, { toolUseId: 'b' })).allow).toBe(true)
  expect(await capped.preToolUse(PLUGIN_SEND, input, { toolUseId: 'c' })).toMatchObject({ allow: false, reason: expect.stringContaining('每小时 1 条') })
  ledger.setPaused(true)
  expect(await hooks(task()).preToolUse(PLUGIN_SEND, input, { toolUseId: 'd' })).toEqual({ allow: false, reason: '总开关已关闭' })
})

test('别的会话、别的线程、同时广播到频道都不算回来源：无人值守拒，终端里照旧问你', async () => {
  const others = [{ ...input, channel_id: 'C2' }, { ...input, thread_ts: '11.1' }, { channel_id: 'C1', message: 'x' }, { ...input, reply_broadcast: true }]
  for (const [i, o] of others.entries()) {
    const d = await hooks(task()).preToolUse(PLUGIN_SEND, o, { toolUseId: `n${i}` })
    expect(d).toMatchObject({ allow: false, reason: expect.stringContaining('thread_ts 填 10.1') })
    expect(await hooks(task(), { canAsk: true }).preToolUse(PLUGIN_SEND, o, { toolUseId: `y${i}` })).toMatchObject({ allow: true, ask: expect.any(String) })
  }
})

test('装了插件就不准再用 reply_slack，并告诉它该怎么发；没装照旧放行', async () => {
  const tool = 'mcp__agent__reply_slack'
  expect(await hooks(task()).preToolUse(tool, { text: 'x' }, { toolUseId: 'a' })).toMatchObject({ allow: false, reason: expect.stringContaining('channel_id 填 C1，thread_ts 填 10.1') })
  expect(await hooks(task(), { plugin: null }).preToolUse(tool, { text: 'x' }, { toolUseId: 'b' })).toEqual({ allow: true })
  expect((await hooks(task(), { plugin: null }).preToolUse(PLUGIN_SEND, input, { toolUseId: 'c' })).allow).toBe(false)
})

test('发出后和 reply_slack 一样登记：记成代发、盯频道线程等回复，但不把任务记成等待回复', async () => {
  const t = task()
  await hooks(t).postToolUse(PLUGIN_SEND, input, sent('C1', '99.9'), { toolUseId: 'a' })
  expect(ledger.isOwnPost('C1', '99.9')).toBe(true)
  expect(ledger.replyWaitFor('slack:C1:10.1')).toMatchObject({ task: { id: t.id }, sentTs: '99.9' })
  expect(ledger.getTask(t.id)!.waitingFor).toBeNull()
})

test('私信顶层会话：不填 thread_ts 才算来源', () => {
  const dm = { channel: 'D1', threadTs: null, permalink: null }
  expect(isSourceReply(PLUGIN_SEND, { channel_id: 'D1', message: 'x' }, dm)).toBe(true)
  expect(isSourceReply(PLUGIN_SEND, { channel_id: 'D1', message: 'x', thread_ts: '1.1' }, dm)).toBe(false)
  expect(isSourceReply('mcp__plugin_slack_slack__slack_schedule_message', { channel_id: 'D1', message: 'x' }, dm)).toBe(false)
})

test('系统提示：装了插件才告诉它来源会话的参数', () => {
  const t = task()
  expect(systemRules(ledger, t, true)).toContain('channel_id 填 C1，thread_ts 填 10.1')
  expect(systemRules(ledger, t)).not.toContain('channel_id 填 C1')
})

test('认出开着的 Slack 插件', async () => {
  const write = (v: unknown) => writeFile(join(dir, 'settings.json'), JSON.stringify(v))
  expect(slackPluginKey(dir)).toBeNull()
  await write({ enabledPlugins: { 'slack@slack': false, 'other@x': true } })
  expect(slackPluginKey(dir)).toBeNull()
  await write({ enabledPlugins: { 'slack@slack': true } })
  expect(slackPluginKey(dir)).toBe('slack@slack')
})

test('精简环境只多挂 Slack 插件：上级目录 .mcp.json 里的服务按名字关掉，钩子设置还在', async () => {
  const cwd = join(dir, 'repo', 'sub')
  await mkdir(cwd, { recursive: true })
  await writeFile(join(dir, 'repo', '.mcp.json'), JSON.stringify({ mcpServers: { proj: {} } }))
  const slack = leanSlack('slack@slack', cwd)
  const args = claudeArgs({ sessionId: 's', resume: false, model: 'm', settings: { hooks: { Stop: [] } }, mcp: {}, rules: '', lean: true, leanSlack: slack, prompt: 'p' })
  const settings = JSON.parse(args[args.indexOf('--settings') + 1]!)
  expect(settings.hooks).toEqual({ Stop: [] })
  expect(settings.enabledPlugins).toEqual({ 'slack@slack': true })
  expect(settings.disabledMcpjsonServers).toContain('proj')
  expect(args).not.toContain('--strict-mcp-config')
  const off = args[args.indexOf('--disallowedTools') + 1]!
  expect(off).toContain('EnterWorktree')
  expect(off.split(',')).not.toContain(PLUGIN_SEND)
  expect(slack.env.ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false')
})
