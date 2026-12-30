import { expect, test } from 'vitest'
import { MeegleClient, MeegleError, localDay, parseMeegleOutput, parseTechDocs, withTokenGuard, type MeegleExec } from '../src/meegle/cli.js'
import { MeeglePoller } from '../src/meegle/poller.js'

const opts = { projectKey: 'proj', host: 'meegle.example', serverNode: 'Server Development', frontendNode: 'Admin Frontend Development', storyField: 'field_abc123' }
const f = (key: string, value: unknown) => ({ key, value })
const row = (...fields: { key: string; value: unknown }[]) => ({ moql_field_list: fields })
const page = (rows: unknown[], count = rows.length) => ({ list: [{ count }], data: { 1: rows }, session_id: 's1' })
const ms = (day: string, h = 10) => new Date(`${day}T${String(h).padStart(2, '0')}:00:00`).getTime()
const node = (name: string, status: string, sched: [string, string] | null, perAssignee = false) => ({
  basic: { node_key: name, name, status },
  schedule: sched && !perAssignee ? { estimate_start_time: ms(sched[0]), estimate_finish_time: ms(sched[1], 23) } : { estimate_start_time: null },
  assignee_schedule_list: sched && perAssignee ? [{ schedule_info: { estimate_start_time: ms(sched[0]), estimate_finish_time: ms(sched[1], 23) } }] : [],
})

function fakeExec(nodes: Record<string, unknown[]>, calls: string[][] = []): MeegleExec {
  return async (args) => {
    calls.push(args)
    const mql = args[args.indexOf('--mql') + 1] ?? ''
    if (args[0] === 'workitem' && args.includes('--session-id')) return { data: { 1: [row(f('work_item_id', { long_value: 3 }), f('name', { string_value: '第二页的缺陷' }), f('priority', { key_label_value: { label: 'P0' } }))] } }
    if (mql.includes('`issue`'))
      return page(
        [
          row(f('work_item_id', { long_value: 2 }), f('name', { string_value: '文案不对' }), f('priority', { key_label_value: { label: 'P2' } }), f('_field_linked_story', { key_label_value: { label: '订单验收' } })),
          // 提缺陷时填的「关联需求」自定义字段优先于系统自带的
          row(f('work_item_id', { long_value: 4 }), f('name', { string_value: '【新后台订单】弹窗不回撤' }), f('priority', { key_label_value: { label: 'P1' } }), f('field_abc123', { key_label_value_list: [{ key: '24100008', label: '新后台优化-订单需求' }] }), f('_field_linked_story', { key_label_value: { key: '1', label: '别的需求' } })),
        ],
        3,
      )
    if (mql.includes('`sprint`'))
      return page(['2026.11.02', '2026.11.16', '2026.12.07', '2026.12.21', '其它'].map((n) => row(f('name', { string_value: n }))))
    if (mql.includes('`story`')) {
      expect(mql).not.toContain('planning_sprint`,')
      return page(Object.keys(nodes).map((id) => row(f('work_item_id', { long_value: Number(id) }), f('name', { string_value: `需求${id}` }), f('work_item_status', { key_label_value_list: [{ label: 'In Development' }] }), f('planning_sprint', { key_label_value_list: [{ label: SPRINT_OF[id] ?? '2026.12.07' }] }))))
    }
    if (args[0] === 'workflow') return { list: nodes[args[args.indexOf('--work-item-id') + 1]] }
    throw new Error(`unexpected ${args.join(' ')}`)
  }
}

