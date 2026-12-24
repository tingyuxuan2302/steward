import { Canvas, Text, View, token } from 'nsh'
import { Tooltip } from 'nsh/base'
import { contextTone, contextWindowOf, formatTokens } from '../format'

const TONE = {
  normal: { color: 'muted-foreground', text: 'text-muted-foreground' },
  warn: { color: 'warning-text', text: 'text-warning-text font-medium' },
  danger: { color: 'destructive', text: 'text-destructive font-medium' },
} as const

/** 圆环进度：底圈是淡色整圈，前景从 12 点钟方向顺时针画到占比处 */
function Ring(props: { ratio: number; color: string; size: number }) {
  return (
    <Canvas
      testID="context-ring"
      style={{ width: props.size, height: props.size }}
      draw={(cx, s) => {
        const r = Math.min(s.width, s.height) / 2 - 1.5
        const c = { x: s.width / 2, y: s.height / 2 }
        cx.save()
        cx.lineWidth = 2
        cx.lineCap = 'round'
        cx.strokeStyle = token('border')
        cx.beginPath()
        cx.arc(c.x, c.y, r, 0, Math.PI * 2)
        cx.stroke()
        const ratio = Math.min(1, Math.max(0, props.ratio))
        if (ratio > 0) {
          cx.strokeStyle = token(props.color as 'muted-foreground')
          cx.beginPath()
          cx.arc(c.x, c.y, r, -Math.PI / 2, -Math.PI / 2 + ratio * Math.PI * 2)
          cx.stroke()
        }
        cx.restore()
      }}
    />
  )
}

/** 任务头部的上下文用量：圆环 + 已用/总量，悬停看精确数和占比 */
export function ContextMeter(props: { used: number; model: string | null }) {
  const total = () => contextWindowOf(props.model, props.used)
  const ratio = () => props.used / total()
  const tone = () => TONE[contextTone(ratio())]
  return (
    <View
      testID="context-tokens"
      accessibilityLabel={`上下文 ${formatTokens(props.used)}/${formatTokens(total())}`}
      tooltip={
        <Tooltip class="rounded-md border border-border bg-popover px-2 py-1 shadow-md">
          <Text class="text-xs text-popover-foreground">
            {`上下文已用 ${props.used.toLocaleString('en-US')} / ${total().toLocaleString('en-US')} tokens（${(ratio() * 100).toFixed(1)}%）`}
          </Text>
        </Tooltip>
      }
      class="flex-row items-center gap-1.5"
    >
      <Ring ratio={ratio()} color={tone().color} size={14} />
      <Text class={`text-xs ${tone().text}`}>{`${formatTokens(props.used)}/${formatTokens(total())}`}</Text>
    </View>
  )
}
