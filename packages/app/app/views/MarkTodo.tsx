import { Text, View, signal } from 'nsh'
import { Button, Input } from 'nsh/base'
import { getApi } from '../boot'
import { upsertTodo } from '../store'
import { ActionButton } from './ActionButton'
import { RemindPicker } from './RemindPicker'

/** 待办内容的长度上限，和 agentd 一致 */
const TITLE_MAX = 500

/** 把正在看的对话标记成待办：内容默认是这件事的标题，备注、提醒时间可填；记下后挂在这条对话上，今日页能点回来 */
export function MarkTodo(props: { taskId: string; title: string; onCancel: () => void; onDone: (remindAt: string | null) => void }) {
  const title = signal(props.title.slice(0, TITLE_MAX))
  const note = signal('')
  /** 本机时间 YYYY-MM-DDTHH:mm；不选就不提醒，直接列进今日页 */
  const remindAt = signal<string | null>(null)
  const saving = signal(false)
  const error = signal<string | null>(null)
  const save = async () => {
    if (saving() || !title().trim()) return
    saving.set(true)
    error.set(null)
    try {
      const at = remindAt()
      const t = await getApi().createTodo({
        title: title().trim(),
        detail: note().trim() || null,
        taskId: props.taskId,
        remindAt: at ? new Date(at).toISOString() : null,
      })
      upsertTodo(t)
      props.onDone(t.remindAt ?? null)
    } catch (e) {
      error.set(`标记失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      saving.set(false)
    }
  }
  return (
    <View testID="mark-todo-form" class="gap-2 rounded-md border border-border px-3 py-2">
      <Input
        testID="mark-todo-title"
        value={title()}
        onChange={({ value }) => title.set(value)}
        onSubmit={() => void save()}
        placeholder="待办内容"
        class="rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
      />
      <Input
        testID="mark-todo-note"
        autoFocus
        multiline
        submitBehavior="submit"
        value={note()}
        onChange={({ value }) => note.set(value)}
        onSubmit={() => void save()}
        placeholder="备注（可选） · 回车保存，Shift+回车换行"
        class="max-h-40 min-h-16 rounded-md border border-input bg-background px-3 py-1.5 text-sm text-foreground"
      />
      <View class="flex-row items-center gap-2">
        <Text class="text-xs text-muted-foreground">定时提醒</Text>
        <RemindPicker value={remindAt()} onChange={(v) => remindAt.set(v)} testID="mark-todo-remind-at" disabled={saving()} placeholder="不提醒" />
        <If when={remindAt()}>
          <Button testID="mark-todo-remind-clear" disabled={saving()} onPress={() => remindAt.set(null)} class="rounded-md px-2 py-1.5 active:bg-muted disabled:opacity-40">
            <Text class="text-sm text-muted-foreground">取消提醒</Text>
          </Button>
        </If>
      </View>
      <If when={error()}>{(e) => <Text testID="mark-todo-error" class="text-xs text-destructive">{e()}</Text>}</If>
      <View class="flex-row items-center gap-2">
        <ActionButton testID="mark-todo-save" loading={saving()} disabled={!title().trim()} onPress={save} class="rounded-md bg-primary px-3 py-1.5 active:opacity-70 disabled:opacity-40">
          <Text class="text-sm text-primary-foreground">加入待办</Text>
        </ActionButton>
        <Button testID="mark-todo-cancel" disabled={saving()} onPress={props.onCancel} class="rounded-md px-3 py-1.5 active:bg-muted disabled:opacity-40">
          <Text class="text-sm text-muted-foreground">取消</Text>
        </Button>
      </View>
    </View>
  )
}
