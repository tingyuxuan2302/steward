import type { JSX } from 'nsh'
import { Scroll, Text, View, computed, openUrl, signal } from 'nsh'
import { Button, Input, Tooltip } from 'nsh/base'
import type { MeegleItem, MeegleSystem, Task } from '../../../protocol/src/index'
import { getApi } from '../boot'
import { ActionButton } from './ActionButton'
import { formatDue, todayKey } from '../format'
import { go } from '../nav'
import { createSubmitKey } from '../submitKey'
import { bugFixActive, meegleItems, mainTaskOf, meegleWork, state, tasks, upsertTasks } from '../store'
import { Icon } from './Icon'
import { BusyIcon, Tick, WhoCell, WorkIcon } from './Rows'
import { Spinner } from './Spinner'
import { AUTO, WorktreePicker, createWorktreeChoice, refreshWorktrees } from './WorktreePicker'
import { Disclosure, ListCard, Segmented, Toolbar } from './Chrome'

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * 立即刷新：不等定时拉取（缺陷每分钟、排期每 10 分钟），让 agentd 马上完整拉一轮。
 * 排期要逐条查需求节点，十几秒才回来，期间按钮转圈；失败就在按钮旁边说原因。
 */
function RefreshButton() {
  const busy = signal(false)
  const error = signal<string | null>(null)
  const refresh = () => {
    if (busy()) return
    busy.set(true)
    error.set(null)
    getApi()
      .refreshMeegle()
      .then((items) => meegleItems.set(items))
      .catch((e: unknown) => {
        const msg = errText(e)
        // 客户端比 agentd 新：接口还不存在
        error.set(`刷新失败：${msg === 'not found' ? 'agentd 版本太旧，重启 agentd 后再试' : msg}`)
      })
      .finally(() => busy.set(false))
  }
  return (
    <View class="flex-row items-center gap-2">
      <If when={error()}>{(e) => <Text testID="meegle-refresh-error" class="text-xs text-destructive">{e()}</Text>}</If>
      <Button
        testID="meegle-refresh"
        disabled={busy()}
        onPress={refresh}
        class="flex-row items-center gap-1.5 rounded-md bg-control px-2.5 py-1 active:opacity-70 disabled:opacity-60"
      >
        <If when={busy()} else={<Icon name="refresh-cw" size={12} color="foreground" strokeWidth={2} />}>
          <Spinner />
        </If>
        <Text class="text-xs text-foreground">{busy() ? '正在刷新…' : '立即刷新'}</Text>
      </Button>
    </View>
  )
}

const MEEGLE_KIND: Record<MeegleItem['kind'], string> = { bug: '缺陷', unscheduled: '漏排期', untested: '未提测', submitted: '已提测' }

/** 需求的分组，按紧急程度排：未提测 → 漏排期 */
export const STORY_GROUPS: { kind: Exclude<MeegleItem['kind'], 'bug'>; title: string; dot: string }[] = [
  { kind: 'untested', title: '未提测', dot: 'bg-warning' },
  { kind: 'unscheduled', title: '漏排期', dot: 'bg-violet-500' },
  { kind: 'submitted', title: '排期内已提测', dot: 'bg-success' },
]

/** Meegle 分组标题：色点 + 加粗类别名 + 条数，比行内文字重一级 */
export function MeegleGroupHeader(props: { title: string; dot: string; count: number; children?: JSX.Element }) {
  return (
    <View class="flex-row items-center gap-2 border-b border-border bg-muted px-4 py-2">
      <View class={`h-2 w-2 rounded-full ${props.dot}`} />
      <Text class="text-sm font-semibold text-card-foreground">{props.title}</Text>
      <Text class="text-xs text-muted-foreground">{String(props.count)}</Text>
      {props.children}
    </View>
  )
}