const nodes = {
  // 漏排期：服务端排了，前端没排
  '10': [node('Server Development', 'doing', ['2026-11-20', '2026-11-25']), node('Admin Frontend Development', 'not_started', null)],
  // 未提测：前端按人排了期，节点进行中
  '11': [node('Server Development', 'doing', ['2026-11-20', '2026-11-25']), node('Admin Frontend Development', 'doing', ['2026-11-26', '2026-11-28'], true)],
  // 已提测：前端节点完成
  '12': [node('Admin Frontend Development', 'finished', ['2026-11-01', '2026-11-02'])],
  // 没有前端节点：两类都不算
  '13': [node('Server Development', 'doing', ['2026-11-20', '2026-11-25'])],
  // 两端都没排
  '14': [node('Server Development', 'not_started', null), node('Admin Frontend Development', 'not_started', null)],
  // 只有后台前端（流程里没有服务端节点），前端没排：也算漏排期
  '15': [node('Admin Frontend Development', 'not_started', null)],
  // 以下规划在后面的迭代：只按前端排期判断未提测
  // 前端排在 4 周内：算未提测
  '20': [node('Admin Frontend Development', 'doing', ['2026-12-03', '2026-12-05'])],
  // 前端排在 4 周以后：不算
  '21': [node('Admin Frontend Development', 'not_started', ['2027-01-10', '2027-01-12'])],
  // 前端没排：不在当前迭代，不算漏排期
  '22': [node('Server Development', 'doing', ['2026-11-20', '2026-11-25']), node('Admin Frontend Development', 'not_started', null)],
  // 已逾期、规划在更早的迭代：算未提测
  '23': [node('Admin Frontend Development', 'doing', ['2026-11-10', '2026-11-12'])],
}
const SPRINT_OF: Record<string, string> = { '20': '2027.01.18', '21': '2027.01.18', '22': '2027.01.18', '23': '2026.11.02' }
const now = new Date('2026-12-01T12:00:00')

test('open bugs: all pages, P0 first, with a link to the issue', async () => {
  const items = await new MeegleClient(fakeExec({}), opts).myOpenBugs()
  expect(items.map((i) => [i.id, i.tag, i.title])).toEqual([['3', 'P0', '第二页的缺陷'], ['4', 'P1', '【新后台订单】弹窗不回撤'], ['2', 'P2', '文案不对']])
  expect(items[2]).toMatchObject({ kind: 'bug', url: 'https://meegle.example/proj/issue/detail/2', detail: '关联需求：订单验收', story: { id: '', name: '订单验收' } })
  expect(items[1]).toMatchObject({ detail: '关联需求：新后台优化-订单需求', story: { id: '24100008', name: '新后台优化-订单需求' } })
  expect(items[0].story).toBeNull()
})

test('测试打回（Reopened）的缺陷也算待修，不只查 Open', async () => {
  const inner = fakeExec({})
  let mql = ''
  await new MeegleClient(async (args) => {
    const i = args.indexOf('--mql')
    if (i >= 0) mql = args[i + 1]
    return inner(args)
  }, opts).myOpenBugs()
  expect(mql).toContain("`work_item_status` IN ('Open', 'Reopened')")
})

test('current sprints are the latest started one and the next', async () => {
  expect(await new MeegleClient(fakeExec({}), opts).currentSprints(now)).toEqual(['2026.11.16', '2026.12.07'])
})

test('schedule gaps: unscheduled frontend and scheduled-but-not-submitted, by end date', async () => {
  const items = await new MeegleClient(fakeExec(nodes), opts).scheduleGaps(now)
  expect(items.map((i) => [i.id, i.kind])).toEqual([['23', 'untested'], ['11', 'untested'], ['20', 'untested'], ['10', 'unscheduled'], ['15', 'unscheduled']])
  expect(items[1]).toMatchObject({ due: '2026-11-28', tag: 'In Development', detail: '前端排期 11-26 ~ 11-28 · 节点进行中', url: 'https://meegle.example/proj/story/detail/11' })
  expect(items[3].detail).toBe('服务端排期 11-20 ~ 11-25')
  expect(items[4].detail).toBe('只有后台前端，尚未排期')
  expect(localDay(ms('2026-11-28', 23))).toBe('2026-11-28')
})

