import { mkdtemp, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, expect, test } from 'vitest'
import { applyConfig, loadConfig, watchConfig } from '../src/config.js'
import { ensureDataDir, readToken, resolvePaths } from '../src/paths.js'

let tmpHome: string
beforeEach(async () => {
  tmpHome = await mkdtemp(join(tmpdir(), 'pa-home-'))
})

test('ensureDataDir creates token with mode 0600 and keeps it stable', async () => {
  const p = resolvePaths(tmpHome)
  await ensureDataDir(p)
  const t1 = await readToken(p)
  expect(t1).toMatch(/^[0-9a-f]{64}$/)
  expect((await stat(p.token)).mode & 0o777).toBe(0o600)
  await ensureDataDir(p)
  expect(await readToken(p)).toBe(t1)
})

test('loadConfig fills defaults when config.yaml is missing', async () => {
  const p = resolvePaths(tmpHome)
  await ensureDataDir(p)
  expect(await loadConfig(p)).toEqual({
    port: 47615,
    model: 'claude-opus-5-6',
    maxConcurrency: 2,
    defaultCwd: tmpHome,
    weeklyReport: { enabled: true, weekday: 5, time: '18:00' },
    protectedBranches: ['master', 'main', 'release*', 'sit*'],
    repos: [],
    writeCommandPatterns: [],
    runner: 'terminal',
    claudePath: 'claude',
    terminalIdleMinutes: 30,
    slack: { pollSeconds: 60, maxRepliesPerHour: 20, backend: 'auto', debounceSeconds: 45 },
    calendar: { enabled: true, pollSeconds: 300, calendarIds: ['primary'] },
    meegle: { enabled: true, pollSeconds: 600, projectKey: null, host: 'project.larksuite.com', serverNode: 'Server Development', frontendNode: 'Admin Frontend Development', releaseNode: 'FE Release', systemRepos: { new: null, old: null }, systemPatterns: { new: null, old: null }, storyField: null, techDocField: null, comments: { enabled: true, pollSeconds: 180 } },
    approval: { origin: null, objects: null },
    release: null,
    learning: { enabled: true, model: 'sonnet' },
  })
})

test('company-specific settings (approval, release, system patterns) come from config.yaml and are validated', async () => {
  const p = resolvePaths(tmpHome)
  await ensureDataDir(p)
  await writeFile(p.config, [
    'meegle:', '  storyField: field_abc123', '  techDocField: field_doc456', '  systemPatterns: { new: 新后台 }',
    'approval:', '  origin: https://approval.example.com',
    'release:', '  gitlabHost: gitlab.example.com', '  project: acme/shop-admin',
    '  assets: { hk: "https://a.example.com/{app}/index.html", us: "https://b.example.com/{app}/index.html" }',
  ].join('\n'))
  const c = await loadConfig(p)
  expect(c.meegle).toMatchObject({ storyField: 'field_abc123', techDocField: 'field_doc456', systemPatterns: { new: '新后台', old: null } })
  expect(c.approval).toEqual({ origin: 'https://approval.example.com', objects: null })
  expect(new RegExp(c.release!.usPattern).test('发 US')).toBe(true)
  await writeFile(p.config, 'approval:\n  origin: approval.example.com/x\n')
  await expect(loadConfig(p)).rejects.toThrow('approval.origin')
  await writeFile(p.config, 'meegle:\n  systemPatterns: { new: "(" }\n')
  await expect(loadConfig(p)).rejects.toThrow('systemPatterns')
})

test('loadConfig merges user values and rejects bad types', async () => {
  const p = resolvePaths(tmpHome)
  await ensureDataDir(p)
  await writeFile(p.config, 'port: 50000\nmodel: claude-sonnet-5-5\n')
  const c = await loadConfig(p)
  expect(c.port).toBe(50000)
  expect(c.model).toBe('claude-sonnet-5-5')
  await writeFile(p.config, 'port: "abc"\n')
  await expect(loadConfig(p)).rejects.toThrow(/port/)
})

test('applyConfig swaps hot keys in place and lists the ones that need a restart', async () => {
  const p = resolvePaths(tmpHome)
  await ensureDataDir(p)
  const cur = await loadConfig(p)
  const repos = cur.repos
  const next = { ...cur, maxConcurrency: 4, repos: ['~/code/x'], port: 1234, slack: { ...cur.slack, pollSeconds: 30 } }
  expect(applyConfig(cur, next)).toEqual({ applied: ['maxConcurrency', 'repos'], needRestart: ['port', 'slack'] })
  expect(cur).toMatchObject({ maxConcurrency: 4, repos: ['~/code/x'], port: 47615 })
  expect(repos).toEqual([])
})

test('watchConfig picks up an edited config.yaml and ignores a broken one', async () => {
  const p = resolvePaths(tmpHome)
  await ensureDataDir(p)
  const cur = await loadConfig(p)
  const applied: string[][] = []
  const errors: string[] = []
  const stop = watchConfig(p, cur, { onApplied: (k) => applied.push(k), onNeedRestart: () => {}, onError: (e) => errors.push(e.message) }, 20)
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10))
  }
  await writeFile(p.config, 'maxConcurrency: 4\n')
  await until(() => applied.length > 0)
  expect(cur.maxConcurrency).toBe(4)
  await new Promise((r) => setTimeout(r, 30))
  await writeFile(p.config, 'maxConcurrency: 0\n')
  await until(() => applied.length > 1)
  expect(cur.maxConcurrency).toBe(0)
  await new Promise((r) => setTimeout(r, 30))
  await writeFile(p.config, 'maxConcurrency: 99\n')
  await until(() => errors.length > 0)
  expect(errors[0]).toContain('maxConcurrency')
  expect(cur.maxConcurrency).toBe(0)
  stop()
})