/** Meegle 上的一条：优先级或需求状态 / 标题 / 补充（逾期标红）。类别由分组标题交代，行里不再重复 */
export function MeegleRow(props: { i: () => MeegleItem }) {
  const due = () => (props.i().due ? formatDue(props.i().due!) : null)
  const tag = () => props.i().tag ?? MEEGLE_KIND[props.i().kind]
  const cells = () => (
    <>
      <WhoCell text={tag()} />
      <Text class="flex-1 text-sm text-card-foreground line-clamp-1">{props.i().title}</Text>
      <If when={props.i().detail}>{(d) => <Text class="max-w-72 text-xs text-muted-foreground line-clamp-1">{d()}</Text>}</If>
      <If when={due()}>{(d) => <Text class={`text-xs ${d().overdue ? 'text-destructive' : 'text-muted-foreground'}`}>{d().text}</Text>}</If>
    </>
  )
  // 缺陷还不能一键开发：点一下去 Meegle
  return (
    <If
      when={props.i().kind !== 'bug'}
      else={
        <Button testID={`today-meegle-${props.i().id}`} onPress={() => void openUrl(props.i().url)} class="flex-row items-center gap-3 border-b border-border px-4 py-2.5 active:bg-muted">
          {cells()}
          <Icon name="arrow-up-right" size={13} color="muted-foreground" />
        </Button>
      }
    >
      <MeegleDevRow i={props.i} cells={cells} />
    </If>
  )
}

