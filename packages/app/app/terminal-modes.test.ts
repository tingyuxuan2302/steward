import { expect, test } from 'nsh/test'
import { createModeTracker, wheelReport } from './terminal-modes'

test('claude entering the alternate screen with SGR mouse reporting is tracked', () => {
  const t = createModeTracker()
  t.feed('hello\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h')
  expect(t.modes()).toEqual({ altScreen: true, mouse: true, sgr: true })
  t.feed('\x1b[?1003l\x1b[?1002l')
  expect(t.modes().mouse).toBe(true)
  t.feed('\x1b[?1000l\x1b[?1049l')
  expect(t.modes()).toEqual({ altScreen: false, mouse: false, sgr: true })
})

test('a sequence split across two chunks is still seen, and only once', () => {
  const t = createModeTracker()
  t.feed('abc\x1b[?10')
  expect(t.modes().mouse).toBe(false)
  t.feed('00;1006h more')
  expect(t.modes()).toEqual({ altScreen: false, mouse: true, sgr: true })
  // 之后的数据再拼上旧尾巴也不会把已处理的序列再算一遍
  t.feed('\x1b[?1000l')
  t.feed('x')
  expect(t.modes().mouse).toBe(false)
})

test('reset forgets the modes before a full replay', () => {
  const t = createModeTracker()
  t.feed('\x1b[?1049h\x1b[?1000h')
  t.reset()
  expect(t.modes()).toEqual({ altScreen: false, mouse: false, sgr: false })
})

test('wheel reports in SGR and X10 encodings', () => {
  expect(wheelReport(true, 10, 5, true)).toBe('\x1b[<64;10;5M')
  expect(wheelReport(false, 1, 1, true)).toBe('\x1b[<65;1;1M')
  expect(wheelReport(true, 1, 2, false)).toBe('\x1b[M' + String.fromCharCode(96, 33, 34))
})
