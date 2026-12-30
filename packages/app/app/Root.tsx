import { effect, View } from 'nsh'
import { currentWindow } from 'nsh/desktop'
import { TOOLBAR_HEIGHT, Toolbar, WINDOW_CONTROLS } from './views/Chrome'
import { backTo, go, route } from './nav'
import { onNoticePress, setBadge, setMainWindow } from './notify'
import { panes } from './paneWidth'
import { connection } from './store'
import { Composer } from './views/Composer'
import { FinishAsk } from './views/FinishAsk'
import { GlobalSearch } from './views/GlobalSearch'
import { HistoryView } from './views/HistoryView'
import { MeegleView } from './views/MeegleView'
import { NewTask } from './views/NewTask'
import { Offline } from './views/Offline'
import { ReminderCards, reminders } from './views/Reminders'
import { SettingsView } from './views/SettingsView'
import { Sidebar } from './views/Sidebar'
import { TaskDetailView, WorktreePage } from './views/TaskDetailView'
import { TerminalView } from './views/TerminalView'
import { TodayView } from './views/TodayView'

const taskRoute = () => {
  const r = route()
  return r.name === 'task' ? [r.id] : []
}
const worktreeRoute = () => {
  const r = route()
  return r.name === 'worktree' ? [r.path] : []
}

function Main() {
  // NSH 的 Text 默认不可选；主内容区整块开启，界面上的文字可以像网页一样选中复制。
  // 任务页和新对话页右边有能拖宽的 git 栏，selectable 里拖不动，由它们自己只给左边那块开
  const split = () => route().name === 'task' || route().name === 'worktree'
  return (
    <View selectable={!split()} class="flex-1 bg-background">
      <If when={route().name === 'today'}>
        <Toolbar title="今日 TODO" />
        <Composer />
        <TodayView />
      </If>
      <If when={route().name === 'meegle'}>
        <MeegleView />
      </If>
      <If when={route().name === 'history'}>
        <HistoryView />
      </If>
      <If when={route().name === 'terminal'}>
        <TerminalView />
      </If>
      <If when={route().name === 'settings'}>
        <SettingsView />
      </If>
      {/* 按任务 id 做 key：切到别的任务（worktree 页签、侧边栏）时整页重建，对话、日志、页签选择都不会沿用上一个任务的 */}
      <Each of={taskRoute()} key={(id) => id}>
        {(id) => <TaskDetailView id={id()} />}
      </Each>
      {/* 没有对话的 worktree：直接是新对话页，取消回到来处 */}
      <Each of={worktreeRoute()} key={(p) => p}>
        {(p) => <WorktreePage path={p()} onCancel={() => go(backTo())} />}
      </Each>
      <If when={connection() !== 'open'}>
        <Offline />
      </If>
    </View>
  )
}

export function Root() {
  // Dock 角标跟着提醒（等你处理的事）的条数走；点系统通知跳到对应对话
  effect(() => setBadge(reminders().length))
  effect(() => onNoticePress())
  const win = currentWindow()
  setMainWindow(win)
  // 不要系统标题栏：侧边栏和工具栏一直铺到窗口顶，红绿灯嵌在侧边栏里；侧边栏底下垫系统的磨砂材质
  win.set({ titleBar: { style: 'hidden', height: TOOLBAR_HEIGHT, controlsOffset: WINDOW_CONTROLS }, backdrop: 'sidebar' })
  const dragging = () => panes.find((p) => p.dragging())
  // 拖侧边栏 / 右侧 git 栏的分隔线：手柄按下后，鼠标在整个窗口里移动都跟随；松开（或移动时发现键已抬起）就结束并保存
  return (
    <View
      class="flex-row flex-1"
      style={dragging() ? { cursor: 'col-resize' } : undefined}
      onMouseMove={(e) => {
        const p = dragging()
        if (!p) return
        if (e.pressedButton === null) return p.end()
        p.follow(e.pagePosition.x)
      }}
      onMouseUp={() => dragging()?.end()}
    >
      <Sidebar />
      <Main />
      <ReminderCards />
      <GlobalSearch />
      <NewTask />
      <FinishAsk />
    </View>
  )
}
