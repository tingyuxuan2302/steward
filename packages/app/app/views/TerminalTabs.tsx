import { Scroll, Text, View, computed, effect, signal } from 'nsh'
import { Tabs, Tooltip } from 'nsh/base'
import { getApi } from '../boot'
import { ActionButton } from './ActionButton'
import { branches, terminalSessions, upsertTerminalSessions } from '../store'
import { Toolbar } from './Chrome'
import { ShellPanes, ShellTab, markFreshShell, openShell, removeShell } from './ShellPanes'
import { Icon } from './Icon'

/**
 * 终端页：页签放在工具栏里，下面整块都是终端。不挂任务的 shell，在家目录开（worktree 里的终端在它自己的页签栏上，见 WorktreeTabs）。
 * 「+」开一个新 shell，页签上的 × 结束它并移除页签。
 * pick：外面要切到的页签（比如刚替你开好、正在跑登录命令的那个），变了就切过去。
 */
export function TerminalTabs(props: { pick?: () => string | null }) {
  const error = signal<string | null>(null)
  /** 你点过的页签；没点过或它没了就看第一个 */
  const picked = signal<string | null>(null)
  effect(() => {
    const id = props.pick?.()
    if (id) {
      markFreshShell(id)
      picked.set(id)
    }
  })

  effect(() => {
    getApi()
      .terminals(null)
      .then(upsertTerminalSessions)
      .catch(() => {})
  })

  // 空 worktree 里开的也不挂任务，它们在那个 worktree 的页签栏上；worktree 没了才落到这里，免得没处关
  const sessions = computed(() => [...terminalSessions().values()].filter((s) => s.taskId === null && !branches().get(s.cwd)?.exists).sort((a, b) => a.createdAt.localeCompare(b.createdAt)))
  const current = computed(() => {
    const list = sessions()
    return list.find((s) => s.id === picked()) ?? list[0] ?? null
  })

  const add = async () => {
    error.set(null)
    await openShell({ taskId: null })
      .then((id) => picked.set(id))
      .catch((e: Error) => error.set(e.message))
  }
  const remove = async (id: string) => {
    error.set(null)
    await removeShell(id).catch((e: Error) => error.set(e.message))
  }

  const addButton = () => (
    <ActionButton icon
      testID="term-add"
      accessibilityLabel="在家目录里开一个终端"
      onPress={add}
      tooltip={
        <Tooltip class="rounded-md border border-border bg-popover px-2 py-1 shadow-md">
          <Text class="text-xs text-popover-foreground">在家目录里开一个终端，不挂任何任务</Text>
        </Tooltip>
      }
      class="items-center justify-center rounded-md px-2.5 py-1.5 hover:bg-muted active:opacity-70"
    >
      <Icon name="plus" size={14} />
    </ActionButton>
  )

  return (
    <View class="flex-1">
      <If
        when={sessions().length > 0}
        else={
          <Toolbar title="终端">
            <View class="-mr-2">{addButton()}</View>
          </Toolbar>
        }
      >
        <Toolbar>
          <Scroll horizontal class="-mx-2 flex-1">
            <View class="flex-row items-center gap-1">
              <Tabs orientation="horizontal" accessibilityLabel="终端" class="flex-row gap-1">
                <Each of={sessions()} key={(s) => s.id}>
                  {(s) => (
                    <ShellTab
                      s={s}
                      testID="term-tab-"
                      closeTestID="term-remove-"
                      active={current()?.id === s().id}
                      onSelect={() => picked.set(s().id)}
                      onClose={() => remove(s().id)}
                    />
                  )}
                </Each>
              </Tabs>
              {addButton()}
            </View>
          </Scroll>
        </Toolbar>
      </If>
      <If when={error()}>{(e) => <Text class="border-b border-border px-5 py-2 text-xs text-destructive">{e()}</Text>}</If>
      <If when={!current()}>
        <View class="flex-1 items-center justify-center">
          <Text class="text-sm text-muted-foreground">还没有终端：点右上角的「+」在家目录里开一个</Text>
        </View>
      </If>
      <ShellPanes sessions={sessions} current={() => current()?.id ?? null} />
    </View>
  )
}
