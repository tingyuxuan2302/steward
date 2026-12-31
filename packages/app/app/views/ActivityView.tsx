import { List, Text, View, computed, openUrl } from 'nsh'
import { Button } from 'nsh/base'
import type { ActivityItem } from '../../../protocol/src/index'
import { dayKey, dayLabel, formatClock } from '../format'
import { go } from '../nav'
import { rememberSearch } from '../recentSearches'
import { activity } from '../store'
import { matches } from './GlobalSearch'
import { Icon } from './Icon'

const TONE: Record<string, string> = {
  task_failed: 'text-destructive',
  task_done: 'text-foreground',
  task_waiting: 'text-sky-600',
  task_waiting_you: 'text-warning-text',
}

const MARK: Record<string, string> = {
  task_created: '派活',
  task_done: '完成',
  task_waiting: '等回复',
  task_waiting_you: '待跟进',
  task_failed: '失败',
  task_cancelled: '取消',
}

/** 流水只列会话和任务本身的进展；待办、决定、拦截、工具动作、总开关都不列 */
const isTaskEvent = (a: ActivityItem) => a.kind in MARK

function Row(props: { item: () => ActivityItem; onOpen: () => void }) {
  return (
    <Button
      testID={`activity-${props.item().id}`}
      onPress={() => {
        const id = props.item().taskId
        if (!id) return
        props.onOpen()
        go({ name: 'task', id })
      }}
      class="flex-row items-start gap-3 border-b border-border px-5 py-2.5 active:bg-muted"
    >
      <Text class="w-12 text-xs text-muted-foreground">{formatClock(props.item().at)}</Text>
      <Text class={`w-10 text-xs ${TONE[props.item().kind] ?? 'text-muted-foreground'}`}>{MARK[props.item().kind] ?? ''}</Text>
      <Text class={`flex-1 text-sm line-clamp-2 ${TONE[props.item().kind] ?? "text-foreground"}`}>
        {props.item().text}
      </Text>
      <If when={props.item().link}>
        {(link) => (
          <Button onPress={() => void openUrl(link())} class="px-1 active:opacity-60">
            <Icon name="arrow-up-right" size={13} color="muted-foreground" />
          </Button>
        )}
      </If>
    </Button>
  )
}

type Entry = { kind: 'day'; key: string; label: string } | { kind: 'item'; key: string; item: ActivityItem }

/** 原始流水：按天分段，只有会话和任务的进展。回溯页里的次级视图，平时不摆在面前。 */
export function ActivityView(props: { q: string }) {
  const entries = computed(() => {
    const q = props.q.trim()
    const out: Entry[] = []
    let day = ''
    for (const a of activity()) {
      if (!isTaskEvent(a) || !matches(q, a.text)) continue
      const k = dayKey(a.at)
      if (k !== day) {
        day = k
        out.push({ kind: 'day', key: `d:${k}`, label: dayLabel(a.at) })
      }
      out.push({ kind: 'item', key: String(a.id), item: a })
    }
    return out
  })
  return (
    <View class="flex-1">
      <If when={entries().length > 0} else={<Text class="p-6 text-sm text-muted-foreground">{props.q.trim() ? '最近的流水里没有匹配的记录。' : '还没有任何活动。'}</Text>}>
        <List each={entries()} keyExtractor={(e) => e.key} estimatedItemSize={44} class="flex-1">
          {(e) => (
            <If when={e().kind === 'item' ? (e() as { item: ActivityItem }).item : null} else={<Text class="bg-muted/40 px-5 py-1.5 text-xs font-semibold text-muted-foreground">{(e() as { label: string }).label}</Text>}>
              {(item) => <Row item={item} onOpen={() => rememberSearch(props.q)} />}
            </If>
          )}
        </List>
      </If>
    </View>
  )
}
