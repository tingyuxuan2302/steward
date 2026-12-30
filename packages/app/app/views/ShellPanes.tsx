import { Text, View, computed, effect, signal } from 'nsh'
import { Button, Tab, Tooltip } from 'nsh/base'
import type { TerminalSession } from '../../../protocol/src/index'
import { getApi } from '../boot'
import { ActionButton } from './ActionButton'
import { dropTerminalSession, upsertTerminalSessions } from '../store'
import { forgetTerminal } from '../terminal-cache'
import { Icon } from './Icon'
import { TerminalPane } from './TerminalPane'

/** 程序自己设的标题（shell 的提示符、正在跑的命令），比默认的目录名准 */
const titles = signal<Map<string, string>>(new Map())
export const shellTitle = (s: TerminalSession) => titles().get(s.id) || s.title

/** 刚开的终端：面板挂上时拿焦点，只生效一次 */
const fresh = new Set<string>()
export const markFreshShell = (id: string) => void fresh.add(id)

const errText = (e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e)
  // 客户端比 agentd 新：接口还不存在
  return msg === 'not found' ? 'agentd 版本太旧，没有这个接口，重启 agentd 后再试' : msg
}

/** 开一个 shell，返回它的 id；开不了抛出能直接给人看的话 */
export async function openShell(o: { taskId: string | null; cwd?: string | null }): Promise<string> {
  try {
    const s = await getApi().openTerminal(o)
    markFreshShell(s.id)
    upsertTerminalSessions([s])
    return s.id
  } catch (e) {
    throw new Error(`开终端失败：${errText(e)}`)
  }
}

/** 结束 shell 并移除它的页签 */
export async function removeShell(id: string): Promise<void> {
  try {
    await getApi().removeTerminal(id)
    dropTerminalSession(id)
    forgetTerminal(id)
  } catch (e) {
    throw new Error(`关闭失败：${errText(e)}`)
  }
}

/** 一个终端页签，worktree 页和终端页共用；× 结束它并移除页签 */
export function ShellTab(props: {
  s: () => TerminalSession
  active: boolean
  /** testID = 前缀 + 会话 id */
  testID: string
  closeTestID: string
  onSelect: () => void
  onClose: () => Promise<void>
}) {
  const closing = signal(false)
  const close = async () => {
    closing.set(true)
    try {
      await props.onClose()
    } finally {
      closing.set(false)
    }
  }
  return (
    <View class={`group flex-row items-center rounded-md ${props.active ? 'bg-control' : 'hover:bg-muted'}`}>
      <Tab
        testID={`${props.testID}${props.s().id}`}
        accessibilityLabel={`终端 ${shellTitle(props.s())}`}
        selected={props.active}
        onPress={() => props.onSelect()}
        class="max-w-56 flex-row items-center gap-1.5 py-1.5 pl-3 pr-1"
      >
        <Icon name="terminal" size={12} strokeWidth={2.5} color={props.s().alive ? 'foreground' : 'muted-foreground'} />
        <Text class={`max-w-48 text-xs line-clamp-1 ${props.active ? 'font-semibold text-foreground' : 'text-muted-foreground'}`}>{shellTitle(props.s())}</Text>
      </Tab>
      <View class="w-6 items-center pr-1">
        <ActionButton icon
          testID={`${props.closeTestID}${props.s().id}`}
          accessibilityLabel="关掉这个终端"
          onPress={close}
          tooltip={
            <Tooltip class="rounded-md border border-border bg-popover px-2 py-1 shadow-md">
              <Text class="text-xs text-popover-foreground">关掉这个终端，里面在跑的会一起结束</Text>
            </Tooltip>
          }
          class={`h-5 w-5 items-center justify-center rounded hover:bg-muted ${props.active || closing() ? '' : 'hidden group-hover:flex'}`}
        >
          <Icon name="x" size={11} strokeWidth={2.5} />
        </ActionButton>
      </View>
    </View>
  )
}

/** shell 的画面：看过的一直挂着、只把不看的藏起来，切回来是原样，不重建不重放 */
export function ShellPanes(props: { sessions: () => TerminalSession[]; current: () => string | null }) {
  const visited = signal<string[]>([])
  effect(() => {
    const id = props.current()
    if (id && !visited().includes(id)) visited.update((v) => [...v, id])
  })
  const mounted = computed(() => {
    const seen = visited()
    return props.sessions().filter((s) => seen.includes(s.id))
  })
  return (
    <Each of={mounted()} key={(s) => s.id}>
      {(s) => {
        const focus = fresh.delete(s().id)
        return (
          <View class={`flex-1 ${props.current() === s().id ? '' : 'hidden'}`}>
            <TerminalPane id={s().id} kind="shell" running={() => false} autoFocus={focus} onTitle={(t) => titles.update((m) => new Map(m).set(s().id, t))} />
          </View>
        )
      }}
    </Each>
  )
}