/** 需求一行：点开能「开始开发」——它按 kickstart 读需求、出 TODO、按规范起分支名，交你确认后才建 worktree 开发 */
function MeegleDevRow(props: { i: () => MeegleItem; cells: () => JSX.Element }) {
  const id = props.i().id
  const open = signal(false)
  const instruction = signal('')
  const busy = signal(false)
  const error = signal<string | null>(null)
  const work = () => meegleWork(props.i())
  const docs = () => props.i().techDocs ?? []
  /** 行尾状态图标：计划被忽略、没开工的不画（任务是 done，画出来是绿勾，像需求做完了） */
  const mark = () => (work()?.shelved ? null : work())
  const st = () => work()?.status
  /** 这个需求开始过了：再点是接着那条主对话做，不另起 */
  const main = () => mainTaskOf(id)
  const active = () => st() === 'queued' || st() === 'running' || st() === 'waiting_decision'
  const start = async () => {
    if (busy() || active()) return
    busy.set(true)
    error.set(null)
    try {
      upsertTasks([await getApi().developMeegle(id, instruction().trim() || null)])
      instruction.set('')
    } catch (e) {
      error.set(errText(e))
    } finally {
      busy.set(false)
    }
  }
  /** 这条需求最近一次「AI 排期」派出的任务 */
  const scheduleTask = () => {
    let latest: Task | null = null
    for (const t of tasks().values()) if (t.objectKey === `meegle-schedule:${id}` && (!latest || t.createdAt > latest.createdAt)) latest = t
    return latest
  }
  const scheduleRunning = () => {
    const s = scheduleTask()?.status
    return s === 'queued' || s === 'running'
  }
  const scheduling = signal(false)
  const scheduleError = signal<string | null>(null)
  const schedule = async () => {
    if (scheduling() || scheduleRunning()) return
    scheduling.set(true)
    scheduleError.set(null)
    try {
      upsertTasks([await getApi().scheduleMeegle(id)])
    } catch (e) {
      scheduleError.set(`排期失败：${errText(e)}`)
    } finally {
      scheduling.set(false)
    }
  }
  const hint = () =>
    st() === 'waiting_decision'
      ? '计划和分支名已经出来了，在「待你处理」里确认后它才建 worktree 开发。'
      : active()
        ? '它在做，可以点「查看过程」看终端。'
        : main()
          ? '接着这个需求的主对话往下做，之前的上下文都在；想补充什么就写在下面。'
          : `它会按 kickstart 读需求和接口文档、出 TODO，按 feat/m-${id}-{slug} 起分支名，交你在「待你处理」里确认后再建 worktree 开发。`
  return (
    <View class={`border-b border-border ${open() ? 'bg-muted/40' : ''}`}>
      <View class="flex-row items-center">
        <Button testID={`today-meegle-${id}`} onPress={() => open.update((v) => !v)} class="flex-1 flex-row items-center gap-3 px-4 py-2.5 active:bg-muted">
          <Disclosure open={open()} />
          {props.cells()}
          {/* 状态图标的槽位常驻、只换里面：直接在这一行里插拔 <If>，nsh 会把整行文字协调丢（只剩转圈） */}
          <View class={mark() ? '' : 'hidden'}>
            <If when={mark()}>{(w) => <WorkIcon work={w} testID={`today-meegle-state-${id}`} />}</If>
          </View>
        </Button>
        {/* 还没开始、服务端已经贴了技术文档：标出来，点了直接打开。槽位常驻，理由同上面的状态图标 */}
        <View class={docs().length ? 'mr-2 shrink-0 flex-row items-center gap-1' : 'hidden'}>
          <Each of={docs()} key={(d) => d.url}>
            {(d) => (
              <Button
                testID={`today-meegle-doc-${id}`}
                accessibilityLabel="打开技术文档"
                onPress={() => void openUrl(d().url)}
                class="flex-row items-center gap-1 rounded-md bg-primary/15 px-2 py-0.5 active:opacity-70"
              >
                <Icon name="file-text" size={11} color="primary" />
                {/* 贴了好几份才用各自的说明区分 */}
                <Text class="max-w-40 text-xs text-primary line-clamp-1">{(docs().length > 1 && d().label) || '技术文档'}</Text>
              </Button>
            )}
          </Each>
        </View>
        {/* 漏排期：一键派 AI 估好前端排期写进 Meegle；只看排期任务自己的状态，「开始开发」的任务不挡它。在排时点了看过程；做完列表自动刷新，这条挪到「未提测」 */}
        <If when={props.i().kind === 'unscheduled'}>
          <If when={scheduleError()}>{(e) => <Text testID={`today-meegle-schedule-error-${id}`} class="mr-2 text-xs text-destructive">{e()}</Text>}</If>
          <ActionButton
            testID={`today-meegle-schedule-${id}`}
            disabled={scheduling()}
            onPress={async () => {
              const t = scheduleTask()
              if (t && scheduleRunning()) go({ name: 'task', id: t.id })
              else await schedule()
            }}
            class="mr-1 shrink-0 rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-50"
          >
            <Text class="text-xs text-foreground">{scheduling() ? '正在派' : scheduleRunning() ? '排期中 · 看过程' : 'AI 排期'}</Text>
          </ActionButton>
        </If>
        <Button testID={`today-meegle-open-${id}`} accessibilityLabel="在 Meegle 打开" onPress={() => void openUrl(props.i().url)} class="py-2.5 pr-4 pl-1 active:opacity-60">
          <Icon name="arrow-up-right" size={13} color="muted-foreground" />
        </Button>
      </View>
      <If when={open()}>
        <View class="gap-2 px-4 pb-4 pl-10">
          <View class="flex-row items-center gap-2">
            <Text testID={`today-meegle-hint-${id}`} class="flex-1 text-xs text-muted-foreground">
              {hint()}
            </Text>
            <If when={work()}>
              {(w) => (
                <Button testID={`today-meegle-work-${id}`} onPress={() => go({ name: 'task', id: main()?.id ?? w().taskId })} class="active:opacity-60">
                  <Text class="text-xs text-primary">查看过程</Text>
                </Button>
              )}
            </If>
          </View>
          <View class="flex-row items-center gap-2">
            <Input
              testID={`today-meegle-instruction-${id}`}
              value={instruction()}
              onChange={({ value }) => instruction.set(value)}
              onSubmit={() => void start()}
              placeholder="补充说明（可选），比如先只做列表页"
              class="flex-1 rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            />
            <ActionButton
              testID={`today-meegle-develop-${id}`}
              loading={busy()}
              disabled={busy() || active()}
              onPress={() => start()}
              class="rounded-md bg-primary px-3 py-1.5 active:opacity-70 disabled:opacity-40"
            >
              <Text class="text-sm text-primary-foreground">{st() === 'waiting_decision' ? '等你确认' : active() ? '它在做…' : main() ? '继续' : work() ? '重新开始' : '开始开发'}</Text>
            </ActionButton>
          </View>
          <If when={error()}>{(e) => <Text class="text-xs text-destructive">{e()}</Text>}</If>
        </View>
      </If>
    </View>
  )
}

const SYSTEM_TEXT: Record<MeegleSystem, string> = { new: '新系统', old: '老系统' }

