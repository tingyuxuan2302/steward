// 侧边栏里各 worktree 的 git 状态：定时看一遍（任务状态变了提前看），变了才推给客户端。
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { BranchStatus, MergeRequestInfo } from '@personal-agent/protocol'
import { GIT_CONCURRENCY, gitExec, mapLimit, type GitExec } from './worktrees.js'

/** 在 cwd 下跑 glab，返回 stdout */
export type GlabExec = (args: string[], cwd: string) => Promise<string>

export const glabExec: GlabExec = async (args, cwd) =>
  (await promisify(execFile)('glab', args, { cwd, timeout: 15_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, NO_PROMPT: '1' } })).stdout

/** 这些分支是 MR 的目标而不是来源，不查 */
const TRUNKS = new Set(['master', 'main', 'develop', 'release'])

interface RawMr {
  iid: number
  state: string
  draft?: boolean
  work_in_progress?: boolean
  title: string
  web_url: string
  target_branch: string
  has_conflicts?: boolean
  updated_at?: string
}

/** 同一分支多个 MR：开着的优先，其次最近更新的 */
export function pickMr(list: RawMr[]): MergeRequestInfo | null {
  if (!Array.isArray(list) || list.length === 0) return null
  const sorted = [...list].sort((a, b) => Number(b.state === 'opened') - Number(a.state === 'opened') || (b.updated_at ?? '').localeCompare(a.updated_at ?? ''))
  const m = sorted[0]
  const state = (['opened', 'merged', 'closed', 'locked'] as const).find((s) => s === m.state) ?? 'closed'
  return {
    iid: m.iid,
    state,
    draft: Boolean(m.draft ?? m.work_in_progress),
    title: m.title,
    url: m.web_url,
    targetBranch: m.target_branch,
    hasConflicts: Boolean(m.has_conflicts),
  }
}

export interface MrCacheDeps {
  glab?: GlabExec
  /** 查到了新结果（和上次不同） */
  onUpdate: () => void
  now?: () => number
  /** 开着的 MR 多久重查一次（状态、冲突会变），其余（已合并/已关闭/没有/查不了）多久 */
  openTtlMs?: number
  idleTtlMs?: number
}

/**
 * 分支 → MR 的缓存：git 状态 20 秒一轮，glab 走网络慢且有限流，所以单独按 TTL 后台查，
 * get 只读缓存、过期了就排一次刷新，查到变化再叫 onUpdate 让 watcher 补推。
 */
export class MrCache {
  private map = new Map<string, { at: number; mr: MergeRequestInfo | null }>()
  private queue: { key: string; path: string; branch: string }[] = []
  private pending = new Set<string>()
  private active = 0
  private readonly limit = 3

  constructor(private deps: MrCacheDeps) {}

  /** 不看有没有 upstream：推送没带 -u 的分支没有 upstream，但照样可能有 MR */
  get(path: string, branch: string | null): MergeRequestInfo | null {
    if (!branch || TRUNKS.has(branch)) return null
    const key = `${path}\0${branch}`
    const hit = this.map.get(key)
    const now = (this.deps.now ?? Date.now)()
    const ttl = hit?.mr?.state === 'opened' ? (this.deps.openTtlMs ?? 60_000) : (this.deps.idleTtlMs ?? 5 * 60_000)
    if ((!hit || now - hit.at >= ttl) && !this.pending.has(key)) {
      this.pending.add(key)
      this.queue.push({ key, path, branch })
      this.pump()
    }
    return hit?.mr ?? null
  }

  private pump(): void {
    while (this.active < this.limit && this.queue.length) {
      const job = this.queue.shift()!
      this.active++
      void this.fetch(job.path, job.branch)
        .then((mr) => {
          const prev = this.map.get(job.key)
          this.map.set(job.key, { at: (this.deps.now ?? Date.now)(), mr })
          if (JSON.stringify(prev?.mr ?? null) !== JSON.stringify(mr)) this.deps.onUpdate()
        })
        .finally(() => {
          this.active--
          this.pending.delete(job.key)
          this.pump()
        })
    }
  }

  private async fetch(path: string, branch: string): Promise<MergeRequestInfo | null> {
    try {
      const out = await (this.deps.glab ?? glabExec)(['mr', 'list', '--source-branch', branch, '--all', '-F', 'json', '-P', '5'], path)
      return pickMr(JSON.parse(out) as RawMr[])
    } catch {
      return null
    }
  }
}

/** 解析 `git status --porcelain=v2 --branch` */
export function parseStatusV2(out: string): Pick<BranchStatus, 'branch' | 'upstream' | 'ahead' | 'behind' | 'dirty'> {
  let branch: string | null = null
  let upstream: string | null = null
  let ahead: number | null = null
  let behind: number | null = null
  let dirty = 0
  for (const line of out.split('\n')) {
    if (!line.trim()) continue
    if (!line.startsWith('# ')) {
      dirty++
      continue
    }
    const [key, ...rest] = line.slice(2).split(' ')
    if (key === 'branch.head') branch = rest[0] === '(detached)' ? null : rest.join(' ')
    else if (key === 'branch.upstream') upstream = rest.join(' ')
    else if (key === 'branch.ab') {
      ahead = Math.abs(Number(rest[0]))
      behind = Math.abs(Number(rest[1]))
    }
  }
  return { branch, upstream, ahead: upstream ? (ahead ?? 0) : null, behind: upstream ? (behind ?? 0) : null, dirty }
}

