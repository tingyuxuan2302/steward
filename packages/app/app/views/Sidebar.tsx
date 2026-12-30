import { Scroll, Text, View, computed, effect, keymap, openUrl, signal, untracked, type ViewRef } from 'nsh'
import { AlertDialog, Button, HoverCard, TitleBar } from 'nsh/base'
import { Menu } from 'nsh/desktop'
import type { BranchStatus, MergeRequestInfo, TaskStatus } from '../../../protocol/src/index'
import { getApi } from '../boot'
import { STATUS_TEXT, formatAgo } from '../format'
import { backTo, go, route, viewedWorktree, type PageRoute } from '../nav'
import { branches, forgetBranch, meegleItems, sidebarGroups, state, trackSidebar, upsertTasks, type SidebarGroup } from '../store'
import { Icon, type IconColor, type IconName } from './Icon'
import { SEARCH_KEY, searchOpen } from './GlobalSearch'
import { NEW_TASK_KEY, newTaskOpen } from './NewTask'
import { StatusGlyph, groupBackground, groupStatus, pickTask } from './WorktreeTabs'
import { todayCount } from './TodayView'
import { setGitPanelOpen, sidebarPane } from '../paneWidth'
import { UsageMeter } from './UsageMeter'
import { ReminderBell } from './Reminders'
import { Spinner } from './Spinner'
import { hideRepo, hiddenRepos } from '../hiddenRepos'
import { TOOLBAR_HEIGHT, PaneResizer } from './Chrome'

type Page = PageRoute['name']

/** 主页面入口：图标 + 名称 + 条数（没有条数的不显示角标）；在任务详情里时亮来处 */
function PageItem(props: { page: Page; title: string; icon: IconName; count?: number }) {
  const active = () => route().name === props.page || ((route().name === 'task' || route().name === 'worktree') && backTo().name === props.page)
  return (
    <Button
      testID={`nav-${props.page}`}
      onPress={() => go({ name: props.page })}
      class={`h-8 flex-row items-center gap-2 rounded-md px-2 ${active() ? 'bg-sidebar-accent' : 'active:bg-sidebar-accent/60'}`}
    >
      <Icon name={props.icon} size={16} color="primary" strokeWidth={2} />
      <Text class={`text-sm ${active() ? 'font-medium text-sidebar-accent-foreground' : 'text-sidebar-foreground'}`}>{props.title}</Text>
      <View class="flex-1" />
      {/* 角标不用 <If> 包：Button 里条件渲染的子节点会把前面的文字挤没 */}
      <Text class={`text-xs tabular-nums text-muted-foreground ${(props.count ?? 0) > 0 ? '' : 'hidden'}`}>{String(props.count ?? 0)}</Text>
    </Button>
  )
}

/** 分支状态的几个小标：目录没了 / 未提交改动 / 没推过 / 领先落后上游；都没有就是已同步 */
function branchBadges(b: BranchStatus): { text: string; tone: string; changes?: true }[] {
  if (!b.exists) return [{ text: '目录已删除', tone: 'text-destructive' }]
  const out: { text: string; tone: string; changes?: true }[] = []
  if (b.dirty > 0) out.push({ text: `${b.dirty} 个改动`, tone: 'text-warning-text', changes: true })
  if (b.upstream === null) out.push({ text: '未推送', tone: 'text-muted-foreground' })
  else {
    if (b.ahead) out.push({ text: `↑${b.ahead} 待推`, tone: 'text-sidebar-foreground' })
    if (b.behind) out.push({ text: `↓${b.behind} 落后`, tone: 'text-muted-foreground' })
  }
  return out.length ? out : [{ text: '已同步', tone: 'text-muted-foreground' }]
}