/** 缺陷怎么分组：按关联需求，或按新老系统 */
type BugGrouping = 'story' | 'system'
const bugGrouping = signal<BugGrouping>('story')

type BugGroup = { key: string; title: string; hint?: string; items: MeegleItem[] }

const NO_STORY = 'none'

/** 按关联需求分组：缺陷多的需求在前，没填关联需求的放最后 */
function byStory(bugs: MeegleItem[]): BugGroup[] {
  const groups = new Map<string, BugGroup>()
  for (const b of bugs) {
    const key = b.story ? b.story.id || b.story.name : NO_STORY
    let g = groups.get(key)
    if (!g) groups.set(key, (g = { key, title: b.story?.name ?? '没填关联需求', items: [] }))
    g.items.push(b)
  }
  return [...groups.values()].sort((a, b) => Number(a.key === NO_STORY) - Number(b.key === NO_STORY) || b.items.length - a.items.length)
}

/** 按新老系统分组：新系统 → 老系统 → 认不出的 */
function bySystem(bugs: MeegleItem[]): BugGroup[] {
  // 主仓名来自 config.yaml 的 meegle.systemRepos，没配就不写
  const repoOf = (s: MeegleSystem) => bugs.find((b) => b.system === s && b.repo)?.repo ?? undefined
  const order: { key: MeegleSystem | 'unknown'; title: string; hint?: string }[] = [
    { key: 'new', title: '新系统', hint: repoOf('new') },
    { key: 'old', title: '老系统', hint: repoOf('old') },
    { key: 'unknown', title: '认不出', hint: '勾上后标一下新 / 老' },
  ]
  return order
    .map((o) => ({ ...o, items: bugs.filter((b) => (b.system ?? 'unknown') === o.key) }))
    .filter((g) => g.items.length > 0)
}

/** 缺陷行尾的新 / 老系统小标：你手动标的实心，猜的描边 */
function SystemTag(props: { i: () => MeegleItem }) {
  const sys = () => props.i().system ?? null
  return (
    <View
      testID={`meegle-system-${props.i().id}`}
      tooltip={
        <Tooltip class="rounded-md border border-border bg-popover px-2 py-1 shadow-md">
          <Text class="text-xs text-popover-foreground">{sys() ? (props.i().systemPinned ? '你标的' : '按标题和关联需求猜的，勾上后可以改') : '认不出，勾上后标一下'}</Text>
        </Tooltip>
      }
      class={`rounded px-1.5 py-0.5 ${!sys() ? 'border border-dashed border-border' : props.i().systemPinned ? 'bg-muted' : 'border border-border'}`}
    >
      <Text class="text-[11px] text-muted-foreground">{sys() ? SYSTEM_TEXT[sys()!] : '未知'}</Text>
    </View>
  )
}

/** 缺陷行上派出去的修复任务做到哪了 */
function fixText(w: { taskId: string; status: Task['status'] }): string {
  switch (w.status) {
    case 'waiting_decision':
      return '在修 · 等你决定'
    case 'waiting_reply':
      return '在修 · 等人回复'
    case 'queued':
      return '排队修'
    case 'running':
      return '在修'
    case 'waiting_you':
      return '修过 · 待你跟进'
    case 'failed':
      return '修失败'
    case 'cancelled':
      return '修复已取消'
    default:
      return tasks().get(w.taskId)?.reviewedAt === null ? '修过 · 待你处理' : '修过'
  }
}

