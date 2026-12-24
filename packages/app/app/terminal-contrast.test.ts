import { expect, test } from 'nsh/test'
import { contrast, createContrastFilter, parseHex } from './terminal-contrast'

const paper = { bg: '#f4efe1', fg: '#3a3830' }
const rgbOf = (out: string) => {
  const m = /38;2;(\d+);(\d+);(\d+)m/.exec(out)
  return m ? ([Number(m[1]), Number(m[2]), Number(m[3])] as [number, number, number]) : null
}

test('a light gray truecolor on a light background is darkened to readable contrast', () => {
  const f = createContrastFilter(() => paper)
  const out = f.feed('\x1b[38;2;153;153;153mPolishing…\x1b[39m')
  const c = rgbOf(out)!
  expect(contrast(c, parseHex(paper.bg)) >= 4.5).toBe(true)
  expect(out.endsWith('Polishing…\x1b[39m')).toBe(true)
})

test('dim with the default color becomes an explicit muted color, still readable', () => {
  const f = createContrastFilter(() => paper)
  const out = f.feed('\x1b[2mtip\x1b[22mok')
  const c = rgbOf(out)!
  const ratio = contrast(c, parseHex(paper.bg))
  expect(ratio >= 3.5).toBe(true)
  expect(ratio < contrast(parseHex(paper.fg), parseHex(paper.bg))).toBe(true)
  expect(out).toContain('\x1b[22;39mok')
})

test('readable colors and other attributes pass through', () => {
  const f = createContrastFilter(() => paper)
  expect(f.feed('\x1b[1;38;2;10;10;10;48;5;3mx')).toBe('\x1b[1;48;5;3;38;2;10;10;10mx')
  expect(f.feed('\x1b[0m')).toBe('\x1b[0;39m')
  expect(f.feed('\x1b[m')).toBe('\x1b[0;39m')
})

test('an SGR split across chunks is held until complete', () => {
  const f = createContrastFilter(() => paper)
  expect(f.feed('a\x1b[38;2;20')).toBe('a')
  expect(f.feed(';20;20mb')).toBe('\x1b[38;2;20;20;20mb')
})

test('dark background leaves the dark ANSI palette alone', () => {
  const f = createContrastFilter(() => ({ bg: '#0a0a0a', fg: '#fafafa' }))
  expect(f.feed('\x1b[32mok')).toBe('\x1b[38;2;108;170;113mok')
})
