import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { beforeEach, expect, test, vi } from 'vitest'
import type { StreamMessage, Task } from '@personal-agent/protocol'
import type { Config } from '../src/config.js'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'
import { UNATTENDED_RULES, workspaceRules } from '../src/runner/prompt.js'
import { runTask, sdkQuery, SHUTDOWN, toolHooks, type QueryFn, type RunnerQueryOptions } from '../src/runner/runner.js'

vi.mock('@anthropic-ai/claude-agent-sdk', async (orig) => ({ ...(await orig<object>()), query: vi.fn(() => (async function* () {})()) }))

let ledger: Ledger
let task: Task
const config: Config = {
  port: 0,
  model: 'claude-opus-5-5',
  maxConcurrency: 2,
  defaultCwd: '/tmp',
  protectedBranches: ['master', 'main', 'release*', 'sit*'],
  repos: [],
  writeCommandPatterns: [],
  slack: { pollSeconds: 60, maxRepliesPerHour: 20, backend: 'auto' },
  calendar: { enabled: true, pollSeconds: 300, calendarIds: ['primary'] },
}

beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-runner-')))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
  task = ledger.createTask({ source: 'adhoc', prompt: '回复产品', cwd: '/work/repo' })
})

type Step = Record<string, unknown> | (() => void) | { __tool: string; input: unknown; output: unknown; fail?: string; cwd?: string }
let seq = 0
const callTool = (tool: string, input: unknown, output: unknown, extra: { fail?: string; cwd?: string } = {}): Step => ({ __tool: tool, input, output, ...extra })

function scriptedQuery(steps: Step[], seen?: { options?: RunnerQueryOptions; prompt?: string }): QueryFn {
  return async function* ({ prompt, options }) {
    if (seen) {
      seen.options = options
      seen.prompt = prompt
    }
    for (const s of steps) {
      if (typeof s === 'function') {
        s()
        continue
      }
      if ('__tool' in s) {
        const st = s as { __tool: string; input: unknown; output: unknown; fail?: string; cwd?: string }
        const meta = { toolUseId: `tu-${++seq}`, cwd: st.cwd }
        const d = await options.preToolUse(st.__tool, st.input, meta)
        if (d.allow) {
          if (st.fail) await options.postToolUseFailure(st.__tool, st.input, st.fail, meta)
          else await options.postToolUse(st.__tool, st.input, st.output, meta)
        }
        yield { type: 'tool', tool: st.__tool, allowed: d.allow }
        continue
      }
      yield s
    }
  }
}

const deps = (query: QueryFn) => ({ ledger, config, query, currentBranch: async () => 'feat/x', hooksDir: '/hooks' })

test('success path records session, external action, summary and cost', async () => {
  const fake = scriptedQuery([
    { type: 'system', subtype: 'init', session_id: 's-1' },
    callTool('mcp__lark__im_send_message', { text: 'hi' }, 'ok https://lark.example/x'),
    callTool('Read', { file_path: '/a' }, 'content'),
    { type: 'result', subtype: 'success', result: '已回复产品关于导出字段\n详情…', total_cost_usd: 0.12 },
  ])
  const done = await runTask(task, deps(fake), new AbortController())
  expect(done).toMatchObject({ status: 'done', sessionId: 's-1', summary: '已回复产品关于导出字段', costUsd: 0.12 })
  expect(done.startedAt).not.toBeNull()
  expect(done.finishedAt).not.toBeNull()
  const acts = ledger.listActions(task.id)
  expect(acts.map((a) => a.tool)).toEqual(['mcp__lark__im_send_message'])
  expect(acts[0]).toMatchObject({ kind: 'mcp', link: 'https://lark.example/x', blocked: false, status: 'ok' })
  expect((await ledger.readTranscript(task.id, { offset: 0, limit: 10 })).total).toBe(4)
})

test('pause mid-task blocks later writes and records them as blocked', async () => {
  const fake = scriptedQuery([
    callTool('Bash', { command: 'git push origin feat/a' }, 'ok'),
    () => ledger.setPaused(true),
    callTool('Bash', { command: 'git push origin feat/b' }, 'ok'),
    { type: 'result', subtype: 'success', result: '完成' },
  ])
  const done = await runTask(task, deps(fake), new AbortController())
  expect(done.status).toBe('done')
  const acts = ledger.listActions(task.id)
  expect(acts.map((a) => [a.blocked, a.blockReason])).toEqual([
    [false, null],
    [true, '总开关已关闭'],
  ])
})