/** 一条缺陷：勾选 + 优先级 + 标题（点了去 Meegle）+ 分组外的另一个维度（按需求分组时显示新老系统，反之显示关联需求） */
function BugRow(props: { i: () => MeegleItem; selected: boolean; onSelect: (v: boolean) => void }) {
  const id = props.i().id
  return (
    <View class={`flex-row items-center border-b border-border pl-4 ${props.selected ? 'bg-muted/40' : ''}`}>
      <Tick testID={`meegle-bug-check-${id}`} checked={props.selected} label="选中这条缺陷" onChange={props.onSelect} />
      <Button testID={`meegle-bug-${id}`} onPress={() => void openUrl(props.i().url)} class="flex-1 flex-row items-center gap-3 px-3 py-2.5 active:bg-muted">
        <Text class="w-8 shrink-0 text-xs font-semibold text-muted-foreground">{props.i().tag ?? ''}</Text>
        <Text class="flex-1 text-sm text-card-foreground line-clamp-1">{props.i().title}</Text>
        <If when={bugGrouping() === 'system'}>
          <Text class="max-w-60 text-xs text-muted-foreground line-clamp-1">{props.i().story?.name ?? '没填关联需求'}</Text>
        </If>
        <If when={bugGrouping() === 'story'}>
          <SystemTag i={props.i} />
        </If>
        <Icon name="arrow-up-right" size={13} color="muted-foreground" />
      </Button>
      {/* 派给它修过：标出做到哪了，点了去看那个任务；还没了结的转圈，这条不会再被派一次 */}
      <If when={meegleWork(props.i())}>
        {(w) => (
          <Button testID={`meegle-bug-fixing-${id}`} onPress={() => go({ name: 'task', id: w().taskId })} class="mr-3 flex-row items-center gap-1.5 rounded-md bg-control px-2 py-0.5 active:opacity-70">
            <If when={bugFixActive(props.i())}>
              <BusyIcon taskIds={() => [w().taskId]} testID={`meegle-bug-busy-${id}`} />
            </If>
            <Text class={`text-xs ${w().status === 'failed' ? 'text-destructive' : 'text-primary'}`}>{fixText(w())}</Text>
          </Button>
        )}
      </If>
    </View>
  )
}

/** 分组方式切换：两个并排的小按钮 */
const GROUPINGS: { key: BugGrouping; label: string }[] = [
  { key: 'story', label: '按关联需求' },
  { key: 'system', label: '按新老系统' },
]

function GroupingSwitch() {
  return <Segmented testID="meegle-group-by-" options={GROUPINGS} value={bugGrouping()} onChange={(k) => bugGrouping.set(k)} />
}

/** 让它一起修的那句话：交给 bo-meegle-bug-fix，一条一行带链接 */
export function bugFixPrompt(bugs: MeegleItem[], instruction: string): string {
  const lines = [
    `/bo-meegle-bug-fix 下面 ${bugs.length} 条缺陷一起处理：`,
    ...bugs.map((b) => `- ${b.url} ${b.tag ? `${b.tag} ` : ''}${b.title}${b.story ? `（关联需求 ${b.story.name}${b.story.id ? ` m-${b.story.id}` : ''}）` : ''}`),
  ]
  if (instruction.trim()) lines.push('', `我的补充：${instruction.trim()}`)
  return lines.join('\n')
}

/**
 * 没有现成 worktree 时在哪新开：选中的缺陷都属于同一个系统，就在它对应的主仓（meegle.systemRepos）开 fix/m-<缺陷号>；
 * 认不出、新老混选、没配主仓时给出原因，让你手动选
 */
export function bugFixTarget(bugs: MeegleItem[]): { repo: string; branch: string } | string {
  if (bugs.length === 0) return '自动 · 还没选缺陷'
  if (bugs.some((b) => !b.system)) return '自动 · 有缺陷认不出新老系统，先标一下或手动选'
  if (new Set(bugs.map((b) => b.system)).size > 1) return '自动 · 新老系统混在一起，分开派或手动选'
  const repo = bugs[0].repo
  if (!repo) return '自动 · config.yaml 没配 meegle.systemRepos，手动选'
  const id = bugs[0].id
  return { repo, branch: bugs.length === 1 ? `fix/m-${id}` : `fix/m-${id}-and-${bugs.length - 1}-more` }
}

