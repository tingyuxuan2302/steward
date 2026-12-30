import { View, cleanup, createMotion } from 'nsh'

/** 转圈：在做的时候一直转；class 换尺寸和颜色 */
export function Spinner(props: { class?: string; testID?: string } = {}) {
  const m = createMotion()
  void m.play('spin', { duration: 900 })
  cleanup(() => m.stop())
  return <View testID={props.testID} style={m.style} class={`rounded-full ${props.class ?? 'h-3.5 w-3.5 border-2 border-primary/20 border-t-primary'}`} />
}
