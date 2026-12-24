import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import { Ledger } from '../src/ledger/ledger.js'
import { ensureDataDir, resolvePaths } from '../src/paths.js'
import { SlackClient, SlackError } from '../src/slack/client.js'
import { readSlackToken, saveSlackToken } from '../src/slack/token.js'
import { SlackSource } from '../src/sources/slack.js'

type Call = { method: string; body: Record<string, string>; auth: string | null }

function fakeFetch(handler: (method: string, body: Record<string, string>) => { status?: number; headers?: Record<string, string>; json: unknown }) {
  const calls: Call[] = []
  const f = (async (url: string | URL, init?: RequestInit) => {
    const method = String(url).replace('https://slack.com/api/', '')
    const body = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')))
    calls.push({ method, body, auth: (init?.headers as Record<string, string>)?.authorization ?? null })
    const r = handler(method, body)
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200, headers: { 'content-type': 'application/json', ...(r.headers ?? {}) } })
  }) as typeof fetch
  return { f, calls }
}

const match = (o: Partial<{ ch: string; im: boolean; ts: string; user: string; text: string; bot: boolean; thread: string }>) => ({
  channel: { id: o.ch ?? 'D1', name: o.im === false ? 'general' : 'U2', is_im: o.im ?? true, is_mpim: false },
  ts: o.ts ?? '1764000100.000100',
  user: o.user ?? 'U2',
  username: 'alice',
  text: o.text ?? 'hi',
  permalink: `https://acme.slack.com/archives/${o.ch ?? 'D1'}/p${(o.ts ?? '1764000100.000100').replace('.', '')}${o.thread ? `?thread_ts=${o.thread}` : ''}`,
  ...(o.bot ? { bot_id: 'B1' } : {}),
})

test('client sends the bearer token and checks ok', async () => {
  const { f, calls } = fakeFetch(() => ({ json: { ok: true, user_id: 'U1', team: 'acme', url: 'https://acme.slack.com/' } }))
  const c = new SlackClient('xoxp-1', f)
  expect(await c.authTest()).toEqual({ userId: 'U1', team: 'acme' })
  expect(calls[0].auth).toBe('Bearer xoxp-1')
})

test('client surfaces slack errors and rate limits', async () => {
  const bad = new SlackClient('t', fakeFetch(() => ({ json: { ok: false, error: 'invalid_auth' } })).f)
  await expect(bad.authTest()).rejects.toThrow('invalid_auth')
  const limited = new SlackClient('t', fakeFetch(() => ({ status: 429, headers: { 'retry-after': '30' }, json: { ok: false, error: 'ratelimited' } })).f)
  const err = await limited.authTest().catch((e) => e)
  expect(err).toBeInstanceOf(SlackError)
  expect(err.retryAfter).toBe(30)
})

test('searchMessages maps matches and recovers thread_ts from the permalink', async () => {
  const { f, calls } = fakeFetch(() => ({ json: { ok: true, messages: { matches: [match({ ch: 'C9', im: false, ts: '5.5', thread: '4.4', text: '<@U1> 这个字段哪来的' })] } } }))
  const [m] = await new SlackClient('t', f).searchMessages('<@U1>')
  expect(calls[0].body).toMatchObject({ query: '<@U1>', sort: 'timestamp', sort_dir: 'desc' })
  expect(m).toMatchObject({ channel: 'C9', ts: '5.5', threadTs: '4.4', isDm: false, userId: 'U2', text: '<@U1> 这个字段哪来的', isBot: false })
})

test('postMessage replies in thread', async () => {
  const { f, calls } = fakeFetch(() => ({ json: { ok: true, channel: 'C9', ts: '6.6' } }))
  expect(await new SlackClient('t', f).postMessage({ channel: 'C9', text: '在 master 上来自 a.ts', threadTs: '4.4' })).toEqual({ channel: 'C9', ts: '6.6' })
  expect(calls[0]).toMatchObject({ method: 'chat.postMessage', body: { channel: 'C9', text: '在 master 上来自 a.ts', thread_ts: '4.4' } })
})

test('token is stored in and read from the keychain via security', async () => {
  const runs: string[][] = []
  const exec = async (args: string[]) => {
    runs.push(args)
    if (args[0] === 'find-generic-password') return { stdout: 'xoxp-abc\n' }
    return { stdout: '' }
  }
  await saveSlackToken('xoxp-abc', exec)
  expect(runs[0]).toEqual(['add-generic-password', '-U', '-a', 'user-token', '-s', 'personal-agent.slack', '-w', 'xoxp-abc'])
  expect(await readSlackToken(exec)).toBe('xoxp-abc')
  expect(await readSlackToken(async () => Promise.reject(new Error('not found')))).toBeNull()
})

// —— 来源 ——
let ledger: Ledger
beforeEach(async () => {
  const p = resolvePaths(await mkdtemp(join(tmpdir(), 'pa-slack-')))
  await ensureDataDir(p)
  ledger = Ledger.open(p)
})

function source(matchesByQuery: (q: string) => unknown[], nowSec = 1764000000) {
  const { f, calls } = fakeFetch((method, body) => ({ json: { ok: true, messages: { matches: matchesByQuery(body.query) } } }))
  const src = new SlackSource({ client: new SlackClient('t', f), ledger, me: 'U1', now: () => new Date(nowSec * 1000) })
  return { src, calls }
}

test('first poll only sets the starting point, no backlog', async () => {
  const { src, calls } = source(() => [match({ ts: '1763990000.000100' })])
  expect(await src.poll()).toEqual([])
  expect(calls).toHaveLength(0)
  expect(ledger.getCursor('slack.since')).toBe('1764000000')
})

test('polls DMs and mentions, skips my own and bot messages, dedupes across queries and polls', async () => {
  ledger.setCursor('slack.since', '1764000000')
  const dm = match({ ts: '1764000100.000100', text: '问个问题' })
  const old = match({ ts: '1763999000.000100', text: '上线前的' })
  const mine = match({ ts: '1764000200.000100', user: 'U1' })
  const bot = match({ ts: '1764000300.000100', bot: true })
  const mention = match({ ch: 'C9', im: false, ts: '1764000400.000100', text: '<@U1> 看下' })
  const { src, calls } = source((q) => (q.startsWith('is:dm') ? [dm, old, mine, bot] : [mention, dm]))
  const events = await src.poll()
  expect(calls.map((c) => c.body.query)).toEqual(['is:dm -from:<@U1> after:2025-11-23', '<@U1> -from:<@U1> after:2025-11-23'])
  expect(events.map((e) => e.ts)).toEqual(['1764000100.000100', '1764000400.000100'])
  expect(await src.poll()).toEqual([])
})
