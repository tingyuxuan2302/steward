import { Scroll, Text, View, cleanup, computed, effect, signal, untracked } from 'nsh'
import { Button, Input } from 'nsh/base'
import type { Task } from '../../../protocol/src/index'
import { getApi } from '../boot'
import { ActionButton } from './ActionButton'
import { HISTORY_PAGE } from '../net/api'
import { taskStatusText, conversationOf, promptTitle, dayKey, dayLabel, formatClock, workspaceLabel } from '../format'
import { go } from '../nav'
import { createSearchRecorder, recentSearches, rememberSearch } from '../recentSearches'
import { storyOf, storyTitle, tasks as liveTasks } from '../store'
import { ActivityView } from './ActivityView'
import { Disclosure, ListCard, Segmented, Toolbar } from './Chrome'

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

type Thread = { key: string; label: string; tasks: Task[] }
type Day = { key: string; label: string; threads: Thread[] }

/** 按天分段，每天里按需求、会话（人 / 频道 / 手动派活）归拢；会话按最近一条排在前 */
function groupTasks(list: Task[]): Day[] {
  const days: Day[] = []
  for (const t of list) {
    const dk = dayKey(t.createdAt)
    let day = days.at(-1)
    if (!day || day.key !== dk) {
      day = { key: dk, label: dayLabel(t.createdAt), threads: [] }
      days.push(day)
    }
    // 需求的事都归到这个需求名下，不管是从 Slack 来的还是手动派的
    const story = storyOf(t)
    const c = story ? { key: `story:${story}`, label: storyTitle(story)! } : conversationOf(t)
    let th = day.threads.find((x) => x.key === c.key)
    if (!th) {
      th = { key: c.key, label: c.label, tasks: [] }
      day.threads.push(th)
    }
    th.tasks.push(t)
  }
  return days
}

/** 一条任务在回溯里怎么读：做完的看结论，没做完的看原话 */
const headline = (t: Task) => t.summary ?? t.error ?? promptTitle(t.prompt)

const TONE: Record<string, string> = { failed: 'text-destructive', cancelled: 'text-muted-foreground', waiting_decision: 'text-warning-text', waiting_reply: 'text-sky-600', waiting_you: 'text-warning-text', running: 'text-primary', queued: 'text-primary' }

function TaskLine(props: { t: () => Task; onOpen: () => void }) {
  return (
    <Button testID={`history-task-${props.t().id}`} onPress={() => {
      props.onOpen()
      go({ name: 'task', id: props.t().id })
    }} class="flex-row items-start gap-3 px-4 py-2 pl-10 active:bg-muted">
      <Text class="w-12 text-xs text-muted-foreground">{formatClock(props.t().createdAt)}</Text>
      <Text class="flex-1 text-sm text-card-foreground line-clamp-2">{headline(props.t())}</Text>
      <If when={props.t().workspace}>{(w) => <Text class="max-w-60 text-xs text-muted-foreground line-clamp-1">{workspaceLabel(w())}</Text>}</If>
      <If when={props.t().status !== 'done'}>
        <Text class={`text-xs ${TONE[props.t().status] ?? 'text-muted-foreground'}`}>{taskStatusText(props.t())}</Text>
      </If>
    </Button>
  )
}

function ThreadBlock(props: { th: () => Thread; dayKey: string; expanded: boolean; onToggle: () => void; onOpen: () => void }) {
  const latest = () => props.th().tasks[0]
  return (
    <View class="border-b border-border">
      <Button testID={`thread-${props.dayKey}-${props.th().key}`} onPress={props.onToggle} class="flex-row items-center gap-3 px-4 py-2.5 active:bg-muted">
        <Disclosure open={props.expanded} />
        <Text class="w-44 text-sm font-medium text-card-foreground line-clamp-1">{props.th().label}</Text>
        <Text class="flex-1 text-sm text-muted-foreground line-clamp-1">{props.expanded ? '' : headline(latest())}</Text>
        <Text class="text-xs text-muted-foreground">{props.th().tasks.length > 1 ? `${props.th().tasks.length} 条 · ${formatClock(latest().createdAt)}` : formatClock(latest().createdAt)}</Text>
      </Button>
      <If when={props.expanded}>
        <View class="pb-1">
          <Each of={props.th().tasks} key={(t) => t.id}>
            {(t) => <TaskLine t={t} onOpen={props.onOpen} />}
          </Each>
        </View>
      </If>
    </View>
  )
}

type Mode = 'tasks' | 'activity'

const MODES: { key: Mode; label: string }[] = [
  { key: 'tasks', label: '按会话' },
  { key: 'activity', label: '原始流水' },
]

/** 上次看的是哪个页签：进详情再返回，页面会重新挂载，记在模块里才留得住 */
const mode = signal<Mode>('tasks')

/**
 * 回溯：以前的事都在这里，按天、按会话归拢，默认收起，要看再点开；顶部可搜人名、原话、结论。
 * 「原始流水」是会话和任务的派活、完成、失败这些节点的明细，排查时才用。
 */
