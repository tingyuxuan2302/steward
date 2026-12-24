import { expect, test } from 'nsh/test'
import { linkifyMarkdown } from './views/markdown'

test('待办详情：保留 Markdown，裸网址包成自动链接，单换行补成硬换行', () => {
  const md = linkifyMarkdown('- **分支**：看 https://gitlab.x.com/mr/1752。\n- 已有 [链接](https://a.b/c) 和 <https://c.d/e>\n\n```\nhttps://x.y/z\n```')
  expect(md).toBe('- **分支**：看 <https://gitlab.x.com/mr/1752>。  \n- 已有 [链接](https://a.b/c) 和 <https://c.d/e>  \n\n```\nhttps://x.y/z\n```')
})