test('protected push is blocked with reason', async () => {
  const fake = scriptedQuery([callTool('Bash', { command: 'git push origin master' }, 'x'), { type: 'result', subtype: 'success', result: 'x' }])
  await runTask(task, deps(fake), new AbortController())
  expect(ledger.listActions(task.id)[0]).toMatchObject({ blocked: true, blockReason: '禁止推送到受保护分支 master' })
})

test('error result marks failed with errors text', async () => {
  const fake = scriptedQuery([{ type: 'result', subtype: 'error_max_turns', errors: ['轮数用完'], total_cost_usd: 0.5 }])
  const t = await runTask(task, deps(fake), new AbortController())
  expect(t).toMatchObject({ status: 'failed', error: '轮数用完', costUsd: 0.5 })
})

test('thrown iterator marks failed', async () => {
  const fake: QueryFn = async function* () {
    yield { type: 'system', subtype: 'init', session_id: 's' }
    throw new Error('网络断了')
  }
  const t = await runTask(task, deps(fake), new AbortController())
  expect(t.status).toBe('failed')
  expect(t.error).toContain('网络断了')
})

test('stream ending without result marks failed', async () => {
  const t = await runTask(task, deps(scriptedQuery([])), new AbortController())
  expect(t).toMatchObject({ status: 'failed', error: '执行结束但没有结果' })
})

test('abort marks cancelled', async () => {
  const ac = new AbortController()
  const fake: QueryFn = async function* ({ options }) {
    yield { type: 'system', subtype: 'init', session_id: 's' }
    ac.abort()
    if (options.abortController.signal.aborted) throw new Error('aborted')
  }
  const t = await runTask(task, deps(fake), ac)
  expect(t.status).toBe('cancelled')
})

test('options carry unattended rules, cwd, model and prompt', async () => {
  const seen: { options?: RunnerQueryOptions; prompt?: string } = {}
  await runTask(task, deps(scriptedQuery([{ type: 'result', subtype: 'success', result: 'ok' }], seen)), new AbortController())
  expect(seen.prompt).toBe('回复产品')
  expect(seen.options!.cwd).toBe('/work/repo')
  expect(seen.options!.model).toBe('claude-opus-5-5')
  expect(seen.options!.appendSystemPrompt).toBe(UNATTENDED_RULES)
  expect(seen.options!.resume).toBeUndefined()
  expect(seen.options!.env.GIT_CONFIG_KEY_0).toBe('core.hooksPath')
  expect(seen.options!.env.PA_PROTECTED_BRANCHES).toBe('master main release* sit*')
  expect(seen.options!.env.PATH).toBe(process.env.PATH)
})

test('a failed external tool call is still recorded, as an error', async () => {
  const fake = scriptedQuery([
    callTool('Bash', { command: 'git push origin feat/a && npm test' }, null, { fail: 'exit 1' }),
    { type: 'result', subtype: 'success', result: 'x' },
  ])
  await runTask(task, deps(fake), new AbortController())
  expect(ledger.listActions(task.id)[0]).toMatchObject({ status: 'error', tool: 'Bash', blocked: false })
})

test('a guard error denies the call instead of letting it through', async () => {
  let decision: unknown
  const fake: QueryFn = async function* ({ options }) {
    const orig = ledger.getPaused.bind(ledger)
    ledger.getPaused = () => {
      throw new Error('SQLITE_BUSY')
    }
    decision = await options.preToolUse('Bash', { command: 'git push origin feat/a' }, { toolUseId: 'x' })
    ledger.getPaused = orig
    yield { type: 'result', subtype: 'success', result: 'x' }
  }
  await runTask(task, deps(fake), new AbortController())
  expect(decision).toEqual({ allow: false, reason: '护栏出错：SQLITE_BUSY' })
})

test('a recording error in the post hook does not crash the task', async () => {
  const fake: QueryFn = async function* ({ options }) {
    await options.postToolUse('Bash', { command: 'git push origin feat/a' }, 'ok', { toolUseId: 'missing' })
    const orig = ledger.finishAction.bind(ledger)
    ledger.finishAction = () => {
      throw new Error('disk full')
    }
    await options.postToolUse('Bash', { command: 'git push origin feat/a' }, 'ok', { toolUseId: 'x' })
    ledger.finishAction = orig
    yield { type: 'result', subtype: 'success', result: 'fine' }
  }
  const t = await runTask(task, deps(fake), new AbortController())
  expect(t.status).toBe('done')
  // 没有 pending 的回填会补记一条
  expect(ledger.listActions(task.id).length).toBeGreaterThanOrEqual(1)
})