export function HistoryView() {
  const input = signal('')
  const q = signal('')
  const list = signal<Task[]>([])
  const loading = signal(false)
  const more = signal(false)
  const error = signal<string | null>(null)
  /** 展开的会话：`${dayKey}|${threadKey}` */
  const open = signal<Set<string>>(new Set())
  let seq = 0

  const fetchPage = async (reset: boolean) => {
    const my = ++seq
    loading.set(true)
    error.set(null)
    try {
      const before = reset ? undefined : list().at(-1)?.createdAt
      const page = await getApi().searchTasks(q(), before)
      if (my !== seq) return
      list.set(reset ? page : [...list(), ...page.filter((t) => !list().some((x) => x.id === t.id))])
      more.set(page.length >= HISTORY_PAGE)
    } catch (e) {
      if (my === seq) error.set(errText(e))
    } finally {
      if (my === seq) loading.set(false)
    }
  }

  // 输入停 300ms 再搜
  let timer: ReturnType<typeof setTimeout> | undefined
  const recorder = createSearchRecorder()
  cleanup(() => {
    clearTimeout(timer)
    recorder.stop()
  })
  const onInput = (v: string) => {
    input.set(v)
    recorder.typing(v)
    clearTimeout(timer)
    timer = setTimeout(() => q.set(v.trim()), 300)
  }
  /** 按回车、点最近搜索：不等停顿，立刻搜 */
  const searchNow = (v: string) => {
    recorder.stop()
    clearTimeout(timer)
    input.set(v)
    rememberSearch(v)
    q.set(v.trim())
  }
  effect(() => {
    q()
    untracked(() => {
      open.set(new Set())
      void fetchPage(true)
    })
  })

  // 推送来的任务状态变化（比如刚做完）就地更新，不重拉
  const merged = computed(() => {
    const live = liveTasks()
    return list().map((t) => live.get(t.id) ?? t)
  })
  const days = computed(() => groupTasks(merged()))
  /** 搜索时把命中的会话全部展开 */
  const isOpen = (day: string, th: string) => q() !== '' || open().has(`${day}|${th}`)
  const toggle = (day: string, th: string) =>
    open.update((s) => {
      const k = `${day}|${th}`
      const next = new Set(s)
      if (next.has(k)) next.delete(k)
      else next.add(k)
      return next
    })

  return (
    <View class="flex-1">
      <Toolbar title="任务历史">
        <Input
          testID="history-search"
          value={input()}
          onChange={({ value }) => onInput(value)}
          onSubmit={() => searchNow(input())}
          placeholder={mode() === 'tasks' ? '搜人名、原话、结论…' : '在最近的流水里找…'}
          class="w-64 rounded-md border border-input bg-background px-2.5 py-1 text-sm text-foreground"
        />
        <Segmented testID="history-mode-" options={MODES} value={mode()} onChange={(m) => mode.set(m)} />
      </Toolbar>
      <If when={!input().trim() && recentSearches().length > 0}>
        <View testID="history-recent" class={`flex-row flex-wrap items-center gap-2 pt-3 ${mode() === 'activity' ? 'px-5 pb-3' : 'px-6'}`}>
          <Text class="text-xs text-muted-foreground">最近搜索</Text>
          <Each of={[...recentSearches()]} key={(s) => s}>
            {(s) => (
              <Button testID={`history-recent-${s()}`} onPress={() => searchNow(s())} class="max-w-60 rounded-md border border-border px-2 py-0.5 active:bg-muted">
                <Text class="text-xs text-foreground line-clamp-1">{s()}</Text>
              </Button>
            )}
          </Each>
        </View>
      </If>
      <If when={mode() === 'activity'}>
        <ActivityView q={input()} />
      </If>
      <If when={mode() === 'tasks'}>
        <Scroll class="flex-1">
          <View class="gap-6 px-5 py-4">
            <If when={error()}>{(e) => <Text class="px-1 text-xs text-destructive">{`加载失败：${e()}`}</Text>}</If>
            <If when={days().length > 0} else={<Text class="px-1 text-sm text-muted-foreground">{loading() ? '加载中…' : q() ? `没有找到和「${q()}」有关的事。` : '还没有任何记录。'}</Text>}>
              <Each of={days()} key={(d) => d.key}>
                {(d) => (
                  <View class="gap-1">
                    <Text class="px-1 pb-1 text-xs font-semibold text-muted-foreground">{d().label}</Text>
                    <ListCard>
                      <Each of={d().threads} key={(th) => th.key}>
                        {(th) => <ThreadBlock th={th} dayKey={d().key} expanded={isOpen(d().key, th().key)} onToggle={() => toggle(d().key, th().key)} onOpen={() => rememberSearch(input())} />}
                      </Each>
                    </ListCard>
                  </View>
                )}
              </Each>
              <If when={more()}>
                <ActionButton testID="history-more" disabled={loading()} onPress={() => fetchPage(false)} class="self-center px-3 py-1.5 active:opacity-60 disabled:opacity-40">
                  <Text class="text-xs text-primary">{loading() ? '加载中…' : '更早的'}</Text>
                </ActionButton>
              </If>
            </If>
          </View>
        </Scroll>
      </If>
    </View>
  )
}
