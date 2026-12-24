import type { JSX } from 'nsh'
import { Text, View, cleanup, createMotion } from 'nsh'
import { Checkbox, Tooltip } from 'nsh/base'
import { Icon } from './Icon'
import type { TaskStatus } from '../../../protocol/src/index'
import { ListCard } from './Chrome'

// 今日 TODO、Meegle 需求两页共用的行内小件

/** 一个分区：圆点颜色 + 标题 + 数量，让日程 / 待决定 / 待办一眼分得开；说明收进 ⓘ，悬停才看 */
export function Section(props: { title: string; count: number; hint?: string; dot?: string; testID?: string; children: JSX.Element }) {
  return (
    <If when={props.count > 0}>
      <View testID={props.testID} class="gap-2">
        <View class="flex-row items-center gap-2 px-1">
          <If when={props.dot}>{(d) => <View class={`h-2 w-2 rounded-full ${d()}`} />}</If>
          <Text class="text-sm font-semibold text-foreground">{props.title}</Text>
          <View class="rounded-full bg-muted px-1.5 py-0.5">
            <Text class="text-[11px] font-semibold leading-none text-muted-foreground">{String(props.count)}</Text>
          </View>
          <If when={props.hint}>
            {(h) => (
              <View
                testID={props.testID ? `${props.testID}-hint` : undefined}
                accessibilityLabel={h()}
                focusable
                tooltip={
                  <Tooltip class="max-w-80 rounded-md border border-border bg-popover px-2 py-1 shadow-md">
                    <Text class="text-xs text-popover-foreground">{h()}</Text>
                  </Tooltip>
                }
                class="h-4 w-4 items-center justify-center"
              >
                <Icon name="info" size={13} color="muted-foreground" strokeWidth={2} />
              </View>
            )}
          </If>
        </View>
        <ListCard>{props.children}</ListCard>
      </View>
    </If>
  )
}

/** 行首的「谁」：固定宽度一列，和日程的时间列对齐 */
export function WhoCell(props: { text: string }) {
  return <Text class="w-24 shrink-0 text-xs text-muted-foreground line-clamp-1">{props.text}</Text>
}

/** 派出去的活做到哪了 */
export type WorkKind = 'idle' | 'working' | 'waiting' | 'done' | 'failed' | 'cancelled'

/** 勾选框：方框 + 勾，半选时一道横线 */
export function Tick(props: { testID: string; checked: boolean; indeterminate?: boolean; label: string; onChange: (v: boolean) => void }) {
  return (
    <Checkbox
      testID={props.testID}
      checked={props.checked}
      indeterminate={props.indeterminate}
      accessibilityLabel={props.label}
      hitSlop={6}
      onChange={(e) => props.onChange(e.checked)}
      indicatorClass="h-4 w-4 items-center justify-center rounded border border-input bg-background checked:border-primary checked:bg-primary indeterminate:border-primary indeterminate:bg-primary"
      indicator={
        <Text class="text-[10px] font-bold leading-none text-primary-foreground">{props.indeterminate ? '–' : props.checked ? '✓' : ''}</Text>
      }
    />
  )
}

/** 待办的执行状态：没让它做过 / 在做 / 等你决定 / 做完待你确认 / 失败 / 取消 */
export function workState(w: { status: TaskStatus } | null): { kind: WorkKind; text: string } {
  if (!w) return { kind: 'idle', text: '未开始' }
  if (w.status === 'queued' || w.status === 'running') return { kind: 'working', text: '它在做…' }
  if (w.status === 'waiting_decision') return { kind: 'waiting', text: '等你决定' }
  if (w.status === 'waiting_you') return { kind: 'waiting', text: '等你跟进' }
  if (w.status === 'waiting_reply') return { kind: 'idle', text: '等别人回复' }
  if (w.status === 'done') return { kind: 'done', text: '已做完，待你确认' }
  return w.status === 'cancelled' ? { kind: 'cancelled', text: '已取消' } : { kind: 'failed', text: '执行失败' }
}

/** 转圈：在做的时候一直转；class 换尺寸和颜色 */
export function Spinner(props: { class?: string; testID?: string } = {}) {
  const m = createMotion()
  void m.play('spin', { duration: 900 })
  cleanup(() => m.stop())
  return <View testID={props.testID} style={m.style} class={`rounded-full ${props.class ?? 'h-3.5 w-3.5 border-2 border-primary/20 border-t-primary'}`} />
}

/** 圆形徽标里放一个符号：✓ / ! / × / – */
function Badge(props: { glyph: string; class: string }) {
  return (
    <View class={`h-4 w-4 items-center justify-center rounded-full ${props.class}`}>
      <Text class="text-[10px] font-bold leading-none text-white">{props.glyph}</Text>
    </View>
  )
}

const BADGE: Partial<Record<WorkKind, { glyph: string; class: string }>> = {
  done: { glyph: '✓', class: 'bg-success' },
  waiting: { glyph: '!', class: 'bg-warning' },
  failed: { glyph: '×', class: 'bg-destructive' },
  cancelled: { glyph: '–', class: 'bg-muted-foreground' },
}

/** 待办行右侧的状态图标；悬停显示文字说明 */
export function WorkIcon(props: { work: () => { status: TaskStatus } | null; testID: string }) {
  const st = () => workState(props.work())
  return (
    <View
      testID={props.testID}
      accessibilityLabel={st().text}
      tooltip={<Tooltip class="rounded-md border border-border bg-popover px-2 py-1 shadow-md"><Text class="text-xs text-popover-foreground">{st().text}</Text></Tooltip>}
      class="h-5 w-5 shrink-0 items-center justify-center"
    >
      <If
        when={st().kind === 'working'}
        else={
          <If when={BADGE[st().kind]} else={<View class="h-3.5 w-3.5 rounded-full border-[1.5px] border-muted-foreground/40" />}>
            {(b) => <Badge glyph={b().glyph} class={b().class} />}
          </If>
        }
      >
        <Spinner />
      </If>
    </View>
  )
}
