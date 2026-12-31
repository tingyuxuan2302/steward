// 关掉 claude 时把它起的后台命令一起结束。后台命令在自己的进程组里，claude 退了它们不一定跟着退，
// 退了父进程还会变成 1、认不出是谁起的，所以要在关 claude 之前先记下来。
import { execFile } from 'node:child_process'

export interface Proc {
  pid: number
  ppid: number
  pgid: number
  /** 启动时间：pid 会被系统重复使用，两样都对得上才是同一个进程 */
  started: string
}

/** 解析 `ps -axo pid=,ppid=,pgid=,stat=,lstart=`；僵尸进程已经退了，不算 */
export function parsePs(out: string): Proc[] {
  return out.split('\n').flatMap((line) => {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/)
    if (!m || m[4].startsWith('Z')) return []
    return [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), started: m[5].trim() }]
  })
}

/** root 起的所有子孙进程，不含 root 自己 */
export function descendantsOf(root: number, all: Proc[]): Proc[] {
  const found = new Map<number, Proc>()
  const queue = [root]
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift())
    for (const p of all)
      if (p.ppid === pid && p.pid !== root && !found.has(p.pid)) {
        found.set(p.pid, p)
        queue.push(p.pid)
      }
  return [...found.values()]
}

const listProcs = () =>
  new Promise<Proc[]>((resolve, reject) =>
    execFile(
      '/bin/ps',
      ['-axo', 'pid=,ppid=,pgid=,stat=,lstart='],
      { env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 16 << 20 },
      (err, out) => (err ? reject(err) : resolve(parsePs(out))),
    ),
  )

export async function snapshotDescendants(root: number): Promise<Proc[]> {
  return descendantsOf(root, await listProcs())
}

/** 记下的进程里还活着的，加上它们后来又起的子孙 */
async function survivors(known: Map<number, Proc>): Promise<Proc[]> {
  const all = await listProcs()
  const same = all.filter((p) => known.get(p.pid)?.started === p.started)
  for (const p of same.flatMap((s) => descendantsOf(s.pid, all))) known.set(p.pid, p)
  return all.filter((p) => known.get(p.pid)?.started === p.started)
}

/** 结束记下的进程：先 SIGTERM，graceMs 后还在的 SIGKILL；返回最后仍没退出的 */
export async function killProcs(procs: Proc[], graceMs = 2000): Promise<Proc[]> {
  const known = new Map(procs.map((p) => [p.pid, p]))
  let left = procs
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    left = await survivors(known)
    for (const p of left)
      try {
        process.kill(p.pid, signal)
      } catch {
        // 刚退出
      }
    const until = Date.now() + graceMs
    while (left.length && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 100))
      left = await survivors(known)
    }
    if (!left.length) break
  }
  return left
}