export async function branchStatus(path: string, git: GitExec = gitExec): Promise<BranchStatus> {
  const gone: BranchStatus = { path, exists: false, branch: null, upstream: null, ahead: null, behind: null, dirty: 0, lastCommitAt: null, lastSubject: null }
  // 目录在但没有 .git：worktree 已经删了，只是有进程（比如还开着的 dev server）又写回了缓存目录
  if (!existsSync(path) || !existsSync(join(path, '.git'))) return gone
  try {
    const [status, log] = await Promise.all([
      git(['status', '--porcelain=v2', '--branch', '--untracked-files=all'], path),
      git(['log', '-1', '--format=%cI%x09%s'], path).catch(() => ''),
    ])
    const [at, ...subject] = log.trim().split('\t')
    return { path, exists: true, ...parseStatusV2(status), lastCommitAt: at || null, lastSubject: subject.join('\t') || null }
  } catch (e) {
    // git 跑失败（超时、锁、机器忙时起不来进程）不等于目录没了：目录真不在才报 gone，否则抛给调用方沿用上次结果
    if (!existsSync(path)) return gone
    throw e
  }
}

/** git 失败的现场：耗时、退出码、信号（被超时杀掉是 SIGTERM + killed）和 stderr 第一行，光看 message 首行分不出原因 */
export function describeGitError(e: unknown, ms: number): string {
  if (!(e instanceof Error)) return `${String(e)} (${ms}ms)`
  const x = e as Error & { code?: unknown; signal?: unknown; killed?: unknown; stderr?: unknown }
  const stderr = typeof x.stderr === 'string' ? x.stderr.trim().split('\n')[0] : ''
  const parts = [`${ms}ms`, `code=${String(x.code ?? '')}`]
  if (x.signal) parts.push(`signal=${String(x.signal)}`)
  if (x.killed) parts.push('killed')
  return `${parts.join(' ')} ${stderr || e.message.split('\n')[0]}`
}

export interface BranchWatcherDeps {
  /** 要看哪些 worktree：侧边栏任务所在的，加上各仓库现存的全部 worktree（带仓库名，客户端据此分组） */
  paths: () => WatchedPath[] | Promise<WatchedPath[]>
  onChange: (items: BranchStatus[]) => void
  git?: GitExec
  /** 查 MR 用；null 表示不查 */
  glab?: GlabExec | null
}

/** 一个要看的目录；只给路径时仓库名由客户端从任务上认 */
export type WatchedPath = string | { path: string; repo: string }

export class BranchWatcher {
  private list: BranchStatus[] = []
  private running: Promise<void> | null = null
  private again = false
  private soonTimer: NodeJS.Timeout | null = null
  private mr: MrCache | null

  constructor(private deps: BranchWatcherDeps) {
    this.mr = deps.glab === null ? null : new MrCache({ glab: deps.glab, onUpdate: () => this.soon(200) })
  }

  items(): BranchStatus[] {
    return this.list
  }

  /** 看一遍；正在看时再叫一次，看完接着补一遍 */
  tick(): Promise<void> {
    if (this.running) {
      this.again = true
      return this.running
    }
    this.running = (async () => {
      do {
        this.again = false
        const repoOf = new Map<string, string>()
        for (const x of await this.deps.paths()) {
          const path = typeof x === 'string' ? x : x.path
          const repo = typeof x === 'string' ? undefined : x.repo
          if (!repoOf.has(path) || repo) repoOf.set(path, repo ?? '')
        }
        const paths = [...repoOf.keys()].sort()
        const next = await mapLimit(paths, GIT_CONCURRENCY, async (p): Promise<BranchStatus | null> => {
            let b: BranchStatus
            const t0 = Date.now()
            try {
              b = await branchStatus(p, this.deps.git)
            } catch (e) {
              // 这一轮没查成：沿用上次的状态（没有就先不显示），下一轮再看；不能当成「目录已删除」
              console.error(`[branches] ${new Date().toISOString()} git status 失败 ${p}: ${describeGitError(e, Date.now() - t0)}`)
              return this.list.find((x) => x.path === p) ?? null
            }
            const repo = repoOf.get(p)
            if (repo) b = { ...b, repo }
            return this.mr && b.exists ? { ...b, mr: this.mr.get(p, b.branch) } : b
        }).then((all) => all.filter((x): x is BranchStatus => x !== null))
        if (JSON.stringify(next) !== JSON.stringify(this.list)) {
          this.list = next
          this.deps.onChange(next)
        }
      } while (this.again)
    })().finally(() => (this.running = null))
    return this.running
  }

  /** 稍后看一遍（任务状态变了：提交、切分支多半刚发生）；连着叫只看一次 */
  soon(ms = 1500): void {
    if (this.soonTimer) return
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null
      void this.tick()
    }, ms)
    this.soonTimer.unref?.()
  }

  stop(): void {
    if (this.soonTimer) clearTimeout(this.soonTimer)
    this.soonTimer = null
  }
}