test('排期覆盖今天的，节点已完成也列出（首尾两天都算、不看迭代）；排期已过或没开始的已完成需求不列', async () => {
  const fe = (status: string, from: string, to: string) => [node('Admin Frontend Development', status, [from, to])]
  const items = await new MeegleClient(
    fakeExec({
      '20': fe('finished', '2026-12-01', '2026-12-02'), // 规划在后面的迭代
      '30': fe('finished', '2026-11-30', '2026-12-01'),
      '31': fe('finished', '2026-11-29', '2026-11-30'),
      '32': fe('finished', '2026-12-02', '2026-12-03'),
      '33': fe('doing', '2026-11-30', '2026-12-03'),
    }),
    opts,
  ).scheduleGaps(now)
  expect(items.map((i) => [i.id, i.kind])).toEqual([['30', 'submitted'], ['20', 'submitted'], ['33', 'untested']])
  expect(items[0]).toMatchObject({ start: '2026-11-30', due: '2026-12-01', detail: '前端排期 11-30 ~ 12-01 · 节点已完成' })
})

test('技术文档字段：一行一个链接，说明在链接前面或单独占上一行', () => {
  expect(parseTechDocs('服务端技术方案：https://d.example/a\nhttps://d.example/b?x=1\n')).toEqual([
    { label: '服务端技术方案', url: 'https://d.example/a' },
    { label: null, url: 'https://d.example/b?x=1' },
  ])
  expect(parseTechDocs('服务端：\nhttps://d.example/a\nH5: https://d.example/h，后端 https://d.example/c')).toEqual([
    { label: '服务端', url: 'https://d.example/a' },
    { label: 'H5', url: 'https://d.example/h' },
    { label: '后端', url: 'https://d.example/c' },
  ])
  expect(parseTechDocs('还没写')).toEqual([])
})

test('还没开始的需求带上服务端贴的技术文档：别的端填的、已经开始的不带', async () => {
  const own = (n: object, user: string) => ({ ...n, assignees: { owners: [{ user_key: user }] } })
  const flow = (from: string) => [
    own(node('Server Development', 'doing', ['2026-11-20', '2026-11-25']), 'srv'),
    own(node('H5 Development', 'doing', null), 'h5'),
    own(node('Admin Frontend Development', 'not_started', [from, '2026-12-05']), 'me'),
  ]
  const url = (n: string) => `https://d.example/${n}`
  const text: Record<string, string> = {
    '40': url('srv'), // 服务端负责人填的
    '41': url('h5'), // H5 填的，没写是哪端
    '42': `H5：${url('x')}\n服务端：${url('y')}`, // 写明了，不用查是谁填的
    '43': url('late'), // 今天已经开始
    '44': url('fail'), // 操作记录查不到：宁可列出来
    '45': '',
  }
  const put = (id: string, by: string) => ({ operation_time: 1, operator: by, record_contents: [{ object: { object_value: 'field_doc' }, old: [], new: [text[id]] }] })
  const base = fakeExec(Object.fromEntries(Object.keys(text).map((id) => [id, flow(id === '43' ? '2026-12-01' : '2026-12-03')])))
  const asked: string[] = []
  const exec: MeegleExec = async (args) => {
    const id = args[args.indexOf('--work-item-id') + 1]
    if (args[1] === 'list-op-records') {
      asked.push(id)
      if (id === '44') throw new MeegleError('rate limit', false)
      if (id === '41') return { has_more: false, op_records: [put(id, 'h5')] }
      // 第一页没有，翻到第二页才有
      return args.includes('--start-from') ? { has_more: false, op_records: [put(id, 'srv')] } : { has_more: true, start_from: 'p2', op_records: [] }
    }
    const d = await base(args)
    if ((args[args.indexOf('--mql') + 1] ?? '').includes('`story`'))
      for (const r of (d as { data: { 1: ReturnType<typeof row>[] } }).data[1])
        r.moql_field_list.push(f('field_doc', { string_value: text[String((r.moql_field_list[0].value as { long_value: number }).long_value)] }))
    return d
  }
  const client = new MeegleClient(exec, { ...opts, techDocField: 'field_doc' })
  const docs = async () => Object.fromEntries((await client.scheduleGaps(now)).map((i) => [i.id, i.techDocs]))
  const want = {
    '40': [{ label: null, url: url('srv') }],
    '41': undefined,
    '42': [{ label: '服务端', url: url('y') }],
    '43': undefined,
    '44': [{ label: null, url: url('fail') }],
    '45': undefined,
  }
  expect(await docs()).toEqual(want)
  expect(asked).toEqual(['40', '40', '41', '44'])
  // 查到过的记住了，只重试没查成的
  asked.length = 0
  expect(await docs()).toEqual(want)
  expect(asked).toEqual(['44'])
})

