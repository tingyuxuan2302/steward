import type { JSX } from 'nsh'
import { View, effect, signal } from 'nsh'
import { Button } from 'nsh/base'
import { Spinner } from './Spinner'

/** 等这么久还没返回才转圈：本机接口多半几十毫秒就回来，一闪而过反而晃眼 */
const SPIN_DELAY_MS = 150

/**
 * 点了要等服务端返回的按钮：onPress 返回的 Promise 没结束前不能再点，按钮里转圈。
 * 只有被点的这颗转；同组其他按钮要一起禁用时，照旧由调用方传 disabled。
 * 请求不是从这颗按钮点出去的（输入框回车），用 loading 告诉它。
 */
export function ActionButton(props: {
  testID: string
  onPress: () => Promise<unknown>
  loading?: boolean
  disabled?: boolean
  /** 只有图标的按钮：转圈顶替图标；不给就转在文字左边 */
  icon?: boolean
  accessibilityLabel?: string
  tooltip?: JSX.Element
  class: string
  children: JSX.Element
}) {
  const pending = signal(false)
  const active = () => pending() || !!props.loading
  const spinning = signal(false)
  effect(() => {
    if (!active()) {
      spinning.set(false)
      return
    }
    const timer = setTimeout(() => spinning.set(true), SPIN_DELAY_MS)
    return () => clearTimeout(timer)
  })
  const press = async () => {
    if (active()) return
    pending.set(true)
    try {
      await props.onPress()
    } finally {
      pending.set(false)
    }
  }
  /** 主色底上用反白的圈，其余跟文字颜色走 */
  const tone = () =>
    props.class.split(/\s+/).includes('bg-primary') ? 'border-primary-foreground/30 border-t-primary-foreground' : 'border-foreground/20 border-t-foreground'
  /** 自己在等的时候也变淡，看得出点不了；但比普通禁用浅一档，不然圈看不清 */
  const cls = () => (active() ? `${props.class.replace('disabled:opacity-40', '')} opacity-60` : props.class)
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel}
      busy={active()}
      disabled={!!props.disabled || active()}
      onPress={() => void press()}
      tooltip={props.tooltip}
      class={cls()}
    >
      <View class="flex-row items-center justify-center gap-1.5">
        {/* 槽位常驻、只换里面：直接在一行里插拔 <If>，nsh 会把整行文字协调丢 */}
        <View class={spinning() ? '' : 'hidden'}>
          <If when={spinning()}>
            <Spinner testID={`${props.testID}-loading`} class={`h-3 w-3 border-2 ${tone()}`} />
          </If>
        </View>
        <View class={props.icon && spinning() ? 'hidden' : ''}>{props.children}</View>
      </View>
    </Button>
  )
}