/** 行首图标 + MR 小标：图标一眼分出有没有 MR、合没合；开着的 MR 有冲突时冲突最要紧 */
export function mrLook(mr: MergeRequestInfo | null | undefined): { icon: IconName; color: IconColor; tone: string; text: string | null } {
  if (!mr) return { icon: 'git-branch', color: 'muted-foreground', tone: 'text-muted-foreground', text: null }
  const id = `!${mr.iid}`
  if (mr.state === 'merged') return { icon: 'git-merge', color: 'merged', tone: 'text-merged', text: `${id} 已合并` }
  if (mr.state === 'closed' || mr.state === 'locked') return { icon: 'git-pull-request-closed', color: 'destructive', tone: 'text-destructive', text: `${id} 已关闭` }
  if (mr.hasConflicts) return { icon: 'git-pull-request', color: 'destructive', tone: 'text-destructive', text: `${id} 有冲突` }
  if (mr.draft) return { icon: 'git-pull-request-draft', color: 'muted-foreground', tone: 'text-muted-foreground', text: `${id} 草稿` }
  return { icon: 'git-pull-request', color: 'success', tone: 'text-success-text', text: `${id} 待合并` }
}

/** 正在删的 worktree（删大目录要几秒）：这几行标「删除中」，删完行才消失 */
const removing = signal<ReadonlySet<string>>(new Set())
const markRemoving = (path: string, on: boolean) => {
  const next = new Set(removing())
  if (on) next.add(path)
  else next.delete(path)
  removing.set(next)
}

const inGroup = (g: SidebarGroup, id: string) => g.tasks.some((t) => t.id === id) || g.history.some((t) => t.id === id)

/** 正在看的对话 / 新对话页落在这一行；从任务历史、搜索打开的已移除对话不在组里，按它所在的 worktree 认 */
const isCurrent = (g: SidebarGroup): boolean => {
  const r = route()
  if (r.name === 'worktree') return r.path === g.path
  if (r.name !== 'task') return false
  if (inGroup(g, r.id)) return true
  const v = viewedWorktree()
  return !!g.path && v?.taskId === r.id && v.path === g.path
}

/** 等着滚进视野的那一行（SidebarGroup.key）：行自己滚完就清掉，之后手动滚动、折叠都不会被拽回来 */
const revealKey = signal<string | null>(null)

/** 右键「删除 worktree」：先确认（有未提交改动明说会丢），删完这一行和里面的任务才从侧边栏拿掉；分支留着 */
async function removeGroup(g: SidebarGroup): Promise<void> {
  const path = g.path
  if (!path) return
  const b = branches().get(path)
  const gone = b ? !b.exists : false
  const dirty = b?.exists ? b.dirty : 0
  const branch = b?.branch ?? g.branch ?? g.title
  const lines = [path, gone ? '目录已经不在了，只清掉 git 里的登记和侧边栏这一行。' : `分支 ${branch} 会保留，以后还能再开。`]
  if (dirty > 0) lines.push(`有 ${dirty} 个未提交的改动，会一起丢掉。`)
  const { action } = await AlertDialog.show({
    title: '删除这个 worktree？',
    description: lines.join('\n'),
    actions: [
      { id: 'cancel', label: '取消', role: 'cancel' },
      { id: 'remove', label: '删除', role: 'destructive' },
    ],
    closeOnEscape: true,
  })
  if (action !== 'remove') return
  markRemoving(path, true)
  try {
    const dismissed = await getApi().removeWorktree(path, dirty > 0)
    upsertTasks(dismissed)
    trackSidebar(dismissed)
    forgetBranch(path)
    const r = route()
    if ((r.name === 'task' && inGroup(g, r.id)) || (r.name === 'worktree' && r.path === path)) go(backTo())
  } catch (e) {
    await AlertDialog.show({
      title: '没删成',
      description: e instanceof Error ? e.message : String(e),
      actions: [{ id: 'ok', label: '知道了', role: 'cancel' }],
      closeOnEscape: true,
    })
  } finally {
    markRemoving(path, false)
  }
}

/** 行内 git 小标：目录没了直接写「已删除」；有未提交改动是「✎ N」；MR 冲突靠行首红图标，不重复标 */
function gitMark(b: BranchStatus | null): { kind: 'gone' | 'dirty' } | null {
  if (!b) return null
  if (!b.exists) return { kind: 'gone' }
  if (b.dirty > 0) return { kind: 'dirty' }
  return null
}