/** 勾了缺陷之后出现的操作条：标新 / 老系统，或者一起派给它修 */
function BatchBar(props: { picked: () => MeegleItem[]; onDone: () => void; lead: JSX.Element }) {
  /** 正在做哪件：两件不能同时来，转圈只转对应的按钮 */
  const acting = signal<'mark' | 'fix' | null>(null)
  const busy = () => acting() !== null
  const error = signal<string | null>(null)
  const fixing = signal(false)
  const instruction = signal('')
  // 已经在修的不再派：勾着也跳过，只派剩下的
  const fixable = () => props.picked().filter((b) => !bugFixActive(b))
  const skipped = () => props.picked().length - fixable().length
  // 默认「自动」：按缺陷 / 关联需求号找已有 worktree，找不到就在缺陷所属系统的主仓新开
  const target = () => bugFixTarget(fixable())
  const where = createWorktreeChoice({
    hint: () => fixable().map((b) => `${b.url} ${b.story?.id ? `m-${b.story.id}` : ''} ${b.title}`).join('\n'),
    autoNew: () => (typeof target() === 'string' ? null : (target() as { repo: string; branch: string })),
    autoMissing: () => (typeof target() === 'string' ? (target() as string) : ''),
  })
  // 「自动」落不到任何地方时不派：家目录里修 bug 没有意义
  // 派活的幂等键：卡顿时点了两次「派给它修」也只建一条
  const fixKey = createSubmitKey()
  const canFix = () => where.ready() && !(where.choice() === AUTO && !where.request())
  const run = async (what: 'mark' | 'fix', fn: () => Promise<void>) => {
    if (busy()) return
    acting.set(what)
    error.set(null)
    try {
      await fn()
    } catch (e) {
      error.set(errText(e))
    } finally {
      acting.set(null)
    }
  }
  const mark = (system: MeegleSystem | null) =>
    run('mark', async () => {
      meegleItems.set(await getApi().setMeegleSystem(props.picked().map((b) => b.id), system))
    })
  const fix = () =>
    run('fix', async () => {
      if (!canFix() || fixable().length === 0) return
      const prompt = bugFixPrompt(fixable(), instruction())
      const req = where.request()
      const task = await getApi().createTask(prompt, req, null, fixKey.for(JSON.stringify([prompt, req])))
      fixKey.reset()
      upsertTasks([task])
      instruction.set('')
      fixing.set(false)
      where.reset()
      void refreshWorktrees()
      props.onDone()
      go({ name: 'task', id: task.id })
    })
  // 新开 worktree 要拉远端、签出整个仓库，大仓要几十秒：按钮上说清楚在干什么
  const fixLabel = () => {
    if (acting() !== 'fix') return skipped() > 0 ? `派给它修 ${fixable().length} 条（${skipped()} 条已在修，跳过）` : `派给它修 ${fixable().length} 条`
    const req = where.request()
    return req && 'repo' in req ? `正在新开 ${req.branch}…` : '派出中…'
  }
  const small = 'rounded-md bg-control px-2 py-0.5 active:opacity-70 disabled:opacity-40'
  return (
    <View class={`gap-2 border-b border-border px-4 py-1.5 ${props.picked().length > 0 ? 'bg-muted/40' : ''}`}>
      <View class="flex-row items-center gap-3">
        {props.lead}
        <Text class="flex-1 text-xs text-muted-foreground">{props.picked().length > 0 ? `已选 ${props.picked().length} 条` : '勾选后可以一起派给它修，或标新 / 老系统'}</Text>
        <If when={props.picked().length > 0}>
        <View testID="meegle-batch" class="flex-row items-center gap-2">
        <ActionButton testID="meegle-mark-new" disabled={busy()} onPress={() => mark('new')} class={small}>
          <Text class="text-xs text-foreground">标为新系统</Text>
        </ActionButton>
        <ActionButton testID="meegle-mark-old" disabled={busy()} onPress={() => mark('old')} class={small}>
          <Text class="text-xs text-foreground">标为老系统</Text>
        </ActionButton>
        <ActionButton testID="meegle-mark-auto" disabled={busy()} onPress={() => mark(null)} class={small}>
          <Text class="text-xs text-muted-foreground">恢复自动判断</Text>
        </ActionButton>
        <Button
          testID="meegle-fix-open"
          disabled={busy() || (!fixing() && fixable().length === 0)}
          onPress={() => fixing.update((v) => !v)}
          class={`rounded-md px-2 py-0.5 disabled:opacity-40 ${fixing() ? 'border border-primary' : 'bg-primary active:opacity-70'}`}
        >
          <Text class={`text-xs ${fixing() ? 'text-primary' : 'text-primary-foreground'}`}>{fixing() ? '收起' : fixable().length === 0 ? '都在修了' : '让它修'}</Text>
        </Button>
        </View>
        </If>
      </View>
      <If when={fixing() && fixable().length > 0}>
        <View class="gap-2 rounded-md border border-border bg-background p-3">
          <Text class="text-xs text-muted-foreground">它会按 bo-meegle-bug-fix 逐条走查复现、判定是不是 bug，是就修好、自测、发测试泳道再推进状态；不是就在评论区说明。选中的缺陷派成一个任务。</Text>
          <WorktreePicker c={where} testID="meegle-fix-worktree" branchTestID="meegle-fix-branch" disabled={busy()} onSubmit={() => void fix()} />
          <View class="flex-row items-center gap-2">
            <Input
              testID="meegle-fix-instruction"
              value={instruction()}
              onChange={({ value }) => instruction.set(value)}
              onSubmit={() => void fix()}
              placeholder="补充说明（可选），比如先别推状态"
              class="flex-1 rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
            />
            <ActionButton
              testID="meegle-fix-run"
              loading={acting() === 'fix'}
              disabled={busy() || !canFix()}
              onPress={() => fix()}
              class="rounded-md bg-primary px-3 py-1.5 active:opacity-70 disabled:opacity-40"
            >
              <Text class="text-sm text-primary-foreground">{fixLabel()}</Text>
            </ActionButton>
          </View>
        </View>
      </If>
      <If when={error()}>{(e) => <Text class="text-xs text-destructive">{e()}</Text>}</If>
    </View>
  )
}