test('the hook cwd is used to resolve the branch', async () => {
  const fake = scriptedQuery([callTool('Bash', { command: 'git push' }, 'ok', { cwd: '/other' }), { type: 'result', subtype: 'success', result: 'x' }])
  await runTask(task, { ...deps(fake), currentBranch: async (cwd: string) => (cwd === '/other' ? 'master' : 'feat/x') }, new AbortController())
  expect(ledger.listActions(task.id)[0]).toMatchObject({ blocked: true, blockReason: '禁止推送到受保护分支 master' })
})

test('shutdown interrupts the task as failed, not cancelled', async () => {
  const ac = new AbortController()
  const fake: QueryFn = async function* () {
    yield { type: 'system', subtype: 'init', session_id: 's' }
    ac.abort(SHUTDOWN)
    throw new Error('aborted')
  }
  const t = await runTask(task, deps(fake), ac)
  expect(t).toMatchObject({ status: 'failed', error: 'agentd 重启，任务中断' })
})

test('slack task uses the playbook model, and a resumed task continues its session with the resume prompt', async () => {
  const seen: { options?: RunnerQueryOptions; prompt?: string } = {}
  const t = ledger.createTask({ source: 'slack', prompt: '原始问题', cwd: '/', trigger: {
    kind: 'slack', channel: 'D1', channelName: 'a', isDm: true, ts: '1', replyThreadTs: null, permalink: 'p', userId: 'U2', userName: 'a', playbookId: 'qa', model: 'claude-sonnet-5-5' } })
  ledger.updateTask(t.id, { sessionId: 's-9' })
  ledger.requeueWithPrompt(t.id, '用户对「q」的决定：按 master 回答')
  await runTask(ledger.getTask(t.id)!, deps(scriptedQuery([{ type: 'result', subtype: 'success', result: 'ok' }], seen)), new AbortController())
  expect(seen.prompt).toBe('用户对「q」的决定：按 master 回答')
  expect(seen.options!.resume).toBe('s-9')
  expect(seen.options!.model).toBe('claude-sonnet-5-5')
  // 读代码交给 code-analyst，它用 config.model（写代码的模型），不跟主线的 sonnet
  expect(seen.options!.agents!['code-analyst'].model).toBe('claude-opus-5-5')
  // Slack 分诊跑精简环境
  expect(seen.options!.lean).toBe(true)
  expect(seen.options!.mcpServers).toBeDefined()
  expect(ledger.getTask(t.id)!.resumePrompt).toBeNull()
})

test('the resume prompt stays on the task when the session never starts', async () => {
  const t = ledger.createTask({ source: 'slack', prompt: '原始问题', cwd: '/' })
  ledger.updateTask(t.id, { sessionId: 's-9' })
  ledger.requeueWithPrompt(t.id, 'Li Kui 又发了：模板建好了')
  // eslint-disable-next-line require-yield
  const fake: QueryFn = async function* () { throw new Error('organization settings') }
  const r = await runTask(ledger.getTask(t.id)!, deps(fake), new AbortController())
  expect(r.status).toBe('failed')
  expect(ledger.getTask(t.id)!.resumePrompt).toBe('Li Kui 又发了：模板建好了')
})

test('a task that asked for a decision ends waiting for it, not done', async () => {
  const fake: QueryFn = async function* () {
    ledger.createDecision({ taskId: task.id, question: '要不要答应周五上线？', context: '', suggestion: null, replyTarget: null })
    yield { type: 'result', subtype: 'success', result: '已交给你决定' }
  }
  const t = await runTask(task, deps(fake), new AbortController())
  expect(t).toMatchObject({ status: 'waiting_decision', summary: '待你决定：要不要答应周五上线？' })
})

const delta = (text: string, parent: string | null = null) => ({
  type: 'stream_event',
  parent_tool_use_id: parent,
  event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
})