/** 悬停卡片：任务状态（图标 + 文字，解释行内那个图标）、MR（点了在浏览器打开）、git 状态（点「N 个改动」看改了哪些文件）、任务数 */
function GroupDetail(props: { k: string; title: string | null; global: boolean; b: BranchStatus | null; status: TaskStatus | null; background: boolean; count: number; onChanges: () => void }) {
  return (
    <View testID={`side-detail-${props.k}`} class="gap-1.5">
      {/* 行里的需求名多半被截断：这里给全 */}
      <If when={props.title}>{(t) => <Text class="text-xs font-medium text-popover-foreground">{t()}</Text>}</If>
      <If when={props.status}>
        {(s) => (
          <View testID={`side-detail-status-${props.k}`} class="flex-row items-center gap-1.5">
            <StatusGlyph status={s} background={() => props.background} class="h-4 w-3" />
            <Text class="text-[11px] text-popover-foreground">{props.background ? '在等后台活回来，回来会接着做' : `任务${STATUS_TEXT[s()] ?? s()}`}</Text>
          </View>
        )}
      </If>
      <If when={props.b} else={<Text class="text-[11px] text-muted-foreground">{props.global ? '全局任务，不挂 worktree' : 'git 状态还没拿到'}</Text>}>
        {(b) => (
          <View testID={`side-branch-${props.k}`} class="flex-row flex-wrap items-center gap-x-2 gap-y-1">
            <If when={b().mr}>
              {(mr) => (
                <Button testID={`side-mr-${props.k}`} onPress={() => void openUrl(mr().url)} class="rounded px-0.5 hover:bg-muted">
                  <Text class={`text-[11px] font-medium ${mrLook(mr()).tone}`}>{mrLook(mr()).text ?? ''}</Text>
                </Button>
              )}
            </If>
            <Each of={branchBadges(b())} key={(x) => x.text}>
              {(x) => (
                <If when={x().changes} else={<Text class={`text-[11px] ${x().tone}`}>{x().text}</Text>}>
                  <Button testID={`side-changes-${props.k}`} onPress={props.onChanges} class="rounded px-0.5 hover:bg-muted">
                    <Text class={`text-[11px] underline ${x().tone}`}>{x().text}</Text>
                  </Button>
                </If>
              )}
            </Each>
          </View>
        )}
      </If>
      <If when={props.count > 1}>
        <Text testID={`side-group-count-${props.k}`} class="text-[11px] text-muted-foreground">{`${props.count} 个任务`}</Text>
      </If>
    </View>
  )
}

/**
 * 一个需求一行：MR 图标 + 需求名（分支名在下面一行小字）+ 任务状态 + 时间；没有需求号的 worktree 直接写分支名（切过分支以实际为准）。
 * MR、git 状态、任务数悬停在右侧卡片里看。里面的多个任务点进去在右侧用页签切换（见 WorktreeTabs）。
 */