test('poller keeps the other kind when one query fails, and reports auth errors as off', async () => {
  const pushed: unknown[] = []
  let failGaps = false
  const client = new MeegleClient(async (args) => {
    if (failGaps && !args.join(' ').includes('`issue`')) throw new MeegleError('need auth login', true)
    return fakeExec(nodes)(args)
  }, opts)
  const p = new MeeglePoller({ client, onChange: (i) => pushed.push(i), now: () => now })
  await p.tick()
  expect(p.status()).toEqual({ status: 'ok', detail: '缺陷 3 · 漏排期 2 · 未提测 3' })
  expect(pushed).toHaveLength(1)
  failGaps = true
  await p.tick()
  expect(p.status().status).toBe('off')
  expect(p.status().login).toBe('meegle auth login')
  expect(p.items().map((i) => i.id)).toEqual(['3', '4', '2', '23', '11', '20', '10', '15'])
  expect(pushed).toHaveLength(1)
})

test('登录失效后探到已重新登录：先撤掉 login 改成正在读取，没登录时不动', async () => {
  let authed = false
  const client = new MeegleClient(async (args) => {
    if (args[0] === 'auth') return { authenticated: authed }
    if (!authed) throw new MeegleError('need auth login', true)
    return fakeExec(nodes)(args)
  }, opts)
  const p = new MeeglePoller({ client, onChange: () => {}, now: () => now })
  expect(await p.checkLogin()).toBe(false)
  await p.tick()
  expect(p.status().login).toBe('meegle auth login')
  expect(await p.checkLogin()).toBe(false)
  expect(p.status().login).toBe('meegle auth login')
  authed = true
  expect(await p.checkLogin()).toBe(true)
  expect(p.status()).toEqual({ status: 'off', detail: '已重新登录，正在读取' })
  await p.tick()
  expect(p.status().status).toBe('ok')
})

test('只拉缺陷：排期不查、沿用上次的；还没读到过排期时不动', async () => {
  const calls: string[][] = []
  const exec = fakeExec(nodes, calls)
  const p = new MeeglePoller({ client: new MeegleClient(exec, opts), onChange: () => {}, now: () => now })
  await p.tick({ gaps: false })
  expect(calls).toEqual([])
  await p.tick()
  const before = p.items().filter((i) => i.kind !== 'bug')
  calls.length = 0
  await p.tick({ gaps: false })
  expect(calls.some((a) => a.join(' ').includes('`story`') || a[0] === 'workflow')).toBe(false)
  expect(calls.some((a) => a.join(' ').includes('`issue`'))).toBe(true)
  expect(p.items().filter((i) => i.kind !== 'bug')).toEqual(before)
  expect(p.status().status).toBe('ok')
})

test('no client means off with the reason', () => {
  expect(new MeeglePoller({ client: null, off: 'config.yaml 里没配 meegle.projectKey', onChange: () => {} }).status()).toEqual({ status: 'off', detail: 'config.yaml 里没配 meegle.projectKey' })
})

