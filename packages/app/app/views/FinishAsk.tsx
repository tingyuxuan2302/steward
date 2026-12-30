import { Scroll, Text, View, keymap } from 'nsh'
import { Button, Dialog } from 'nsh/base'
import { answerFinish, finishAsk, type FinishAsk as Ask } from '../finishThing'
import { go } from '../nav'
import { Icon } from './Icon'

function Body(props: { ask: () => Ask }) {
  // 对话在跑时也占着 Esc（打断）：弹窗开着时要先轮到关弹窗
  keymap.bind('escape', () => answerFinish(false), { when: 'always', overFocused: true })
  const open = (id: string) => {
    answerFinish(false)
    go({ name: 'task', id })
  }
  return (
    <>
      <View class="gap-1">
        <Text class="text-sm font-semibold text-foreground">确认完成？</Text>
        <Text testID="finish-ask-what" class="text-sm text-foreground">
          {props.ask().what}
        </Text>
      </View>
      <If when={props.ask().left.length > 0}>
        <View class="gap-1.5">
          <Text class="text-xs text-muted-foreground">{`还有 ${props.ask().left.length} 项没了结，会一起收掉：`}</Text>
          <Scroll class="max-h-72 rounded-md border border-border">
            <Each of={props.ask().left} key={(l) => l.id}>
              {(l) => (
                <Button
                  testID={`finish-ask-item-${l().id}`}
                  disabled={!l().taskId}
                  onPress={() => open(l().taskId!)}
                  class={`flex-row items-center gap-3 px-3 py-2 active:bg-muted ${l().id === props.ask().left[0].id ? '' : 'border-t border-border'}`}
                >
                  <Text class="flex-1 text-sm text-foreground">{l().text}</Text>
                  <If when={l().taskId}>
                    <View class="shrink-0 flex-row items-center gap-0.5">
                      <Text class="text-xs text-primary">去对话</Text>
                      <Icon name="chevron-right" size={12} color="primary" />
                    </View>
                  </If>
                </Button>
              )}
            </Each>
          </Scroll>
        </View>
      </If>
      <View class="flex-row justify-end gap-2">
        <Button testID="finish-ask-cancel" onPress={() => answerFinish(false)} class="rounded-md bg-control px-3 py-1.5 active:opacity-70">
          <Text class="text-sm text-foreground">取消</Text>
        </Button>
        <Button testID="finish-ask-ok" onPress={() => answerFinish(true)} class="rounded-md bg-primary px-3 py-1.5 active:opacity-70">
          <Text class="text-sm text-primary-foreground">确认完成</Text>
        </Button>
      </View>
    </>
  )
}

/** 「确认完成」的二次确认：没了结的逐条列出，点一条直接去它的对话。系统弹窗放不了可点的行，长文字还会截断，所以自己画 */
export function FinishAsk() {
  return (
    <Dialog
      testID="finish-ask"
      open={!!finishAsk()}
      role="alertdialog"
      animation="fade"
      accessibilityLabel="确认完成？"
      closeOnEscape
      closeOnBackdropPress
      onOpenChange={(e) => !e.open && answerFinish(false)}
      backdropTestID="finish-ask-backdrop"
      backdropClass="bg-black/30"
      class="m-auto w-[460px] max-w-[90%] gap-4 rounded-xl border border-border bg-popover p-4 shadow-xl"
    >
      <If when={finishAsk()}>{(a) => <Body ask={a} />}</If>
    </Dialog>
  )
}