function GroupItem(props: { g: () => SidebarGroup }) {
  const key = () => props.g().key
  const status = () => branches().get(props.g().path ?? '') ?? null
  const branch = () => {
    const b = status()
    return b?.exists && b.branch ? b.branch : props.g().branch
  }
  const isStory = () => props.g().storyId !== null
  /** 不挂 worktree 和需求的全局任务：没有分支、MR、git 状态可看 */
  const isGlobal = () => isLoose(props.g())
  const title = () => (isStory() ? props.g().title : (branch() ?? props.g().title))
  const active = () => isCurrent(props.g())
  let row: ViewRef | undefined
  effect(() => {
    if (revealKey() !== key()) return
    row?.reveal({ vertical: 'nearest' })
    untracked(() => revealKey.set(null))
  })
  const taskStatus = () => groupStatus(props.g().tasks)
  const bgWait = () => groupBackground(props.g().tasks)
  const count = () => props.g().tasks.length
  const look = () => (isGlobal() ? { icon: 'message-circle' as const, color: 'muted-foreground' as const } : mrLook(status()?.mr))
  const mark = () => gitMark(status())
  const deleting = () => removing().has(props.g().path ?? '')
  const open = () => {
    const t = pickTask(props.g())
    // 还没有对话（或对话都关了）的 worktree：打开它的新对话页
    const path = props.g().path
    if (t) go({ name: 'task', id: t.id })
    else if (path) go({ name: 'worktree', path })
  }
  return (
    <HoverCard
      placement="right"
      align="start"
      offset={8}
      openDelay={400}
      closeDelay={200}
      popupClass="min-w-40 max-w-72 rounded-lg border border-border bg-popover px-2.5 py-2 shadow-lg"
      trigger={
        <Button
          testID={`side-group-${key()}`}
          ref={(v: ViewRef) => (row = v)}
          onPress={() => open()}
          onContextMenu={(e) => {
            if (deleting() || !props.g().path) return
            const busy = props.g().tasks.some((t) => t.status === 'queued' || t.status === 'running')
            void Menu.popup(
              [{ label: busy ? '删除 worktree（有任务在跑）' : '删除 worktree', disabled: busy, destructive: true, onSelect: () => void removeGroup(props.g()) }],
              e.pagePosition,
            )
          }}
          class={`flex-row items-center gap-1.5 rounded-md px-2 py-1.5 ${active() ? 'bg-sidebar-accent' : 'hover:bg-sidebar-accent/50'}`}
        >
          {/* 行首是分支 / MR 图标：灰色分支 = 没有 MR，绿 = 待合并，紫 = 已合并，红 = 已关闭或冲突 */}
          <View testID={`side-mr-icon-${key()}-${look().icon}`} class="h-5 w-4 items-center justify-center">
            <Icon name={look().icon} color={look().color} size={14} strokeWidth={2} />
          </View>
          <View class="flex-1">
            <Text testID={`side-title-${key()}`} class={`text-xs leading-5 line-clamp-1 ${deleting() ? 'opacity-50 ' : ''}${active() ? 'font-semibold text-sidebar-accent-foreground' : 'font-medium text-sidebar-foreground'}`}>{title()}</Text>
            {/* 需求的副标题：分支名；还没建 worktree 的说清在哪一步 */}
            <Text testID={`side-sub-${key()}`} class={`text-[11px] leading-4 text-muted-foreground line-clamp-1 ${isStory() ? '' : 'hidden'}`}>{branch() ?? '还没建 worktree'}</Text>
          </View>
          {/* 行尾小标包在常驻容器里：nsh 96acc34 下 If 直接挂在 Button 里、从无到有时会把同行的图标和标题冲掉（a kept row is gone） */}
          <View class="flex-row items-center gap-1.5">
            {/* 删除中：转圈 + 文字顶替行尾的其它小标，删完这一行就没了 */}
            <If when={deleting()}>
              <View testID={`side-removing-${key()}`} class="flex-row items-center gap-1">
                <Spinner class="h-3 w-3 border-2 border-destructive/20 border-t-destructive" />
                <Text class="text-[11px] leading-5 text-destructive">删除中…</Text>
              </View>
            </If>
            {/* git 小标：铅笔 + 数字 = 有几个文件没提交（跟右边的任务状态图标分开，别再是两个一样的点） */}
            <If when={deleting() ? null : mark()}>
              {(m) => (
                <If
                  when={m().kind === 'dirty'}
                  else={<Text testID={`side-attention-${key()}`} class="text-[11px] leading-5 text-destructive">已删除</Text>}
                >
                  <View testID={`side-attention-${key()}`} class="flex-row items-center gap-0.5">
                    <Icon name="pencil" color="warning-text" size={10} strokeWidth={2.5} />
                    <Text class="text-[11px] leading-5 tabular-nums text-warning-text">{String(status()?.dirty ?? 0)}</Text>
                  </View>
                </If>
              )}
            </If>
            <If when={deleting() ? null : taskStatus()}>
              {(s) => <StatusGlyph status={s} background={bgWait} class="h-4 w-3" testID={`side-status-${key()}`} />}
            </If>
            <Text class={`text-[11px] leading-5 text-muted-foreground ${deleting() ? 'hidden' : ''}`}>{formatAgo(props.g().lastAt)}</Text>
          </View>
        </Button>
      }
    >
      <GroupDetail k={key()} title={isStory() || isGlobal() ? title() : null} global={isGlobal()} b={status()} status={taskStatus()} background={bgWait()} count={count()} onChanges={() => {
          setGitPanelOpen(true)
          open()
        }} />
    </HoverCard>
  )
}

/** 侧边栏任务树的一级：项目（主仓目录名），组内顺序沿用 sidebarGroups 的最近动静排序 */
interface RepoSection {
  repo: string
  groups: SidebarGroup[]
  busy: number
}