/** 一组需求：逾期、今天截止、排期已经开始的直接列出，还没开始的默认折叠 */
function StoryGroup(props: { g: () => (typeof STORY_GROUPS)[number] & { items: MeegleItem[] } }) {
  const showLater = signal(false)
  // 排期已开始（开始日 ≤ 今天）的正在做，不折叠；没有开始日的（老版本 agentd）只按截止日判断
  const isLater = (i: MeegleItem) => !!i.due && i.due > todayKey() && !(i.start && i.start <= todayKey())
  const now = computed(() => props.g().items.filter((i) => !isLater(i)))
  const later = computed(() => props.g().items.filter(isLater))
  /** 折叠着也要看得到：里面几项服务端已经贴了技术文档 */
  const withDocs = () => later().filter((i) => i.techDocs?.length).length
  return (
    <View testID={`today-meegle-group-${props.g().kind}`}>
      <MeegleGroupHeader title={props.g().title} dot={props.g().dot} count={props.g().items.length} />
      <Each of={now()} key={(i) => `${i.kind}:${i.id}`}>
        {(i) => <MeegleRow i={i} />}
      </Each>
      <If when={later().length > 0}>
        <Button
          testID={`meegle-later-${props.g().kind}`}
          onPress={() => showLater.update((v) => !v)}
          class="flex-row items-center gap-3 border-b border-border px-4 py-2 active:bg-muted"
        >
          <Disclosure open={showLater()} />
          <Text class="text-xs text-muted-foreground">{`还没开始的 ${later().length} 项`}</Text>
          <Text testID={`meegle-later-docs-${props.g().kind}`} class={withDocs() ? 'text-xs text-primary' : 'hidden'}>{`${withDocs()} 项已有技术文档`}</Text>
        </Button>
        <If when={showLater()}>
          <Each of={later()} key={(i) => `${i.kind}:${i.id}`}>
            {(i) => <MeegleRow i={i} />}
          </Each>
        </If>
      </If>
    </View>
  )
}

