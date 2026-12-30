import { expect, test } from 'nsh/test'
import { linkMarkdown, linkParts, mrResolver, mrUrlsIn } from './links'

const W = 'https://gitlab.x.com/fe/web/-/merge_requests/'
const O = 'https://gitlab.x.com/fe/old/-/merge_requests/'

test('MR 编号：对话里给过网址的用原网址，没给过的按所在仓库拼，分不清就不给', () => {
  expect(mrUrlsIn([`看 ${W}1915。`, `[MR](${W}1915)`])).toEqual([`${W}1915`])
  expect(mrResolver([`${W}1915`], null)(1915)).toBe(`${W}1915`)
  expect(mrResolver([], `${W}1`)(1915)).toBe(`${W}1915`)
  expect(mrResolver([`${O}7`], `${W}1`)(7)).toBe(`${O}7`)
  expect(mrResolver([`${O}7`, `${W}7`], `${W}1`)(7)).toBe(`${W}7`)
  expect(mrResolver([`${O}7`, `${W}7`], null)(7)).toBe(null)
  expect(mrResolver([`${O}7`, `${W}8`], null)(9)).toBe(null)
  expect(mrResolver([], null)(1915)).toBe(null)
})

test('Markdown：补上编号和裸网址的链接，代码和已有链接不动', () => {
  const mr = mrResolver([], `${W}1`)
  expect(linkMarkdown('- review 并合入 MR !1915，合入后发', mr)).toBe(`- review 并合入 [MR !1915](<${W}1915>)，合入后发`)
  expect(linkMarkdown('**https://a.b/c**，见 https://a.b/d。')).toBe('**<https://a.b/c>**，见 <https://a.b/d>。')
  expect(linkMarkdown('`!1915` 和 `git log !1915`', mr)).toBe(`[\`!1915\`](<${W}1915>) 和 \`git log !1915\``)
  const same = `[MR !1915](${W}1915) <https://a.b/c>\n\`\`\`\nMR !1915 https://a.b\n\`\`\``
  expect(linkMarkdown(same, mr)).toBe(same)
  expect(linkMarkdown('注意!3 个，other/proj!1915，MR !1915')).toBe('注意!3 个，other/proj!1915，MR !1915')
  expect(linkMarkdown('注意!3 个，other/proj!1915', mr)).toBe('注意!3 个，other/proj!1915')
})

test('纯文字：切段后接起来还是原文', () => {
  const text = '看 https://a.b/c?x=1&y=2 在我名下（https://a.b/d_(e)）。'
  const parts = linkParts(text)
  expect(parts.map((p) => p.text).join('')).toBe(text)
  expect(parts.filter((p) => p.url).map((p) => p.url)).toEqual(['https://a.b/c?x=1&y=2', 'https://a.b/d_(e)'])
})
