import { expect, test } from 'nsh/test'
import { createScrollTracker, linkAt } from './terminal-links'

test('点在网址上才认，前后的字和标点不算', () => {
  const lines = ['', '  ➜  Local:   http://localhost:8010/', '见（https://a.com/x?y=1），再说', 'see (https://a.com/wiki/A_(b)).']
  expect(linkAt(lines, 1, 14, new Set([80]))?.url).toBe('http://localhost:8010/')
  expect(linkAt(lines, 1, 13, new Set([80]))).toBe(null)
  expect(linkAt(lines, 0, 14, new Set([80]))).toBe(null)
  // 中文占两列：网址从第 4 列开始
  expect(linkAt(lines, 2, 3, new Set([80]))).toBe(null)
  expect(linkAt(lines, 2, 4, new Set([80]))).toEqual({ url: 'https://a.com/x?y=1', spans: [{ row: 2, from: 4, to: 23 }] })
  expect(linkAt(lines, 3, 10, new Set([80]))?.url).toBe('https://a.com/wiki/A_(b)')
})

test('折行的网址接起来，点哪一段都是整条', () => {
  const lines = ['go https://a.com/abc', 'defghij end', 'x']
  const want = { url: 'https://a.com/abcdefghij', spans: [{ row: 0, from: 3, to: 20 }, { row: 1, from: 0, to: 7 }] }
  expect(linkAt(lines, 0, 5, new Set([20]))).toEqual(want)
  expect(linkAt(lines, 1, 2, new Set([20]))).toEqual(want)
  expect(linkAt(lines, 1, 9, new Set([20]))).toBe(null)
  // 没写满整行就是两行，不接
  expect(linkAt(lines, 0, 5, new Set([40]))?.url).toBe('https://a.com/abc')
})

test('滚轮推算位置：鼠标准，触控板往回滚后不认，滚回底部再认', () => {
  // 100 行 × 18，视口 180
  const s = createScrollTracker(18)
  expect(s.offset(100, 180)).toBe(1620)
  s.wheel(-90, false, 100, 180)
  expect(s.offset(100, 180)).toBe(1530)
  // 往回看时来了新输出：停在原处
  expect(s.offset(110, 180)).toBe(1530)
  s.wheel(500, false, 110, 180)
  expect(s.offset(110, 180)).toBe(1800)

  s.wheel(-100, true, 110, 180)
  expect(s.offset(110, 180)).toBe(null)
  s.wheel(100, true, 110, 180)
  expect(s.offset(110, 180)).toBe(null)
  s.wheel(100, true, 110, 180)
  expect(s.offset(110, 180)).toBe(1800)
  // 内容不满一屏：滚轮不起作用
  s.wheel(-100, true, 10, 180)
  expect(s.offset(10, 180)).toBe(0)
})
