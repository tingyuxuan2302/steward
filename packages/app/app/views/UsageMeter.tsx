import { Text, View, computed } from 'nsh'
import { formatResetIn } from '../format'
import { clock, state } from '../store'

const tone = (p: number) => (p >= 80 ? 'bg-destructive' : p >= 50 ? 'bg-warning' : 'bg-success')
const textTone = (p: number) => (p >= 80 ? 'text-destructive' : p >= 50 ? 'text-warning-text' : 'text-sidebar-foreground')

/**
 * 侧边栏底部常驻的 Claude 订阅用量：上面一条是 5 小时窗口的进度条 + 距重置；
 * 下面一行是 7 天窗口和按模型单独计的周额度（如 Fable）。拉取出错时数字沿用上次的并标出原因。
 */
export function UsageMeter() {
  const usage = computed(() => state()?.usage ?? null)
  const five = computed(() => usage()?.fiveHour ?? null)
  const detail = computed(() => {
    const u = usage()
    if (!u) return ''
    const now = clock()
    const parts: string[] = []
    if (u.sevenDay) parts.push(`本周 ${u.sevenDay.percent}% ${formatResetIn(u.sevenDay.resetsAt, now)}`.trim())
    for (const m of u.models) parts.push(`${m.name} ${m.percent}%`)
    return parts.join(' · ')
  })
  return (
    <If when={usage()}>
      {(u) => (
        <View testID="usage-meter" class="gap-1 px-2">
          <View class="flex-row items-center gap-2">
            <Text class="text-xs text-orange-500">✳</Text>
            <View class="h-1 flex-1 overflow-hidden rounded-full bg-sidebar-accent">
              <View testID="usage-bar" class={`h-full rounded-full ${tone(five()?.percent ?? 0)}`} style={{ width: `${Math.min(100, five()?.percent ?? 0)}%` }} />
            </View>
            <Text testID="usage-five" class={`text-xs font-medium ${textTone(five()?.percent ?? 0)}`}>
              {five() ? `${five()!.percent}% ${formatResetIn(five()!.resetsAt, clock())}`.trim() : '--'}
            </Text>
          </View>
          <If when={detail()}>
            <Text testID="usage-detail" class={`text-[11px] line-clamp-1 ${textTone(u().sevenDay?.percent ?? 0)}`}>{detail()}</Text>
          </If>
          <If when={u().error}>
            {(e) => <Text testID="usage-error" class="text-[11px] text-muted-foreground line-clamp-2">{`用量没更新：${e()}`}</Text>}
          </If>
        </View>
      )}
    </If>
  )
}
