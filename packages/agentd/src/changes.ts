// worktree 的改动：未提交的文件清单（带增删行数）、本分支已提交还没进基准分支的（MR 对比），以及单个文件的 diff，给客户端的「改动」页签看。
import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { isAbsolute, join, normalize } from 'node:path'
import { promisify } from 'node:util'
import type { ChangedFile, CommittedChanges, FileDiff } from '@personal-agent/protocol'
import { gitExec, type GitExec } from './worktrees.js'

/** diff 文本超过这么长就截断（客户端渲染不动） */
const DIFF_LIMIT = 200_000
/** 未跟踪文件超过这么大就不数行 */
const COUNT_LIMIT = 2 * 1024 * 1024

type Counts = Pick<ChangedFile, 'additions' | 'deletions'>

/** 解析 `git status --porcelain=v2 -z --untracked-files=all` */
export function parseChanges(out: string): Omit<ChangedFile, keyof Counts>[] {
  const parts = out.split('\0')
  const files: Omit<ChangedFile, keyof Counts>[] = []
  for (let i = 0; i < parts.length; i++) {
    const line = parts[i]
    if (!line) continue
    const kind = line[0]
    if (kind === '?') {
      files.push({ file: line.slice(2), oldFile: null, status: 'U', staged: false })
    } else if (kind === '1' || kind === '2') {
      // 1 XY sub mH mI mW hH hI path；2 XY sub mH mI mW hH hI Xscore path\0origPath
      const fields = line.split(' ')
      const [x, y] = [fields[1][0], fields[1][1]]
      const file = fields.slice(kind === '1' ? 8 : 9).join(' ')
      const oldFile = kind === '2' ? (parts[++i] ?? null) : null
      const status: ChangedFile['status'] = kind === '2' ? 'R' : x === 'D' || y === 'D' ? 'D' : x === 'A' ? 'A' : 'M'
      files.push({ file, oldFile, status, staged: y === '.' })
    } else if (kind === 'u') {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      files.push({ file: line.split(' ').slice(10).join(' '), oldFile: null, status: 'C', staged: false })
    }
  }
  return files.sort((a, b) => a.file.localeCompare(b.file))
}

/** 解析 `git diff --numstat -z`：路径 → 增删行数（二进制为 null） */
export function parseNumstat(out: string): Map<string, Counts> {
  const map = new Map<string, Counts>()
  const parts = out.split('\0')
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i]
    if (!rec) continue
    const [a, d, ...rest] = rec.split('\t')
    let path = rest.join('\t')
    // 重命名：「a\td\t」后面跟两段 \0 分隔的旧路径、新路径，取新路径
    if (!path) {
      path = parts[i + 2] ?? ''
      i += 2
    }
    const n = (s: string) => (s === '-' ? null : Number(s))
    map.set(path, { additions: n(a), deletions: n(d) })
  }
  return map
}

async function countLines(full: string): Promise<number | null> {
  try {
    if ((await stat(full)).size > COUNT_LIMIT) return null
    const buf = await readFile(full)
    if (buf.includes(0)) return null
    if (buf.length === 0) return 0
    let n = 0
    for (const b of buf) if (b === 10) n++
    return buf[buf.length - 1] === 10 ? n : n + 1
  } catch {
    return null
  }
}

export async function listChanges(root: string, git: GitExec = gitExec): Promise<ChangedFile[]> {
  const [status, numstat] = await Promise.all([
    git(['status', '--porcelain=v2', '-z', '--untracked-files=all'], root),
    // 没有任何提交的新仓库没有 HEAD，行数就不给了
    git(['diff', 'HEAD', '--numstat', '-z', '-M'], root).catch(() => ''),
  ])
  const counts = parseNumstat(numstat)
  return Promise.all(
    parseChanges(status).map(async (f) => {
      if (f.status === 'U') return { ...f, additions: await countLines(join(root, f.file)), deletions: 0 }
      return { ...f, ...(counts.get(f.file) ?? { additions: null, deletions: null }) }
    }),
  )
}

/** 只认 worktree 里的相对路径，挡住 ../ 和绝对路径 */
export function safeRelative(file: string): string | null {
  if (!file || isAbsolute(file) || file.includes('\0')) return null
  const n = normalize(file)
  if (n === '.' || n === '..' || n.startsWith('../')) return null
  return n
}

/** 未跟踪文件的 diff：git diff --no-index 有差异时退出码是 1，不能当失败 */
async function untrackedDiff(root: string, file: string): Promise<string> {
  try {
    return (await promisify(execFile)('git', ['diff', '--no-index', '--', '/dev/null', file], { cwd: root, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }))
      .stdout
  } catch (e) {
    const { code, stdout } = e as { code?: number; stdout?: string }
    if (code === 1 && typeof stdout === 'string') return stdout
    throw e
  }
}