/** Meegle 需求页：上面是要跟的需求（未提测 / 漏排期），下面是名下的待修缺陷（Open / Reopened），按关联需求或新老系统分组，可多选批量处理 */
export function MeegleView() {
  const bugs = computed(() => meegleItems().filter((i) => i.kind === 'bug'))
  const storyGroups = computed(() => STORY_GROUPS.map((g) => ({ ...g, items: meegleItems().filter((i) => i.kind === g.kind) })).filter((g) => g.items.length > 0))
  const bugGroups = computed(() => (bugGrouping() === 'story' ? byStory(bugs()) : bySystem(bugs())))
  /** 勾选：只算还在列表里的，修好关掉的自动出局 */
  const selected = signal<Set<string>>(new Set())
  const picked = computed(() => bugs().filter((b) => selected().has(b.id)))
  const allPicked = computed(() => bugs().length > 0 && picked().length === bugs().length)
  const toggle = (ids: string[], v: boolean) =>
    selected.update((cur) => {
      const next = new Set(cur)
      for (const id of ids) {
        if (v) next.add(id)
        else next.delete(id)
      }
      return next
    })
  const status = computed(() => {
    const m = state()?.meegle
    if (!m || m.status === 'ok') return null
    return { text: m.status === 'error' ? `Meegle 读取失败：${m.detail ?? ''}` : `Meegle 未接入${m.detail ? `：${m.detail}` : ''}`, tone: m.status === 'error' ? 'text-destructive' : 'text-muted-foreground' }
  })
  return (
    <View class="flex-1">
    <Toolbar title="Meegle 需求">
      <RefreshButton />
    </Toolbar>
    <Scroll class="flex-1">
      <View class="gap-6 px-5 py-4">
        <View class="gap-1 px-1">
          <Text class="text-xs text-muted-foreground">你参与的当前和下一迭代里要跟的需求，和你名下待修的缺陷</Text>
          <If when={status()}>{(s) => <Text testID="meegle-page-status" class={`text-xs ${s().tone}`}>{s().text}</Text>}</If>
        </View>
        <If when={storyGroups().length > 0}>
          <View testID="meegle-stories" class="gap-2">
            <Text class="px-1 text-sm font-semibold text-foreground">需求</Text>
            <ListCard>
              <Each of={storyGroups()} key={(g) => g.kind}>
                {(g) => (
                  <StoryGroup g={g} />
                )}
              </Each>
            </ListCard>
          </View>
        </If>
        <If when={bugs().length > 0}>
          <View testID="meegle-bugs" class="gap-2">
            <View class="flex-row items-center gap-2 px-1">
              <Text class="text-sm font-semibold text-foreground">缺陷</Text>
              <View class="rounded-full bg-muted px-1.5 py-0.5">
                <Text class="text-[11px] font-semibold leading-none text-muted-foreground">{String(bugs().length)}</Text>
              </View>
              <View class="flex-1" />
              <GroupingSwitch />
            </View>
            <ListCard>
              <BatchBar
                picked={picked}
                onDone={() => selected.set(new Set())}
                lead={
                  <Tick
                    testID="meegle-bug-check-all"
                    checked={allPicked()}
                    indeterminate={picked().length > 0 && !allPicked()}
                    label="全选缺陷"
                    onChange={(v) => selected.set(new Set(v ? bugs().map((b) => b.id) : []))}
                  />
                }
              />
              <Each of={bugGroups()} key={(g) => `${bugGrouping()}:${g.key}`}>
                {(g) => {
                  const ids = () => g().items.map((b) => b.id)
                  const n = () => ids().filter((id) => selected().has(id)).length
                  return (
                    <View testID={`meegle-bug-group-${g().key}`}>
                      <View class="flex-row items-center gap-2 border-b border-border bg-muted px-4 py-2">
                        <Tick
                          testID={`meegle-bug-group-check-${g().key}`}
                          checked={n() > 0 && n() === ids().length}
                          indeterminate={n() > 0 && n() < ids().length}
                          label="选中这一组"
                          onChange={(v) => toggle(ids(), v)}
                        />
                        <Text class="flex-1 text-sm font-semibold text-card-foreground line-clamp-1">{g().title}</Text>
                        <If when={g().hint}>{(h) => <Text class="text-xs text-muted-foreground">{h()}</Text>}</If>
                        <Text class="text-xs text-muted-foreground">{String(g().items.length)}</Text>
                      </View>
                      <Each of={g().items} key={(b) => b.id}>
                        {(b) => <BugRow i={b} selected={selected().has(b().id)} onSelect={(v) => toggle([b().id], v)} />}
                      </Each>
                    </View>
                  )
                }}
              </Each>
            </ListCard>
          </View>
        </If>
        <If when={meegleItems().length === 0 && !status()}>
          <Text class="px-1 text-sm text-muted-foreground">Meegle 上没有要你跟的需求和缺陷。</Text>
        </If>
      </View>
    </Scroll>
    </View>
  )
}
