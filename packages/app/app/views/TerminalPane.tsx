import { type JSX, Text, View, type ViewRef, effect, openUrl, signal } from 'nsh'
import { Button, Terminal, type TerminalRef } from 'nsh/base'
import { getApi } from '../boot'
import { ActionButton } from './ActionButton'
import { acquireTerminal } from '../terminal-cache'
import { ansiFor, createContrastFilter } from '../terminal-contrast'
import { type TerminalLink, createScrollTracker, linkAt } from '../terminal-links'
import { wheelReport } from '../terminal-modes'
import { terminalSurface } from '../theme'
import { Icon } from './Icon'

const FONT_SIZE = 13
const LINE_HEIGHT = 18
/** 等宽字的宽度约为字号的 0.6 倍：只用来估滚轮落在哪一格 */
const CELL_WIDTH = FONT_SIZE * 0.6
/** 画面四周留的空 */
const PAD_X = 12
const PAD_Y = 8
/** 鼠标滚轮一格滚多少（nsh 在 macOS 上的取值） */
const WHEEL_LINE = 10
/** 留多少行历史 */
const SCROLLBACK = 5000
/** 终端自动回给程序的应答（光标位置、设备属性、颜色），不是人敲的 */
const TERM_REPLY = /^\x1b(?:\[[?>\d;$]*[cnRuyt]|[\]P])/
/** 量字宽用的字数：多量几个，摊薄取整误差 */
const RULER = '0'.repeat(50)

/** 嵌在对话里的画面的标题条：左边标题，右边操作和收起 */
export function TerminalBar(props: { onDismiss: () => void; children?: JSX.Element }) {
  return (
    <View class="h-10 flex-row items-center gap-2 border-b border-border px-3">
      <Text class="flex-1 text-sm font-semibold text-foreground">Claude 的画面</Text>
      <View class="flex-row items-center">{props.children}</View>
      <Button testID="chat-screen-close" accessibilityLabel="收起画面" onPress={props.onDismiss} class="h-6 w-6 items-center justify-center rounded-md hover:bg-muted active:bg-muted">
        <Icon name="x" size={12} strokeWidth={2.5} />
      </Button>
    </View>
  )
}

/**
 * 任务的真实终端：claude 在 agentd 的伪终端里跑，这里看输出、直接打字。
 * 终端关了（空闲超时、agentd 重启）就只回放留下的输出。
 */