test('text deltas are pushed merged and before the full message, and never written to the transcript', async () => {
  const seen: StreamMessage[] = []
  ledger.onChange((m) => {
    if (m.type === 'delta' || m.type === 'transcript') seen.push(m)
  })
  const fake = scriptedQuery([
    { type: 'system', subtype: 'init', session_id: 's-1' },
    delta('你'),
    delta('好'),
    { type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: '想' } } },
    delta('子任务', 'tu-parent'),
    { type: 'assistant', message: { content: [{ type: 'text', text: '你好' }] } },
    { type: 'result', subtype: 'success', result: '你好', total_cost_usd: 0 },
  ])
  await runTask(task, deps(fake), new AbortController())
  expect(seen.map((m) => (m.type === 'delta' ? `delta:${m.text}` : `log:${m.entry.seq}:${(m.entry.message as { type: string }).type}`))).toEqual([
    'log:0:system',
    'delta:你好',
    'log:1:assistant',
    'log:2:result',
  ])
  expect((await ledger.readTranscript(task.id, { offset: 0, limit: 10 })).total).toBe(3)
})

test('the real SDK query asks for partial messages', () => {
  const opts = { cwd: '/w', model: 'm', abortController: new AbortController(), appendSystemPrompt: '', env: {} } as unknown as RunnerQueryOptions
  sdkQuery({ prompt: 'p', options: opts })
  expect(vi.mocked(query).mock.calls.at(-1)?.[0].options).toMatchObject({ includePartialMessages: true })
})

test('a task with a workspace tells the agent where it is and what not to do', async () => {
  const ws = { path: '/work/repo', repo: 'repo', repoPath: '/work/repo-main', branch: 'feat/a', exists: true }
  const t = ledger.createTask({ source: 'adhoc', prompt: '改', cwd: ws.path, workspace: ws })
  const seen: { options?: RunnerQueryOptions; prompt?: string } = {}
  await runTask(t, deps(scriptedQuery([{ type: 'result', subtype: 'success', result: 'ok' }], seen)), new AbortController())
  expect(seen.options!.cwd).toBe(ws.path)
  expect(seen.options!.appendSystemPrompt).toBe(`${UNATTENDED_RULES}\n\n${workspaceRules(ws)}`)
  expect(workspaceRules(ws)).toContain('不要切换分支、不要动别的 worktree 和主仓')
  expect(workspaceRules(ws)).toContain('可以用 git worktree add 新开')
  expect(() => ledger.createTask({ source: 'adhoc', prompt: 'x', cwd: '/elsewhere', workspace: ws })).toThrow('不一致')
})

test('会话里用 Slack 插件发了私信：挂上等回复、记为自己发的，这一轮记成等待回复', async () => {
  ledger.updateTask(task.id, { sessionId: 's-1' })
  const { preToolUse, postToolUse } = toolHooks(task, { ledger, config, currentBranch: async () => 'feat/x' })
  const tool = 'mcp__plugin_slack_slack__slack_send_message'
  const input = { channel_id: 'U9', message: '要一份接口文档' }
  await preToolUse(tool, input, { toolUseId: 'tu-1' })
  await postToolUse(tool, input, [{ type: 'text', text: JSON.stringify({ message_context: { message_ts: '100.1', channel_id: 'D9' } }) }], { toolUseId: 'tu-1' })
  expect(ledger.replyWaitFor('slack:D9')).toMatchObject({ task: { id: task.id }, sentTs: '100.1' })
  // 对方也可能点进这条消息的线程里回
  expect(ledger.replyWaitFor('slack:D9:100.1')).toMatchObject({ task: { id: task.id }, sentTs: '100.1' })
  expect(ledger.isOwnPost('D9', '100.1')).toBe(true)
  expect(ledger.getTask(task.id)?.waitingFor).toBe('Slack 私信的回复')
})

test('发到频道的消息不挂等回复', async () => {
  ledger.updateTask(task.id, { sessionId: 's-1' })
  const { postToolUse } = toolHooks(task, { ledger, config, currentBranch: async () => 'feat/x' })
  await postToolUse('mcp__plugin_slack_slack__slack_send_message', { channel_id: 'C1', message: 'x' }, [{ type: 'text', text: JSON.stringify({ message_context: { message_ts: '1.1', channel_id: 'C1' } }) }], { toolUseId: 'tu-2' })
  expect(ledger.isOwnPost('C1', '1.1')).toBe(true)
  expect(ledger.getTask(task.id)?.waitingFor).toBeNull()
})