/** 全局任务（不挂 worktree 和需求）：不属于哪个项目，不进树，平铺在项目上面 */
const isLoose = (g: SidebarGroup) => !g.path && !g.storyId

/** 右键移除了的项目不出现（见 hiddenRepos） */
function repoSections(groups: SidebarGroup[]): RepoSection[] {
  const map = new Map<string, RepoSection>()
  const hidden = hiddenRepos()
  for (const g of groups) {
    if (isLoose(g)) continue
    const repo = g.repo || '其他'
    if (hidden.has(repo)) continue
    let s = map.get(repo)
    if (!s) {
      s = { repo, groups: [], busy: 0 }
      map.set(repo, s)
    }
    s.groups.push(g)
    s.busy += g.tasks.filter((t) => t.status === 'queued' || t.status === 'running').length
  }
  return [...map.values()]
}

/** 折叠起来的项目；只在本次会话里记着 */
const collapsed = signal<ReadonlySet<string>>(new Set())
const expandRepo = (repo: string) => {
  if (!collapsed().has(repo)) return
  const next = new Set(collapsed())
  next.delete(repo)
  collapsed.set(next)
}
const toggleRepo = (repo: string) => {
  const next = new Set(collapsed())
  if (next.has(repo)) next.delete(repo)
  else next.add(repo)
  collapsed.set(next)
}

function RepoItem(props: { s: () => RepoSection }) {
  const repo = () => props.s().repo
  const open = () => !collapsed().has(repo())
  return (
    <View class="gap-0.5">
      <Button
        testID={`side-repo-${repo()}`}
        onPress={() => toggleRepo(repo())}
        onContextMenu={(e) => {
          // 只从侧边栏拿掉：不改 config、不动磁盘；有任务在跑时不让移除，免得看不到它
          const busy = props.s().busy > 0
          void Menu.popup(
            [{ label: busy ? '从侧边栏移除（有任务在跑）' : '从侧边栏移除', disabled: busy, onSelect: () => hideRepo(repo()) }],
            e.pagePosition,
          )
        }}
        class="flex-row items-center gap-1.5 rounded-md px-2 py-1 hover:bg-sidebar-accent/50"
      >
        <Icon name={open() ? 'chevron-down' : 'chevron-right'} size={12} strokeWidth={2.5} />
        <Icon name={open() ? 'folder-open' : 'folder'} size={14} color="primary" strokeWidth={1.75} />
        <Text class="flex-1 text-xs font-semibold text-sidebar-foreground line-clamp-1">{repo()}</Text>
        <Text class="text-[11px] text-muted-foreground">
          {props.s().busy > 0 ? `${props.s().busy} 在做 · ${props.s().groups.length}` : String(props.s().groups.length)}
        </Text>
      </Button>
      <If when={open()}>
        <View testID={`side-repo-body-${repo()}`} class="gap-0.5 pl-4">
          <Each of={props.s().groups} key={(g) => g.key}>
            {(g) => <GroupItem g={g} />}
          </Each>
        </View>
      </If>
    </View>
  )
}

