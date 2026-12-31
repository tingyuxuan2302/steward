import { spawn } from 'node:child_process'
import { expect, test } from 'vitest'
import { descendantsOf, killProcs, parsePs, snapshotDescendants } from '../src/pty/process-tree.js'

test('解析 ps，僵尸不算；只取自己的子孙', () => {
  const all = parsePs(
    [
      '  10     1    10 Ss   Wed Dec 30 12:00:00 2026',
      '  11    10    11 S    Wed Dec 30 12:00:01 2026',
      '  12    11    11 S+   Wed Dec 30 12:00:02 2026',
      '  13    10    10 Z    Wed Dec 30 12:00:03 2026',
      '  20     1    20 S    Wed Dec 30 12:00:04 2026',
    ].join('\n'),
  )
  expect(descendantsOf(10, all).map((p) => p.pid)).toEqual([11, 12])
})

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('真进程：父进程先退了，另起进程组、不理 SIGTERM 的后台命令也结束掉', async () => {
  // 外层 node 扮 claude，detached 起一个忽略 SIGTERM 的后台命令
  const child = `process.on('SIGTERM',()=>{});setInterval(()=>{},1000);console.log('ready')`
  const parent = spawn(process.execPath, [
    '-e',
    `const c=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(child)}],{detached:true,stdio:['ignore','pipe','ignore']});c.stdout.once('data',()=>console.log(c.pid));setInterval(()=>{},1000)`,
  ])
  const pid = Number(await new Promise<string>((r) => parent.stdout.once('data', (d) => r(String(d)))))
  try {
    const procs = await snapshotDescendants(parent.pid!)
    expect(procs.map((p) => p.pid)).toContain(pid)
    const exited = new Promise((r) => parent.once('exit', r))
    parent.kill('SIGKILL')
    await exited
    expect(alive(pid)).toBe(true)
    // 启动时间对不上的是别人的进程，不碰
    expect(await killProcs([{ ...procs.find((p) => p.pid === pid)!, started: '别的' }], 200)).toEqual([])
    expect(alive(pid)).toBe(true)
    expect(await killProcs(procs, 300)).toEqual([])
    expect(alive(pid)).toBe(false)
  } finally {
    if (alive(pid)) process.kill(pid, 'SIGKILL')
    parent.kill('SIGKILL')
  }
})