test('出错时 meegle 把多行 JSON 写在 stderr：取里面的 message，而不是第一行的「{」', () => {
  const stderr = JSON.stringify({ data: null, error: { code: 'SERVER_CALL_FAILED', message: 'error=WorkItemNotFound,message=work item 1 was not found.\nlogid: 1' }, meta: {} }, null, 2)
  const run = () => parseMeegleOutput('', stderr, 'Command failed')
  expect(run).toThrow('error=WorkItemNotFound,message=work item 1 was not found.')
  expect(run).toThrow(MeegleError)
})

test('stderr 里的错误提到登录/授权时标成 auth', () => {
  const stderr = JSON.stringify({ data: null, error: { code: 'AUTH_REQUIRED', message: 'please run meegle auth login' } }, null, 2)
  try {
    parseMeegleOutput('', stderr, 'Command failed')
    throw new Error('should throw')
  } catch (e) {
    expect(e).toBeInstanceOf(MeegleError)
    expect((e as MeegleError).auth).toBe(true)
  }
})

test('正常输出照常返回', () => {
  expect(parseMeegleOutput('{"list":[]}', '', null)).toEqual({ list: [] })
})


test('令牌保护：快过期时串行并先刷新，同一时刻只跑一个进程；离过期远时照常并发；401 后转串行重试', async () => {
  let t = 0
  let left = 3 // 令牌剩余分钟
  let running = 0
  let peak = 0
  const calls: string[] = []
  const guard = withTokenGuard(async (args) => {
    running++
    peak = Math.max(peak, running)
    calls.push(args.join(' '))
    await new Promise((r) => setTimeout(r, 2))
    running--
    if (args[0] === 'auth') {
      left = 119 // 快过期时 auth status 刷新
      return { authenticated: true, expires_in_minutes: left }
    }
    return { ok: args[1] }
  }, () => t)
  // 不知道到期时间：串行，第一条先刷新，刷新后后面几条也不再刷新
  expect(await Promise.all(['a', 'b', 'c'].map((x) => guard(['q', x])))).toEqual(['a', 'b', 'c'].map((ok) => ({ ok })))
  expect(peak).toBe(1)
  expect(calls).toEqual(['auth status', 'q a', 'q b', 'q c'])
  // 离过期远：并发
  peak = 0
  await Promise.all(['d', 'e', 'f'].map((x) => guard(['q', x])))
  expect(peak).toBe(3)
  // 时间走到离过期不到 5 分钟：又串行并先刷新
  t = 116 * 60_000
  peak = 0
  calls.length = 0
  await Promise.all(['g', 'h'].map((x) => guard(['q', x])))
  expect(peak).toBe(1)
  expect(calls).toEqual(['auth status', 'q g', 'q h'])

  // 401 被拒：转串行，刷新后重试成功
  let ok = false
  const seq: string[] = []
  const g2 = withTokenGuard(async (args) => {
    seq.push(args.join(' '))
    if (args[0] === 'auth') {
      ok = true
      return { authenticated: true, expires_in_minutes: 119 }
    }
    if (!ok) throw new MeegleError('server returned error (401)', true)
    return 1
  }, () => 0)
  await g2(['auth', 'status'])
  ok = false
  expect(await g2(['q'])).toBe(1)
  expect(seq).toEqual(['auth status', 'q', 'auth status', 'q'])

  // 非登录类错误原样抛出、不重试
  let n = 0
  const g3 = withTokenGuard(async (args) => {
    if (args[0] === 'auth') return { authenticated: true, expires_in_minutes: 119 }
    n++
    throw new MeegleError('boom', false)
  })
  await expect(g3(['q'])).rejects.toThrow('boom')
  expect(n).toBe(1)
})

test('401 算登录类错误', () => {
  expect(() => parseMeegleOutput('', '{"error":{"message":"server returned error (401)"}}', 'exit 1')).toThrow(expect.objectContaining({ auth: true }))
})
