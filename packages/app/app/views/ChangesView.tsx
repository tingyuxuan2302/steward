import { Scroll, Text, View, computed, effect, signal, untracked } from 'nsh'
import { Button, DiffView, TitleBar, Tooltip } from 'nsh/base'
import type { ChangedFile, CommittedChanges, FileDiff } from '../../../protocol/src/index'
import { getApi } from '../boot'
import { branches } from '../store'
import { gitPane, gitPaneShown, gitPanelOpen, setGitPanelOpen } from '../paneWidth'
import { Disclosure, PaneResizer, TOOLBAR_HEIGHT } from './Chrome'
import { Icon } from './Icon'

const STATUS_TONE: Record<ChangedFile['status'], string> = {
  M: 'text-warning-text',
  A: 'text-success-text',
  U: 'text-success-text',
  D: 'text-destructive',
  R: 'text-primary',
  C: 'text-destructive',
}

const STATUS_TITLE: Record<ChangedFile['status'], string> = { M: '修改', A: '新增', U: '未跟踪', D: '删除', R: '重命名', C: '冲突' }

/** 两组改动：工作区里没提交的，和本分支已提交、还没进基准分支的（MR 对比） */
type Scope = 'work' | 'committed'

/** committed 组的行 key 加这个前缀，和 work 组同名文件区分开 */
const COMMITTED = 'committed:'

/**
 * 列表里的一行：分组标题、组里的提示（空、出错）、目录（可折叠，带文件数）、文件（带增删行数、状态字母）。
 * 两组共用一份列表，滚动时一起滚
 */
export type Row =
  | { kind: 'section'; key: string; scope: Scope; depth: 0 }
  | { kind: 'note'; key: string; text: string; tone: 'muted' | 'error'; depth: 0 }
  | { kind: 'dir'; key: string; name: string; depth: number; count: number }
  | { kind: 'file'; key: string; name: string; depth: number; f: ChangedFile }

interface Dir {
  dirs: Map<string, Dir>
  files: ChangedFile[]
  count: number
}

/** 按目录排成树；只有一个子目录、没有文件的目录并成一行（src/views 这样），省得一层层点。ns 加在每行 key 前面 */
export function buildRows(files: ChangedFile[], collapsed: Set<string>, ns = ''): Row[] {
  const root: Dir = { dirs: new Map(), files: [], count: 0 }
  for (const f of files) {
    const parts = f.file.split('/')
    let d = root
    d.count++
    for (const p of parts.slice(0, -1)) {
      let next = d.dirs.get(p)
      if (!next) d.dirs.set(p, (next = { dirs: new Map(), files: [], count: 0 }))
      next.count++
      d = next
    }
    d.files.push(f)
  }
  const rows: Row[] = []
  const walk = (d: Dir, prefix: string, depth: number) => {
    for (const [name, sub] of [...d.dirs].sort(([a], [b]) => a.localeCompare(b))) {
      let label = name
      let node = sub
      while (node.files.length === 0 && node.dirs.size === 1) {
        const [n, s] = [...node.dirs][0]
        label = `${label}/${n}`
        node = s
      }
      const key = `${prefix}${label}/`
      rows.push({ kind: 'dir', key: ns + key, name: label, depth, count: node.count })
      if (!collapsed.has(ns + key)) walk(node, key, depth + 1)
    }
    for (const f of d.files) rows.push({ kind: 'file', key: ns + f.file, name: f.file.slice(prefix.length), depth, f })
  }
  walk(root, '', 0)
  return rows
}

const sumLines = (files: ChangedFile[]) => files.reduce((t, f) => ({ add: t.add + (f.additions ?? 0), del: t.del + (f.deletions ?? 0) }), { add: 0, del: 0 })

function Counts(props: { add: number | null; del: number | null; zero?: boolean }) {
  return (
    <>
      <If when={props.zero || props.add ? String(props.add ?? 0) : null}>{(n) => <Text class="text-[11px] text-success-text">{`+${n()}`}</Text>}</If>
      <If when={props.zero || props.del ? String(props.del ?? 0) : null}>{(n) => <Text class="text-[11px] text-destructive">{`-${n()}`}</Text>}</If>
    </>
  )
}

