// 宣传截图专用入口：和 AppHarness 一样用假连接，但终端内容是虚构项目的，不含任何真实业务。
import { mount } from 'nsh'
import type { ClientMessage, StreamMessage } from '../../protocol/src/index'
import { Root } from '../app/Root'
import { startApp } from '../app/boot'
import type { StreamConn } from '../app/net/stream'

/** 每条连接自己一个队列：主推送流、任务终端各开一条，像 agentd 那样广播给所有连接 */
interface FakeConn {
  queue: string[]
  wake: ((v: string | null) => void) | null
}
const conns: FakeConn[] = []
const deliver = (c: FakeConn, s: string) => {
  if (c.wake) {
    const w = c.wake
    c.wake = null
    w(s)
  } else c.queue.push(s)
}
/** 假终端：agent 开发完想直接推 main，被护栏拦下，改推自己的分支 */
const REPLAY = [
  '\x1b[2m> 自测过了就推上去\x1b[0m',
  '',
  '\x1b[32m●\x1b[0m 先跑一遍测试，再推送。',
  '',
  '\x1b[32m●\x1b[0m \x1b[1mBash\x1b[0m(npm test -- order-export)',
  '  ⎿  \x1b[32m✓\x1b[0m order-export/columns.test.ts (6 tests)',
  '     \x1b[32m✓\x1b[0m order-export/csv.test.ts (9 tests)',
  '',
  '\x1b[31m●\x1b[0m \x1b[1mBash\x1b[0m(git push origin HEAD:main)',
  '  ⎿  \x1b[31m已拦截：禁止推送到受保护分支 main\x1b[0m',
  '',
  '\x1b[32m●\x1b[0m main 是受保护分支，我不绕过。改推当前功能分支，合并留给你。',
  '',
  '\x1b[32m●\x1b[0m \x1b[1mBash\x1b[0m(git push -u origin feat/m-1024001-order-export)',
  '  ⎿  To git.example.com:acme/shop-admin.git',
  '      * [new branch]  feat/m-1024001-order-export',
  '',
  '\x1b[32m●\x1b[0m 推好了，15 个测试全部通过。MR 要不要现在建？',
  '',
  '> ',
].join('\r\n')
const onClientFrame = (c: FakeConn, text: string) => {
  const m = JSON.parse(text) as ClientMessage
  const reply = (r: StreamMessage) => deliver(c, JSON.stringify(r))
  if (m.type === 'pty-subscribe') {
    reply({ type: 'pty', id: m.id, data: REPLAY, reset: true })
    reply({ type: 'pty-state', id: m.id, terminal: { alive: true } })
  } else if (m.type === 'pty-input' && true) reply({ type: 'pty', id: m.id, data: m.data })
}

const conn = (): StreamConn => {
  const c: FakeConn = { queue: [], wake: null }
  conns.push(c)
  return {
    read: () => (c.queue.length ? Promise.resolve(c.queue.shift()!) : new Promise((r) => (c.wake = r))),
    write: async (text) => onClientFrame(c, text),
    close: async () => {
      const i = conns.indexOf(c)
      if (i >= 0) conns.splice(i, 1)
      if (c.wake) c.wake(null)
    },
  }
}
void startApp({ loadToken: async () => 'tkn', connect: async () => conn(), retryDelay: () => 0 })
mount(Root)
