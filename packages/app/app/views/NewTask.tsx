import { Text, effect, keymap, signal, untracked } from 'nsh'
import { Dialog } from 'nsh/base'
import { Composer } from './Composer'
import { searchOpen } from './GlobalSearch'

/** 全局「新任务」（⌘N 或侧边栏入口）：在哪个页面都能派活，和今日页顶上的框是同一份草稿 */
export const newTaskOpen = signal(false)
export const NEW_TASK_KEY = 'mod+n'

const close = () => newTaskOpen.set(false)

function NewTaskBody() {
  // 对话在跑时也占着 Esc（打断）：弹窗开着时要先轮到关弹窗
  keymap.bind('escape', close, { when: 'always', overFocused: true })
  return (
    <>
      <Text class="text-sm font-semibold text-foreground">新任务</Text>
      <Composer testID="new-task-input" sendTestID="new-task-send" class="gap-2 rounded-lg" autoFocus onSent={close} />
    </>
  )
}

export function NewTask() {
  keymap.bind(
    NEW_TASK_KEY,
    () => {
      const next = !untracked(newTaskOpen)
      if (next) searchOpen.set(false)
      newTaskOpen.set(next)
    },
    { when: 'always' },
  )
  // 和全局搜索同时只开一个
  effect(() => {
    if (searchOpen()) close()
  })
  return (
    <Dialog
      testID="new-task"
      open={newTaskOpen()}
      animation="fade"
      accessibilityLabel="新任务"
      closeOnEscape
      closeOnBackdropPress
      onOpenChange={(e) => newTaskOpen.set(e.open)}
      backdropTestID="new-task-backdrop"
      backdropClass="bg-black/30"
      class="mx-auto mt-24 w-[640px] max-w-[90%] gap-3 rounded-xl border border-border bg-popover p-4 shadow-xl"
    >
      <If when={newTaskOpen()}>
        <NewTaskBody />
      </If>
    </Dialog>
  )
}