export async function fileDiff(root: string, file: string, git: GitExec = gitExec): Promise<FileDiff> {
  const st = await git(['status', '--porcelain', '-z', '--untracked-files=all', '--', file], root)
  // 已跟踪的和 HEAD 比（暂存、未暂存一起算）；没有 HEAD 的新仓库退回看暂存区
  const diff = st.startsWith('??')
    ? await untrackedDiff(root, file)
    : await git(['diff', 'HEAD', '--', file], root).catch(() => git(['diff', '--cached', '--', file], root))
  const truncated = diff.length > DIFF_LIMIT
  return { file, diff: truncated ? diff.slice(0, DIFF_LIMIT) : diff, binary: /^Binary files .* differ$/m.test(diff), truncated }
}

/** 解析 `git diff --name-status -z -M`：已提交改动的文件清单（R 带旧路径，C 拷贝当新增） */
export function parseNameStatus(out: string): Omit<ChangedFile, keyof Counts>[] {
  const parts = out.split('\0')
  const files: Omit<ChangedFile, keyof Counts>[] = []
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i]
    if (!code) continue
    const k = code[0]
    if (k === 'R' || k === 'C') {
      const [from, to] = [parts[i + 1] ?? '', parts[i + 2] ?? '']
      i += 2
      files.push({ file: to, oldFile: k === 'R' ? from : null, status: k === 'R' ? 'R' : 'A', staged: true })
    } else {
      const file = parts[++i] ?? ''
      files.push({ file, oldFile: null, status: k === 'A' ? 'A' : k === 'D' ? 'D' : 'M', staged: true })
    }
  }
  return files.sort((a, b) => a.file.localeCompare(b.file))
}

/** 先认远端的，没有远端再认本地的 */
async function resolveRef(root: string, names: string[], git: GitExec): Promise<{ name: string; sha: string } | null> {
  for (const name of names) {
    for (const ref of [`refs/remotes/origin/${name}`, `refs/heads/${name}`]) {
      const sha = (await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], root).catch(() => '')).trim()
      if (sha) return { name: ref.startsWith('refs/remotes/') ? `origin/${name}` : name, sha }
    }
  }
  return null
}

/** 远端默认分支（origin/HEAD 指向的），没设过就是 null */
async function remoteDefault(root: string, git: GitExec): Promise<string | null> {
  const out = (await git(['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], root).catch(() => '')).trim()
  return out.startsWith('refs/remotes/origin/') ? out.slice('refs/remotes/origin/'.length) : null
}

const SHA = /^[0-9a-f]{7,64}$/

/**
 * 本分支已提交、还没进基准分支的改动（和 MR 页面看到的一样：merge-base(基准, HEAD) 到 HEAD）。
 * 基准优先用 MR 的目标分支，其次远端默认分支，再退到 master / main。
 */
export async function listCommitted(root: string, target: string | null, git: GitExec = gitExec): Promise<CommittedChanges> {
  const names = [target, await remoteDefault(root, git), 'master', 'main'].filter((n, i, a): n is string => !!n && a.indexOf(n) === i)
  const base = await resolveRef(root, names, git)
  if (!base) return { base: null, mergeBase: null, commits: 0, files: [] }
  const mergeBase = (await git(['merge-base', base.sha, 'HEAD'], root).catch(() => '')).trim()
  if (!mergeBase) return { base: base.name, mergeBase: null, commits: 0, files: [] }
  const [count, names2, numstat] = await Promise.all([
    git(['rev-list', '--count', `${mergeBase}..HEAD`], root),
    git(['diff', '--name-status', '-z', '-M', mergeBase, 'HEAD'], root),
    git(['diff', '--numstat', '-z', '-M', mergeBase, 'HEAD'], root),
  ])
  const counts = parseNumstat(numstat)
  return {
    base: base.name,
    mergeBase,
    commits: Number(count.trim()) || 0,
    files: parseNameStatus(names2).map((f) => ({ ...f, ...(counts.get(f.file) ?? { additions: null, deletions: null }) })),
  }
}

/** 已提交改动里一个文件的 diff：merge-base 到 HEAD；重命名的把旧路径也带上，git 才认得出是同一个文件 */
export async function committedDiff(root: string, file: string, since: string, oldFile: string | null, git: GitExec = gitExec): Promise<FileDiff> {
  if (!SHA.test(since)) throw new Error('since 必须是提交号')
  const diff = await git(['diff', '-M', since, 'HEAD', '--', ...(oldFile ? [oldFile] : []), file], root)
  const truncated = diff.length > DIFF_LIMIT
  return { file, diff: truncated ? diff.slice(0, DIFF_LIMIT) : diff, binary: /^Binary files .* differ$/m.test(diff), truncated }
}