function SectionRow(props: { title: string; count: number | null; sub: string | null; files: ChangedFile[]; open: boolean; testID: string; onPress: () => void }) {
  const t = computed(() => sumLines(props.files))
  return (
    <Button testID={props.testID} onPress={props.onPress} class="mt-1 rounded-md px-2 py-1 hover:bg-muted">
      <View class="flex-row items-center gap-1.5">
        <Disclosure open={props.open} />
        <Text class="text-xs font-semibold text-foreground">{props.title}</Text>
        <If when={props.count === null ? null : String(props.count)}>{(n) => <Text class="text-xs text-muted-foreground">{n()}</Text>}</If>
        <View class="flex-1" />
        <If when={props.files.length > 0}>
          <Counts add={t().add} del={t().del} zero />
        </If>
      </View>
      <If when={props.sub}>{(s) => <Text class="pl-[18px] text-[11px] text-muted-foreground line-clamp-1">{s()}</Text>}</If>
    </Button>
  )
}

function FileRow(props: { r: () => Row; selected: boolean; open: boolean; onPress: () => void }) {
  return (
    <Button
      testID={`change-${props.r().key}`}
      onPress={props.onPress}
      class={`flex-row items-center gap-1.5 rounded-md py-1 pr-2 ${props.selected ? 'bg-accent' : 'hover:bg-muted'}`}
      style={{ paddingLeft: 8 + (props.r().depth + 1) * 14 }}
    >
      <If
        when={props.r().kind === 'file' ? (props.r() as Extract<Row, { kind: 'file' }>).f : null}
        else={
          <>
            <Disclosure open={props.open} />
            <Text class="flex-1 text-xs text-muted-foreground line-clamp-1">{(props.r() as Extract<Row, { kind: 'dir' }>).name}</Text>
            <Text class="text-[11px] text-muted-foreground">{String((props.r() as Extract<Row, { kind: 'dir' }>).count)}</Text>
          </>
        }
      >
        {(f) => (
          <>
            <Text class={`flex-1 text-xs line-clamp-1 ${f().status === 'D' ? 'text-muted-foreground line-through' : 'text-foreground'}`}>
              {(props.r() as Extract<Row, { kind: 'file' }>).name}
            </Text>
            <Counts add={f().additions} del={f().deletions} />
            <Text accessibilityLabel={STATUS_TITLE[f().status]} class={`w-3 text-center text-[11px] font-semibold ${STATUS_TONE[f().status]}`}>
              {f().status}
            </Text>
          </>
        )}
      </If>
    </Button>
  )
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * 一个 worktree 的改动，像 MR 页面那样分两组：
 * 「更改」是工作区里没提交的（相对 HEAD），「已提交的更改」是本分支已提交、还没进基准分支的（merge-base 到 HEAD，基准优先取 MR 的目标分支）。
 * 数据按路径记在模块里：同一个 worktree 里切对话时，清单、折叠的目录、打开的 diff 都还在。
 * 这里的派生值只能是普通函数：computed 归创建它的组件所有，那个组件一卸载就不再更新。
 */
function createChanges(path: string) {
  const files = signal<ChangedFile[] | null>(null)
  const error = signal<string | null>(null)
  const committed = signal<CommittedChanges | null>(null)
  const committedError = signal<string | null>(null)
  /** 打开了 diff 的行 key：work 组是文件路径，committed 组带 COMMITTED 前缀；null = 没打开 */
  const selected = signal<string | null>(null)
  const diff = signal<{ key: string; d: FileDiff } | null>(null)
  const diffError = signal<string | null>(null)
  const collapsed = signal<Set<string>>(new Set())

  const status = () => branches().get(path) ?? null
  const mr = () => status()?.mr ?? null

  /** 打开的是哪组的哪个文件；清单里已经没有了就是 null */
  const current = () => {
    const key = selected()
    if (!key) return null
    if (key.startsWith(COMMITTED)) {
      const f = committed()?.files.find((x) => x.file === key.slice(COMMITTED.length))
      return f ? { key, scope: 'committed' as const, f } : null
    }
    const f = files()?.find((x) => x.file === key)
    return f ? { key, scope: 'work' as const, f } : null
  }

  let diffSeq = 0
  const loadDiff = () => {
    const cur = untracked(current)
    const my = ++diffSeq
    diffError.set(null)
    if (!cur) return diff.set(null)
    const since = untracked(committed)?.mergeBase
    if (cur.scope === 'committed' && !since) return
    getApi()
      .changeDiff(path, cur.f.file, cur.scope === 'committed' ? { since: since!, oldFile: cur.f.oldFile } : undefined)
      .then((d) => {
        if (my === diffSeq) diff.set({ key: cur.key, d })
      })
      .catch((e: unknown) => my === diffSeq && diffError.set(errText(e)))
  }

  const open = (key: string) => {
    selected.set(key)
    loadDiff()
  }
  const close = () => {
    selected.set(null)
    loadDiff()
  }

  /** 正看着的文件从清单里没了：刚提交的接着看它已提交的那份，撤掉的就关上 */
  const followSelected = () => {
    const key = untracked(selected)
    if (!key || untracked(current)) return
    const moved = !key.startsWith(COMMITTED) && untracked(committed)?.files.some((f) => f.file === key)
    selected.set(moved ? COMMITTED + key : null)
  }

  let seq = 0
  const load = () => {
    const my = ++seq
    const api = getApi()
    const work = api
      .changes(path)
      .then((list) => {
        if (my !== seq) return true
        error.set(null)
        files.set(list)
        return true
      })
      .catch((e: unknown) => {
        if (my === seq) error.set(errText(e))
        return false
      })
    const mine = api
      .committedChanges(path, untracked(mr)?.targetBranch ?? null)
      .then((c) => {
        if (my !== seq) return true
        committedError.set(null)
        committed.set(c)
        return true
      })
      .catch((e: unknown) => {
        if (my === seq) committedError.set(errText(e))
        return false
      })
    void Promise.all([work, mine]).then((ok) => {
      if (my !== seq) return
      // 有一份没拉到就别判断「文件没了」，免得把正在看的关掉
      if (ok.every(Boolean)) followSelected()
      loadDiff()
    })
  }

  // git 状态变了（改动数、分支、最后一次提交、MR 目标分支）就要重新拉两组清单
  const statusKey = () => JSON.stringify([status(), mr()?.targetBranch ?? null])

  const toggle = (key: string) =>
    collapsed.update((s) => {
      const n = new Set(s)
      if (n.has(key)) n.delete(key)
      else n.add(key)
      return n
    })

  return { path, files, error, committed, committedError, selected, diff, diffError, collapsed, status, mr, current, statusKey, load, open, close, toggle }
}

export type Changes = ReturnType<typeof createChanges>

const byPath = new Map<string, Changes>()
export function changesOf(path: string): Changes {
  let c = byPath.get(path)
  if (!c) byPath.set(path, (c = createChanges(path)))
  return c
}

/** 页面挂着时盯住这个 worktree：git 状态一变（agentd 推 branches）就重新拉。右栏收起、也没在看 diff 时不拉 */
export function watchChanges(changes: () => Changes | null, viewing: () => boolean) {
  const active = computed(() => gitPanelOpen() || viewing())
  const statusKey = computed(() => changes()?.statusKey() ?? null)
  effect(() => {
    const c = changes()
    if (!c || !active()) return
    statusKey()
    untracked(c.load)
  })
}

/** 工具栏里的小图标按钮，悬停出说明 */
function IconButton(props: { testID: string; label: string; icon: 'panel-right' | 'refresh-cw'; size?: number; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      onPress={props.onPress}
      tooltip={
        <Tooltip class="rounded-md border border-border bg-popover px-2 py-1 shadow-md">
          <Text class="text-xs text-popover-foreground">{props.label}</Text>
        </Tooltip>
      }
      class="h-7 w-7 shrink-0 items-center justify-center rounded-md hover:bg-muted active:bg-muted"
    >
      <Icon name={props.icon} size={props.size ?? 15} />
    </Button>
  )
}

/** 右栏收起后留在主工具栏最右边的入口：点了展开，旁边是没提交的文件数 */
export function GitPanelToggle(props: { path: string }) {
  const dirty = () => branches().get(props.path)?.dirty ?? 0
  return (
    <View class={`shrink-0 flex-row items-center gap-1 ${gitPanelOpen() ? 'hidden' : ''}`}>
      <Text testID="git-panel-dirty" class={`text-[11px] tabular-nums text-warning-text ${dirty() > 0 ? '' : 'hidden'}`}>{`${dirty()} 个改动`}</Text>
      <IconButton testID="git-panel-open" label="展开 Git 栏" icon="panel-right" onPress={() => setGitPanelOpen(true)} />
    </View>
  )
}

/** 窗口右侧单独一栏（类似 Orca）：分支名和按目录排的改动文件树，可以收起、拖宽；点文件在主区域看 diff */
export function GitPanel(props: { c: Changes; /** diff 正显示在主区域：清单里标出是哪个文件 */ viewing: boolean; onOpen: (key: string) => void }) {
  return (
    <If when={gitPanelOpen()}>
      <View testID="changes-view" class="border-l border-border bg-background" style={{ width: gitPaneShown() }}>
        <TitleBar class="border-b border-border" style={{ height: TOOLBAR_HEIGHT }}>
          <View selectable={false} class="flex-1 flex-row items-center gap-1 pl-3 pr-2">
            <Icon name="git-branch" size={13} />
            <Text testID="git-panel-branch" class="ml-0.5 flex-1 text-xs font-medium text-foreground line-clamp-1">
              {props.c.status()?.branch ?? 'Git'}
            </Text>
            <IconButton testID="changes-refresh" label="刷新" icon="refresh-cw" size={13} onPress={props.c.load} />
            <IconButton testID="git-panel-close" label="收起 Git 栏" icon="panel-right" onPress={() => setGitPanelOpen(false)} />
          </View>
        </TitleBar>
        <ChangeList c={props.c} viewing={props.viewing} onOpen={props.onOpen} />
        <PaneResizer testID="git-panel-resizer" pane={gitPane} edge="left" label="调整 Git 栏宽度" />
      </View>
    </If>
  )
}

function ChangeList(props: { c: Changes; viewing: boolean; onOpen: (key: string) => void }) {
  const { files, error, committed, committedError, selected, collapsed, mr, toggle } = props.c

  const rows = computed((): Row[] => {
    const shut = collapsed()
    const out: Row[] = [{ kind: 'section', key: 'section:work', scope: 'work', depth: 0 }]
    if (!shut.has('section:work')) {
      const list = files()
      if (error()) out.push({ kind: 'note', key: 'note:work', text: `读取改动失败：${error()}`, tone: 'error', depth: 0 })
      else if (!list) out.push({ kind: 'note', key: 'note:work', text: '加载中…', tone: 'muted', depth: 0 })
      else if (list.length === 0) out.push({ kind: 'note', key: 'note:work', text: '工作区是干净的，没有未提交的改动', tone: 'muted', depth: 0 })
      else out.push(...buildRows(list, shut))
    }
    out.push({ kind: 'section', key: 'section:committed', scope: 'committed', depth: 0 })
    if (!shut.has('section:committed')) {
      const c = committed()
      const note = (text: string, tone: 'muted' | 'error' = 'muted') => out.push({ kind: 'note', key: 'note:committed', text, tone, depth: 0 })
      if (committedError()) note(`读取已提交的改动失败：${committedError()}`, 'error')
      else if (!c) note('加载中…')
      else if (!c.base) note('找不到可对比的基准分支（MR 目标分支、origin 默认分支、master、main 都没有）')
      else if (!c.mergeBase) note(`和 ${c.base} 没有共同的提交，比不了`)
      else if (c.files.length === 0) note(`相对 ${c.base} 没有已提交的改动`)
      else out.push(...buildRows(c.files, shut, COMMITTED))
    }
    return out
  })

  const committedSub = computed(() => {
    const c = committed()
    if (!c?.base) return null
    const m = mr()
    const target = m ? `MR !${m.iid} → ${c.base}` : `对比 ${c.base}`
    return c.commits ? `${target} · ${c.commits} 个提交` : target
  })

  return (
    <Scroll class="flex-1">
      <View class="gap-px p-1.5">
        <Each of={rows()} key={(r) => r.key}>
          {(r) => (
            <If
              when={r().kind === 'section'}
              else={
                <If
                  when={r().kind === 'note' ? (r() as Extract<Row, { kind: 'note' }>) : null}
                  else={
                    <FileRow
                      r={r}
                      selected={props.viewing && r().kind === 'file' && r().key === selected()}
                      open={!collapsed().has(r().key)}
                      onPress={() => (r().kind === 'dir' ? toggle(r().key) : props.onOpen(r().key))}
                    />
                  }
                >
                  {(n) => (
                    <Text
                      testID={n().key === 'note:work' ? 'changes-empty' : 'changes-committed-note'}
                      class={`py-1 pr-2 text-xs ${n().tone === 'error' ? 'text-destructive' : 'text-muted-foreground'}`}
                      style={{ paddingLeft: 22 }}
                    >
                      {n().text}
                    </Text>
                  )}
                </If>
              }
            >
              <If
                when={r().key === 'section:work'}
                else={
                  <SectionRow
                    testID="changes-section-committed"
                    title="已提交的更改"
                    count={committed()?.base ? (committed()?.files.length ?? null) : null}
                    sub={committedSub()}
                    files={committed()?.files ?? []}
                    open={!collapsed().has('section:committed')}
                    onPress={() => toggle('section:committed')}
                  />
                }
              >
                <SectionRow
                  testID="changes-section-work"
                  title="更改"
                  count={files()?.length ?? null}
                  sub={null}
                  files={files() ?? []}
                  open={!collapsed().has('section:work')}
                  onPress={() => toggle('section:work')}
                />
              </If>
            </If>
          )}
        </Each>
      </View>
    </Scroll>
  )
}

/** 主区域里的 diff。onClose：没有页签栏的页面（新对话页）自己带一个关闭按钮 */
export function DiffPane(props: { c: Changes; onClose?: () => void }) {
  const { current, committed, diff, diffError } = props.c
  return (
    <View testID="diff-pane" class="flex-1">
      <If when={current()} else={<View class="flex-1" />}>
        {(cur) => (
          <View class="flex-1">
            <View class="flex-row items-center gap-2 border-b border-border px-3 py-2">
              <Text class="text-[11px] text-muted-foreground">{cur().scope === 'committed' ? `已提交 · ${committed()?.base ?? ''}` : '未提交'}</Text>
              <Text class={`text-[11px] font-semibold ${STATUS_TONE[cur().f.status]}`}>{STATUS_TITLE[cur().f.status]}</Text>
              <Text testID="diff-file" class="flex-1 text-xs text-foreground line-clamp-1">
                {cur().f.oldFile ? `${cur().f.oldFile} → ${cur().f.file}` : cur().f.file}
              </Text>
              <If when={props.onClose}>
                {(close) => (
                  <Button testID="diff-close" accessibilityLabel="关掉 diff" onPress={() => close()()} class="h-5 w-5 items-center justify-center rounded hover:bg-muted">
                    <Icon name="x" size={11} strokeWidth={2.5} />
                  </Button>
                )}
              </If>
            </View>
            <If when={diffError()}>{(e) => <Text class="px-3 py-2 text-xs text-destructive">{`读取 diff 失败：${e()}`}</Text>}</If>
            <If
              when={diff()?.key === cur().key ? diff()!.d : null}
              else={<Text class="px-3 py-2 text-xs text-muted-foreground">{diffError() ? '' : '加载中…'}</Text>}
            >
              {(d) => (
                <If
                  when={!d().binary && d().diff.trim()}
                  else={
                    <Text class="px-3 py-2 text-xs text-muted-foreground">{d().binary ? '二进制文件，不显示内容' : '没有内容差异（可能只改了权限）'}</Text>
                  }
                >
                  <View class="flex-1">
                    <If when={d().truncated}>
                      <Text class="px-3 py-1 text-[11px] text-warning-text">diff 太长，只显示前一部分</Text>
                    </If>
                    <DiffView testID="diff-view" class="flex-1" patch={d().diff} language={cur().f.file} layout="unified" fontSize={12} />
                  </View>
                </If>
              )}
            </If>
          </View>
        )}
      </If>
    </View>
  )
}
