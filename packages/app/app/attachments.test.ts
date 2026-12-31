import { expect, test } from 'nsh/test'
import { splitAttachments, withAttachments } from './attachments'
import { toChat } from './views/ChatView'

test('发出去的附件能从消息里拆回来', () => {
  const files = [
    { name: 'image.png', path: '/Users/a/.personal-agent/attachments/x/image.png' },
    { name: 'b c.pdf', path: '/Users/a/b c.pdf' },
  ]
  expect(splitAttachments(withAttachments('看下这个', files))).toEqual({ text: '看下这个', files })
  expect(splitAttachments(withAttachments('', files))).toEqual({ text: '', files })
})

test('普通消息原样返回', () => {
  expect(splitAttachments('附件（本机文件，按路径读取）：随便说说')).toEqual({ text: '附件（本机文件，按路径读取）：随便说说', files: [] })
  expect(splitAttachments('你好')).toEqual({ text: '你好', files: [] })
})

test('对话气泡里的用户消息带上附件', () => {
  const text = withAttachments('看图', [{ name: 'a.png', path: '/tmp/a.png' }])
  const items = toChat([{ seq: 1, message: { type: 'user', message: { content: text } } }] as never)
  expect(items).toEqual([{ kind: 'user', key: '1-0', text: '看图', files: [{ name: 'a.png', path: '/tmp/a.png' }] }])
})

test('终端粘贴包上 pasted_content 标签的消息也能拆出附件', () => {
  const inner = withAttachments('跳转过去会报错', [{ name: 'image.png', path: '/tmp/x/image.png' }])
  const text = `<pasted_content id="3444">\n${inner}\n</pasted_content id="3444">`
  const items = toChat([{ seq: 1, message: { type: 'user', message: { content: text } } }] as never)
  expect(items).toEqual([
    { kind: 'user', key: '1-0', text: '跳转过去会报错', files: [{ name: 'image.png', path: '/tmp/x/image.png' }] },
  ])
})

test('消息时间用 claude 自己记的，没有才用写进日志的时间', () => {
  const entry = (seq: number, timestamp?: string) => ({ seq, at: '2026-12-22T10:00:09.000Z', message: { type: 'user', timestamp, message: { content: '你好' } } })
  expect(toChat([entry(1, '2026-12-20T08:00:00.000Z'), entry(2)]).map((i) => i.at)).toEqual(['2026-12-20T08:00:00.000Z', '2026-12-22T10:00:09.000Z'])
})

test('会话压缩的摘要不显示成你说的话，只留「上下文已压缩」', () => {
  const items = toChat([
    { seq: 1, message: { type: 'system', subtype: 'compact_boundary' } },
    { seq: 2, message: { type: 'user', isCompactSummary: true, message: { content: 'This session is being continued from a previous conversation' } } },
    { seq: 3, message: { type: 'user', message: { content: '卡住了吗？' } } },
  ] as never)
  expect(items.map((i) => ('text' in i ? i.text : i.kind))).toEqual(['上下文已压缩', '卡住了吗？'])
})
