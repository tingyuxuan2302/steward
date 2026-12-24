import { Text, View, signal } from 'nsh'
import { Input } from 'nsh/base'
import { createAttachments, withAttachments } from '../attachments'
import { getApi } from '../boot'
import { go, markFreshTask } from '../nav'
import { createSubmitKey } from '../submitKey'
import { AttachmentList, DropZone } from './AttachmentBar'
import { createWorktreeChoice, refreshWorktrees } from './WorktreePicker'
import { SendButton } from './Chrome'

// 今日页顶上的框和全局「新任务」弹窗共用一份草稿：关掉弹窗、切走页面，写了一半的话和附件都还在
const draft = signal('')
const sending = signal(false)
const error = signal<string | null>(null)
const files = createAttachments()
const key = createSubmitKey()
// 不在这里选 worktree：按你写的内容里的需求号自动找，认不出就不指定；要指定就去待办 / 决定卡片旁边选
const where = createWorktreeChoice({ hint: () => draft() })

const canSend = () => (!!draft().trim() || files.items().length > 0) && !sending() && !files.busy() && where.ready()

const submit = async (onSent?: () => void) => {
  if (!canSend()) return
  const prompt = withAttachments(draft(), files.items())
  sending.set(true)
  error.set(null)
  try {
    const req = where.request()
    const task = await getApi().createTask(prompt, req, null, key.for(JSON.stringify([prompt, req])))
    key.reset()
    draft.set('')
    files.clear()
    where.reset()
    void refreshWorktrees()
    onSent?.()
    markFreshTask(task.id)
    go({ name: 'task', id: task.id })
  } catch (e) {
    error.set(e instanceof Error ? e.message : String(e))
  } finally {
    sending.set(false)
  }
}

export function Composer(props: { testID?: string; sendTestID?: string; class?: string; autoFocus?: boolean; onSent?: () => void }) {
  const id = props.testID ?? 'composer'
  void refreshWorktrees()
  return (
    <DropZone a={files} class={props.class ?? 'px-5 pt-4 gap-2'}>
      <View class="flex-row items-center gap-2">
        <Input
          testID={id}
          autoFocus={props.autoFocus}
          value={draft()}
          onChange={({ value }) => draft.set(value)}
          onSubmit={() => void submit(props.onSent)}
          onPaste={(e) => void files.paste(e)}
          placeholder="跟它说点什么 / 派个活…"
          class="flex-1 rounded-lg border border-input bg-background px-3 py-2 text-sm text-foreground"
        />
        <SendButton testID={props.sendTestID ?? 'send'} disabled={!canSend()} busy={sending()} onPress={() => void submit(props.onSent)} />
      </View>
      <AttachmentList a={files} testID={`${id}-files`} />
      <If when={error()}>{(msg) => <Text class="text-xs text-destructive">派活失败：{msg()}</Text>}</If>
    </DropZone>
  )
}
