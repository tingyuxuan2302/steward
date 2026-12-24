import { Storage, signal, windowSize } from 'nsh'

/** 一栏可拖宽的侧栏：handle 是拖拽手柄在哪条边上（左栏在右边框、右栏在左边框），决定往哪边拖是变宽 */
function createPane(o: { key: string; initial: number; min: number; max: number; handle: 'left' | 'right' }) {
  const width = signal(o.initial)
  /** 正在拖分隔线：根节点据此跟随鼠标改宽度 */
  const dragging = signal(false)
  /** 按下手柄那一刻的宽度和鼠标横坐标：拖动中、松手时都以它为起点算，避免抓手位置偏离边框导致跳变 */
  let start = { width: o.initial, x: 0 }

  const set = (w: number) => width.set(Math.round(Math.min(o.max, Math.max(o.min, w))))
  const moveBy = (dx: number) => set(start.width + (o.handle === 'right' ? dx : -dx))
  /** 拖完 / 双击复位后记住，下次启动沿用 */
  const save = () => void Storage.setItem(o.key, String(width())).catch(() => {})

  return {
    width,
    dragging,
    begin(pageX: number) {
      start = { width: width(), x: pageX }
      dragging.set(true)
    },
    /** 拖动中跟随鼠标 */
    follow: (pageX: number) => moveBy(pageX - start.x),
    /** 松手：有拖动位移就按它落定（鼠标移动事件没送到也不会丢），然后保存 */
    end(dx?: number) {
      if (!dragging()) return
      if (dx !== undefined) moveBy(dx)
      dragging.set(false)
      save()
    },
    reset() {
      set(o.initial)
      save()
    },
    async restore() {
      try {
        const v = Number(await Storage.getItem(o.key))
        if (Number.isFinite(v) && v > 0) set(v)
      } catch {
        // 存储不可用时用默认宽度
      }
    },
  }
}

export type Pane = ReturnType<typeof createPane>

export const sidebarPane = createPane({ key: 'sidebar.width', initial: 256, min: 200, max: 480, handle: 'right' })
export const gitPane = createPane({ key: 'gitPanel.width', initial: 300, min: 220, max: 560, handle: 'left' })
export const panes: readonly Pane[] = [sidebarPane, gitPane]

/** 右栏实际画多宽：窗口窄时最多占主区域的 45%，给对话留够地方；拖出来的宽度照样记着 */
export const gitPaneShown = () => Math.min(gitPane.width(), Math.floor((windowSize().width - sidebarPane.width()) * 0.45))

const OPEN_KEY = 'gitPanel.open'
/** 右侧 git 栏展开着没有：所有 worktree 共用，下次启动沿用 */
export const gitPanelOpen = signal(true)
export const setGitPanelOpen = (open: boolean) => {
  gitPanelOpen.set(open)
  void Storage.setItem(OPEN_KEY, open ? '1' : '0').catch(() => {})
}

export async function restorePanes() {
  await Promise.all([
    ...panes.map((p) => p.restore()),
    Storage.getItem(OPEN_KEY)
      .then((v) => {
        if (v !== null && v !== undefined) gitPanelOpen.set(v !== '0')
      })
      .catch(() => {}),
  ])
}
