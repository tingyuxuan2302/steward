// 检查有没有混入私有信息（公司域名、仓库名、同事名字……）和常见格式的密钥。
// 词表在 ~/.personal-agent/private-terms.txt，不入库：每行一个，不分大小写；/…/ 是正则；# 开头是注释。
//
// node scripts/check-private.ts              扫当前文件（已跟踪的 + 没忽略的新文件）
// node scripts/check-private.ts --pre-push   git pre-push 钩子用：扫要推的每个提交，中间提交里出现过也算
//
// 没有词表按失败处理：默默跳过等于没有这道检查。
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export interface Hit {
  file: string
  line: number
  term: string
}

type Matcher = { term: string; test: (text: string) => boolean }

const SECRETS: Matcher[] = [
  { term: '（Slack token）', re: /xox[a-z]-[\w-]{20,}/ },
  { term: '（Anthropic key）', re: /sk-ant-[\w-]{20,}/ },
  { term: '（GitHub token）', re: /gh[pousr]_\w{30,}|github_pat_\w{30,}/ },
  { term: '（GitLab token）', re: /glpat-[\w-]{20,}/ },
  { term: '（私钥）', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
].map(({ term, re }) => ({ term, test: (t) => re.test(t) }))

/** 词表的每一行变成一个匹配器；空行和注释跳过 */
export function parseTerms(lines: string[]): Matcher[] {
  return lines
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((term) => {
      const m = /^\/(.+)\/$/.exec(term)
      if (m) {
        const re = new RegExp(m[1], 'i')
        return { term, test: (t: string) => re.test(t) }
      }
      const needle = term.toLowerCase()
      return { term, test: (t: string) => t.toLowerCase().includes(needle) }
    })
}

const scanText = (file: string, line: number, text: string, ms: Matcher[]): Hit[] =>
  ms.filter((m) => m.test(text)).map((m) => ({ file, line, term: m.term }))

export async function scanForPrivateTerms(files: string[], terms: string[]): Promise<Hit[]> {
  const ms = [...parseTerms(terms), ...SECRETS]
  const hits: Hit[] = []
  for (const file of files) {
    hits.push(...scanText(file, 0, file, parseTerms(terms)))
    const text = await readFile(file, 'utf8')
    if (text.includes('\0')) continue // 二进制只看文件名
    text.split('\n').forEach((t, i) => hits.push(...scanText(file, i + 1, t, ms)))
  }
  return hits
}

const git = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: 1 << 30 })

/** 一个提交新增的内容：提交说明、改到的文件名、新增的行（删掉的行不算） */
function scanCommit(cwd: string, sha: string, ms: Matcher[]): Hit[] {
  const at = sha.slice(0, 8)
  const hits: Hit[] = []
  git(cwd, ['log', '-1', '--format=%B', sha])
    .split('\n')
    .forEach((t, i) => hits.push(...scanText(`${at} 提交说明`, i + 1, t, ms)))
  const diff = git(cwd, ['diff-tree', '--root', '-m', '-p', '-U0', '--no-commit-id', '--no-color', '--no-ext-diff', '--no-textconv', '--diff-filter=d', sha])
  let file = ''
  let line = 0
  let header = true
  for (const t of diff.split('\n')) {
    if (t.startsWith('diff --git ')) {
      header = true
      file = t.replace(/^diff --git .* b\//, '')
      hits.push(...scanText(`${at} ${file}`, 0, file, ms))
    } else if (t.startsWith('@@')) {
      header = false
      line = Number(/\+(\d+)/.exec(t)?.[1] ?? 0)
    } else if (!header && t.startsWith('+')) hits.push(...scanText(`${at} ${file}`, line++, t.slice(1), ms))
  }
  return hits
}

/** pre-push 从标准输入给的每行：本地 ref、本地 sha、远端 ref、远端 sha。只扫这个远端还没有的提交 */
export function scanPush(cwd: string, remote: string, stdin: string, terms: string[]): Hit[] {
  const ms = [...parseTerms(terms), ...SECRETS]
  const commits = new Set<string>()
  const hits: Hit[] = []
  for (const l of stdin.split('\n').filter(Boolean)) {
    const [, sha, remoteRef] = l.split(' ')
    if (/^0+$/.test(sha)) continue // 删远端分支
    hits.push(...scanText('分支名', 0, remoteRef, ms))
    for (const c of git(cwd, ['rev-list', sha, '--not', `--remotes=${remote}`]).split('\n')) if (c) commits.add(c)
  }
  for (const c of commits) hits.push(...scanCommit(cwd, c, ms))
  return hits
}

const MAX_SHOWN = 50

async function readStdin(): Promise<string> {
  let s = ''
  for await (const c of process.stdin) s += c
  return s
}

async function cli(): Promise<void> {
  const termsFile = join(homedir(), '.personal-agent', 'private-terms.txt')
  const terms = existsSync(termsFile) ? (await readFile(termsFile, 'utf8')).split('\n') : []
  if (!parseTerms(terms).length) {
    console.error(`私有词检查没法做：${termsFile} 不存在或是空的`)
    process.exit(1)
  }
  const root = resolve(import.meta.dirname, '..')
  const push = process.argv[2] === '--pre-push'
  let hits: Hit[]
  if (push) hits = scanPush(root, process.argv[3] ?? 'origin', await readStdin(), terms)
  else {
    const files = [...new Set(git(root, ['ls-files', '-co', '--exclude-standard', '-z']).split('\0'))].filter((f) => f && existsSync(join(root, f)))
    process.chdir(root)
    hits = await scanForPrivateTerms(files, terms)
  }
  for (const h of hits.slice(0, MAX_SHOWN)) console.error(`${h.file}${h.line ? `:${h.line}` : ''}  命中「${h.term}」`)
  if (hits.length > MAX_SHOWN) console.error(`……还有 ${hits.length - MAX_SHOWN} 处`)
  if (hits.length) {
    console.error(push ? '\n推送已拦下：上面的提交里有私有信息，改掉（中间提交里有的要合并或改写提交）再推。' : `\n共 ${hits.length} 处私有信息`)
    process.exit(1)
  }
  console.error('私有信息检查通过')
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void cli()