export function Sidebar() {
  const groups = computed(() => sidebarGroups())
  const sections = computed(() => repoSections(groups()))
  const loose = computed(() => groups().filter(isLoose))
  const visible = computed(() => [...loose(), ...sections().flatMap((s) => s.groups)])
  // 切进一条对话（不管从哪进的）：展开它所在的项目，把那一行滚进视野；侧边栏里没有对应的行就不动
  const currentKey = computed(() => visible().find(isCurrent)?.key ?? null)
  effect(() => {
    route()
    const key = currentKey()
    untracked(() => {
      const section = key === null ? undefined : sections().find((s) => s.groups.some((g) => g.key === key))
      if (section) expandRepo(section.repo)
      revealKey.set(key)
    })
  })
  const busyCount = computed(() => visible().reduce((n, g) => n + g.tasks.filter((t) => t.status === 'queued' || t.status === 'running').length, 0))
  // 连接状态只在出错时露出，正常/未接入都不占侧边栏
  const connErrors = computed(() => {
    const st = state()
    if (!st) return []
    const all = [
      { id: 'slack', label: 'Slack', conn: st.slack },
      { id: 'calendar', label: '日历', conn: st.calendar },
      { id: 'meegle', label: 'Meegle', conn: st.meegle },
    ]
    return all.filter((c) => c.conn?.status === 'error').map((c) => ({ id: c.id, label: c.label, detail: c.conn?.detail ?? '' }))
  })
  return (
    <View class="border-r border-sidebar-border bg-sidebar/70 px-3 pb-3 gap-1" style={{ width: sidebarPane.width() }}>
      {/* 和主区域的工具栏等高；左边让给系统的红绿灯，空白处可以拖动窗口 */}
      <TitleBar class="-mx-3 items-center" style={{ height: TOOLBAR_HEIGHT }}>
        <View class="flex-1" />
        <View class="pr-4">
          <ReminderBell />
        </View>
      </TitleBar>
      {/* 全局搜索入口：点开或 ⌘K，搜会话、待办、待你决定、Meegle、worktree */}
      <Button
        testID="open-search"
        onPress={() => searchOpen.set(true)}
        class="mb-2 flex-row items-center gap-2 rounded-md bg-sidebar-accent/60 px-2 py-1.5 active:bg-sidebar-accent"
      >
        <Icon name="search" size={13} color="muted-foreground" strokeWidth={1.75} />
        <Text class="flex-1 text-sm text-muted-foreground">搜索</Text>
        <Text class="text-xs text-muted-foreground">{keymap.label(SEARCH_KEY)}</Text>
      </Button>
      <View testID="nav" class="gap-0.5">
        {/* 派活入口：不用先回今日页，在哪都能开新任务 */}
        <Button testID="open-new-task" onPress={() => newTaskOpen.set(true)} class="h-8 flex-row items-center gap-2 rounded-md px-2 active:bg-sidebar-accent/60">
          <Icon name="plus" size={16} color="primary" strokeWidth={2} />
          <Text class="flex-1 text-sm text-sidebar-foreground">新任务</Text>
          <Text class="text-xs text-muted-foreground">{keymap.label(NEW_TASK_KEY)}</Text>
        </Button>
        <PageItem page="today" title="今日 TODO" icon="list-todo" count={todayCount()} />
        <PageItem page="meegle" title="Meegle 需求" icon="layers" count={meegleItems().length} />
        <PageItem page="history" title="任务历史" icon="clock" />
        <PageItem page="terminal" title="终端" icon="terminal" />
      </View>
      <If when={visible().length > 0} else={<View class="flex-1" />}>
        <View testID="sidebar-tasks" class="mt-3 flex-1 gap-1">
          <Text class="px-2 pb-1 text-[11px] font-semibold text-muted-foreground">{busyCount() > 0 ? `任务 · 正在做 ${busyCount()}` : '任务'}</Text>
          <Scroll class="flex-1">
            <View class="gap-1.5 pb-2">
              <If when={loose().length > 0}>
                <View testID="side-loose" class="gap-0.5">
                  <Each of={loose()} key={(g) => g.key}>
                    {(g) => <GroupItem g={g} />}
                  </Each>
                </View>
              </If>
              <Each of={sections()} key={(s) => s.repo}>
                {(s) => <RepoItem s={s} />}
              </Each>
            </View>
          </Scroll>
        </View>
      </If>
      <View class="border-t border-sidebar-border pt-3 gap-2">
        <UsageMeter />
        <Each of={connErrors()} key={(c) => c.id}>
          {(c) => <Text testID={`${c().id}-status`} class="px-3 text-xs line-clamp-2 text-destructive">{`${c().label} 出错：${c().detail}`}</Text>}
        </Each>
        <Button
          testID="nav-settings"
          onPress={() => go({ name: 'settings' })}
          class={`h-8 flex-row items-center gap-2 rounded-md px-2 ${route().name === 'settings' ? 'bg-sidebar-accent' : 'hover:bg-sidebar-accent/50'}`}
        >
          <Icon name="settings" size={16} color="primary" strokeWidth={2} />
          <Text class={`text-sm ${route().name === 'settings' ? 'font-medium text-sidebar-accent-foreground' : 'text-sidebar-foreground'}`}>设置</Text>
        </Button>
      </View>
      <PaneResizer testID="sidebar-resizer" pane={sidebarPane} edge="right" label="调整侧边栏宽度" />
    </View>
  )
}