export function TerminalPane(props: { id: string; kind?: 'claude' | 'shell'; running: () => boolean; onTitle?: (title: string) => void; autoFocus?: boolean; /** 给了就在画面上面放标题条，点 ✕ 调它 */ onDismiss?: () => void }) {
  const isShell = props.kind === 'shell'
  let term: TerminalRef | null = null
  const error = signal<string | null>(null)

  // 连接、原始输出、模式都在缓存里：面板卸载再挂上（切页签、切任务）不重连、不等 agentd 回放
  const { term: session, release } = acquireTerminal(props.id)
  const info = session.info
  const tracker = session.tracker
  /** 当前背景上看不清的前景色，压深或提亮 */
  const contrast = createContrastFilter(terminalSurface)
  let size = { cols: 80, rows: 24 }
  /** 用过的列数：旧输出按当时的列数折行（组件没布局前是 80） */
  const widths = new Set([size.cols])
  /** 触控板一次滚不满一行的零头 */
  let wheelAcc = 0

  // ---- 链接：鼠标停在网址上画下划线，点一下用浏览器打开 ----
  const scroll = createScrollTracker(LINE_HEIGHT)
  /** 组件画字的实际字宽，由藏起来的 RULER 量出 */
  let cellWidth = CELL_WIDTH
  let height = 0
  /** 下划线的位置，相对终端左上角 */
  const underlines = signal<{ x: number; y: number; w: number }[]>([])
  const clearHover = () => {
    if (underlines().length) underlines.set([])
  }
  /** 全部行的文本：输出没变就不重取 */
  let linesCache: Promise<string[]> | null = null
  const lines = () => (linesCache ??= term ? term.text().then((t) => t.split('\n')) : Promise.resolve([]))
  /** 内容变了：行缓存和下划线都作废 */
  const changed = () => {
    linesCache = null
    clearHover()
  }
  const linkUnder = async (p: { x: number; y: number }): Promise<{ link: TerminalLink; offset: number } | null> => {
    const all = await lines()
    const offset = scroll.offset(all.length, height)
    // 历史存满后每来一行就顶掉最早的一行，往回滚着时位置跟着漂，也不认
    if (offset === null || (all.length >= SCROLLBACK && offset !== all.length * LINE_HEIGHT - height)) return null
    const link = linkAt(all, Math.floor((p.y + offset) / LINE_HEIGHT), Math.floor(p.x / cellWidth), widths)
    return link && { link, offset }
  }
  /** 只认最后一次移动的结果 */
  let hoverSeq = 0
  const onMouseMove = (e: { position: { x: number; y: number }; pressedButton: unknown }) => {
    const seq = ++hoverSeq
    if (e.pressedButton) return clearHover()
    void linkUnder(e.position).then((hit) => {
      if (seq !== hoverSeq) return
      if (!hit) return clearHover()
      underlines.set(hit.link.spans.map((s) => ({ x: s.from * cellWidth, y: (s.row + 1) * LINE_HEIGHT - hit.offset - 2, w: (s.to - s.from) * cellWidth })))
    })
  }
  const onMouseLeave = () => {
    hoverSeq++
    clearHover()
  }
  let down: { x: number; y: number } | null = null
  let lastOpen = 0
  let surface: ViewRef | null = null
  const onTouchEnd = async (e: { pageX: number; pageY: number }) => {
    const from = down
    down = null
    // 拖着选字不算点；双击选词只开一次
    if (!from || Math.hypot(e.pageX - from.x, e.pageY - from.y) > 4) return
    if (Date.now() - lastOpen < 500) return
    const origin = (await surface?.measure())?.pagePosition
    if (!origin) return
    const hit = await linkUnder({ x: e.pageX - origin.x, y: e.pageY - origin.y })
    if (!hit) return
    lastOpen = Date.now()
    error.set(null)
    try {
      const { opened } = await openUrl(hit.link.url)
      if (!opened) error.set(`打不开链接：${hit.link.url}`)
    } catch (err) {
      error.set(`打不开链接：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /**
   * 组件量出真实尺寸了没有。历史输出是按伪终端的尺寸画的，没布局前组件是 80×24，这时重放会错位；
   * 而伪终端尺寸没变时 claude 不会重画，错位就一直留着。所以等量出尺寸再放。
   */
  let sized = false
  /** 按当前背景把攒下的原始输出整段重画 */
  const replay = () => {
    if (!term || !sized) return
    contrast.reset()
    term.reset()
    for (const d of session.history()) term.write(contrast.feed(d))
    scroll.end()
    changed()
  }

  effect(() => {
    const stop = session.listen((raw, reset) => {
      // 终端还没挂上、还没量出尺寸：输出已经在缓存里，到时一起画
      if (!term || !sized) return
      if (reset) {
        contrast.reset()
        term.reset()
        scroll.end()
      }
      term.write(contrast.feed(raw))
      changed()
    })
    return () => {
      stop()
      release()
    }
  })

  const attach = (r: TerminalRef) => {
    term = r
    replay()
    // 刚开的终端：直接能敲命令。挂上这一刻外层可能还藏着、光标还在对话输入框里，此时要焦点会落空，等这一帧画出来再要
    if (props.autoFocus)
      requestAnimationFrame(() => {
        if (term === r) r.focus()
      })
  }

  /** 背景变了（切配色、切深浅、启动时异步恢复外观）：清屏按新背景重放 */
  let lastSurface = ''
  effect(() => {
    const s = terminalSurface()
    const key = `${s.bg}|${s.fg}`
    if (key === lastSurface) return
    const first = lastSurface === ''
    lastSurface = key
    if (!first) replay()
  })

  const alive = () => info()?.alive === true

  /**
   * claude 在备用屏幕里全屏绘制、历史在它自己手里，终端没有回滚区可滚：
   * 它打开了鼠标上报时，把滚轮换成鼠标滚轮事件发给它，由它自己滚。没打开时交给终端自己的回滚。
   */
  const onWheel = (e: { position: { x: number; y: number }; delta: { y: number }; deltaMode: 'points' | 'lines' }) => {
    clearHover()
    // 按事件先后排队：lines() 是同一个队列里的 promise
    void lines().then((all) => scroll.wheel(e.deltaMode === 'lines' ? e.delta.y * WHEEL_LINE : e.delta.y, e.deltaMode === 'points', all.length, height))
    const m = tracker.modes()
    if (!m.mouse || !alive()) return
    wheelAcc += e.deltaMode === 'lines' ? e.delta.y : e.delta.y / LINE_HEIGHT
    const steps = Math.trunc(wheelAcc)
    if (steps === 0) return
    wheelAcc -= steps
    const clamp = (n: number, max: number) => Math.min(Math.max(n, 1), max)
    const col = clamp(Math.floor((e.position.x - PAD_X) / CELL_WIDTH) + 1, size.cols)
    const row = clamp(Math.floor((e.position.y - PAD_Y) / LINE_HEIGHT) + 1, size.rows)
    const report = wheelReport(steps < 0, col, row, m.sgr)
    session.input(report.repeat(Math.min(Math.abs(steps), 10)))
  }
  const reopening = signal(false)
  const reopen = async () => {
    if (reopening()) return
    reopening.set(true)
    error.set(null)
    await getApi()
      .reopenTerminal(props.id)
      .catch((e: unknown) => error.set(`打开失败：${e instanceof Error ? e.message : String(e)}`))
      .finally(() => reopening.set(false))
  }
  const close = async () => {
    error.set(null)
    await getApi()
      .closeTerminal(props.id)
      .catch((e: unknown) => error.set(`关闭失败：${e instanceof Error ? e.message : String(e)}`))
  }

  return (
    <View class="flex-1">
      <If when={props.onDismiss}>
        {(dismiss) => (
          <TerminalBar onDismiss={dismiss()}>
            <If when={!isShell && alive() && !props.running()}>
              <ActionButton testID="terminal-close" onPress={close} class="rounded-md bg-control px-2.5 py-1 active:opacity-70">
                <Text class="text-xs text-foreground">关掉终端</Text>
              </ActionButton>
            </If>
          </TerminalBar>
        )}
      </If>
      {/* 连着的时候不占地方，只有画面；关了才出这一条 */}
      <If when={info() !== null && !alive()}>
        <View class="flex-row items-center gap-3 border-b border-border bg-muted px-3 py-1.5">
          <Text testID="terminal-status" class="flex-1 text-xs text-muted-foreground">
            终端已关闭：下面是留下的输出
          </Text>
          <If when={!isShell && !props.running()}>
            <ActionButton testID="terminal-reopen" disabled={reopening()} onPress={reopen} class="rounded-md bg-primary px-2.5 py-1 active:opacity-70 disabled:opacity-40">
              <Text class="text-xs text-primary-foreground">{reopening() ? '正在打开…' : '接着这个会话聊'}</Text>
            </ActionButton>
          </If>
        </View>
      </If>
      <If when={error()}>{(e) => <Text class="border-b border-border px-3 py-1.5 text-xs text-destructive">{e()}</Text>}</If>
      <View testID="terminal-frame" onWheel={onWheel} class="flex-1 overflow-hidden bg-background" style={{ paddingHorizontal: PAD_X, paddingVertical: PAD_Y }}>
        <View
          testID="terminal-surface"
          ref={(r: ViewRef) => (surface = r)}
          class="flex-1"
          onLayout={(e) => (height = e.bounds.size.height)}
          onTouchStart={(e) => (down = { x: e.pageX, y: e.pageY })}
          onMouseMove={onMouseMove}
          onMouseLeave={onMouseLeave}
          onTouchEnd={(e) => void onTouchEnd(e)}
          onTouchCancel={() => (down = null)}
        >
          <Terminal
            testID="task-terminal"
            ref={attach}
            class="flex-1"
            scrollback={SCROLLBACK}
            fontSize={FONT_SIZE}
            lineHeight={LINE_HEIGHT}
            cursorBlink={false}
            palette={{ ansi: ansiFor(terminalSurface().bg) }}
            accessibilityLabel={isShell ? 'shell 终端' : '任务终端'}
            onData={({ data }) => {
              // 敲字时组件自己滚回底部；终端对程序查询的应答不会
              if (!TERM_REPLY.test(data)) scroll.end()
              if (alive()) session.input(data)
            }}
            onTitleChange={({ title }) => props.onTitle?.(title)}
            onResize={({ cols, rows }) => {
              // 页签藏起来时尺寸会塌成 0：不把它发给伪终端，否则程序按 0 列重画
              if (cols < 2 || rows < 2) return
              size = { cols, rows }
              widths.add(cols)
              changed()
              if (!sized) {
                sized = true
                replay()
              }
              session.resize(cols, rows)
            }}
          />
          <View
            class="pointer-events-none absolute top-0 left-0 opacity-0"
            accessibilityElementsHidden
            onLayout={(e) => {
              if (e.bounds.size.width > 0) cellWidth = e.bounds.size.width / RULER.length
            }}
          >
            <Text class="font-mono whitespace-nowrap" style={{ fontSize: FONT_SIZE }}>
              {RULER}
            </Text>
          </View>
          <Each of={underlines()}>
            {(u) => <View testID="terminal-link" class="pointer-events-none absolute h-px bg-foreground" style={{ left: u().x, top: u().y, width: u().w }} />}
          </Each>
        </View>
        {/* 盖在画面上：占一行的话，连上的那一下画面会跳、伪终端也要跟着改一次大小 */}
        <If when={info() === null}>
          <Text testID="terminal-status" class="pointer-events-none absolute right-3 top-2 text-xs text-muted-foreground">
            连接终端…
          </Text>
        </If>
      </View>
    </View>
  )
}
