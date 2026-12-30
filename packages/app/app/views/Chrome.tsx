import type { JSX } from 'nsh'
import { Text, View } from 'nsh'
import { Button, TitleBar } from 'nsh/base'
import { Icon } from './Icon'
import { ActionButton } from './ActionButton'
import { LoginBanner } from './LoginBanner'
import type { Pane } from '../paneWidth'

// macOS 外壳的共用部件：工具栏、分段控件、折叠箭头、关闭 / 外链 / 发送按钮、列表卡片

/** 工具栏高度：系统的红绿灯按它垂直居中，侧边栏顶上那条和主区域的要一样高 */
export const TOOLBAR_HEIGHT = 48
/** 红绿灯离窗口左上角的位置：左边和侧边栏里的图标对齐，上下在工具栏里居中 */
export const WINDOW_CONTROLS = { x: 19, y: 17 }

/**
 * 主区域顶部的工具栏，顶替系统标题栏：左边页面标题，右边这一页的操作；空白处可以拖动窗口。
 * 每个页面自己放一条。登录失效的横幅跟在它下面，不占窗口最顶上那条拖动区。
 */
export function Toolbar(props: { title?: string; children?: JSX.Element }) {
  return (
    <View>
      <TitleBar class="border-b border-border" style={{ height: TOOLBAR_HEIGHT }}>
        <View selectable={false} class="flex-1 flex-row items-center gap-3 px-5">
          <If when={props.title}>
            {(t) => (
              <Text testID="page-heading" class="flex-1 text-[15px] font-semibold text-foreground line-clamp-1">
                {t()}
              </Text>
            )}
          </If>
          {props.children}
        </View>
      </TitleBar>
      <LoginBanner />
    </View>
  )
}

/** 分段控件：灰底一条，选中的那段浮起来 */
export function Segmented<K extends string>(props: {
  options: { key: K; label: string }[]
  value: K
  onChange: (k: K) => void
  /** 每段的 testID = 前缀 + key */
  testID: string
  class?: string
}) {
  return (
    <View class={`shrink-0 flex-row rounded-md bg-muted p-0.5 ${props.class ?? ''}`}>
      <Each of={props.options} key={(o) => o.key}>
        {(o) => (
          <Button
            testID={`${props.testID}${o().key}`}
            selected={props.value === o().key}
            onPress={() => props.onChange(o().key)}
            class={`grow items-center rounded-sm px-3 py-1 ${props.value === o().key ? 'bg-segment shadow-sm' : 'active:opacity-60'}`}
          >
            <Text class={`text-xs whitespace-nowrap ${props.value === o().key ? 'font-medium text-foreground' : 'text-muted-foreground'}`}>{o().label}</Text>
          </Button>
        )}
      </Each>
    </View>
  )
}

/** 行首的折叠箭头：收起朝右，展开朝下 */
export function Disclosure(props: { open: boolean }) {
  return (
    <View class="w-3 shrink-0 items-center justify-center">
      <Icon name={props.open ? 'chevron-down' : 'chevron-right'} size={11} strokeWidth={2.75} />
    </View>
  )
}

/** 列表卡片：圆角裁掉里面的行；每行自带下边线，最后一行的那条压到卡片边框外，不出现双线 */
export function ListCard(props: { children: JSX.Element }) {
  return (
    <View class="overflow-hidden rounded-lg border border-border bg-card">
      <View class="-mb-px">{props.children}</View>
    </View>
  )
}

/** 输入框右边的圆形发送按钮 */
export function SendButton(props: { testID: string; disabled: boolean; busy?: boolean; onPress: () => Promise<unknown> }) {
  return (
    <ActionButton
      icon
      loading={props.busy}
      testID={props.testID}
      accessibilityLabel={props.busy ? '发送中' : '发送'}
      disabled={props.disabled}
      onPress={props.onPress}
      class="h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary active:opacity-70 disabled:opacity-30"
    >
      <Icon name="arrow-up" size={16} color="primary-foreground" strokeWidth={2.5} />
    </ActionButton>
  )
}

/** 栏边框上的拖拽手柄：比 1px 边框宽一些好抓，压在边框两侧；双击恢复默认宽度。放在那一栏的最后，盖在内容上面。不能放进 selectable 的区域，那里面的鼠标拖动都算选字 */
export function PaneResizer(props: { testID: string; pane: Pane; edge: 'left' | 'right'; label: string }) {
  return (
    <View
      testID={props.testID}
      class={`absolute top-0 bottom-0 w-2 ${props.edge === 'right' ? '-right-1' : '-left-1'} ${props.pane.dragging() ? 'bg-sidebar-border' : 'hover:bg-sidebar-border'}`}
      style={{ cursor: 'col-resize' }}
      accessibilityLabel={props.label}
      onPressDown={(e) => props.pane.begin(e.pagePosition.x)}
      onPanEnd={(e) => props.pane.end(e.cancelled ? undefined : e.translation.x)}
      onPress={(e) => {
        if (e.clickCount === 2) props.pane.reset()
      }}
    />
  )
}
