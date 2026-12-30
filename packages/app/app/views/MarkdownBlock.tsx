import { Clipboard, Text, View, signal, type PasteEvent } from 'nsh'
import type { TextViewClasses } from 'nsh/base'
import { Button, Input, TextView } from 'nsh/base'
import { linkMarkdown, type MrUrl } from '../links'
import { MD_CLASSES } from './markdown'

/**
 * 一段 Markdown：默认看渲染后的预览，右上角切到原文，一键复制原文。
 * 可编辑的（给了 edit）不分预览/原文，直接就是输入框。
 * testID 给预览；原文是 `${testID}-source`（可编辑时就是输入框本身，用 `edit.inputTestID` 覆盖），
 * 切换和复制按钮是 `${testID}-mode`、`${testID}-copy`。
 */
export function MarkdownBlock(props: {
  text: () => string
  testID: string
  classes?: TextViewClasses
  class?: string
  /** 给了，预览里的「MR !N」也能点 */
  mrUrl?: MrUrl
  /** 和切换、复制按钮同一行的小标题 */
  label?: string
  /** 给了就能编辑：直接是多行输入框，没有预览态 */
  edit?: { onChange: (v: string) => void; onPaste?: (e: PasteEvent) => void; placeholder?: string; inputTestID?: string }
}) {
  const source = signal(Boolean(props.edit))
  const copied = signal(false)
  let timer: ReturnType<typeof setTimeout> | undefined
  const copy = () => {
    void Clipboard.writeText(props.text()).then((r) => {
      if (r === 'failed') return
      copied.set(true)
      clearTimeout(timer)
      timer = setTimeout(() => copied.set(false), 1500)
    })
  }
  const empty = () => !props.text().trim()
  return (
    <View class={`gap-1.5 ${props.class ?? ''}`}>
      <View class="flex-row items-center gap-3">
        <Text class="flex-1 text-xs font-semibold text-muted-foreground">{props.label ?? ''}</Text>
        <If when={!props.edit}>
          <Button testID={`${props.testID}-mode`} onPress={() => source.set(!source())} class="active:opacity-60">
            <Text class="text-xs text-primary">{source() ? '预览' : '查看原文'}</Text>
          </Button>
        </If>
        <Button testID={`${props.testID}-copy`} disabled={empty()} onPress={copy} class="active:opacity-60 disabled:opacity-40">
          <Text class="text-xs text-primary">{copied() ? '已复制' : '复制'}</Text>
        </Button>
      </View>
      <If
        when={source()}
        else={
          <If when={!empty()} else={<Text class="text-sm text-muted-foreground">{props.edit?.placeholder ?? ''}</Text>}>
            <TextView testID={props.testID} markdown={linkMarkdown(props.text(), props.mrUrl)} selectable links="open" classes={props.classes ?? MD_CLASSES} />
          </If>
        }
      >
        <If
          when={props.edit}
          else={
            <View testID={`${props.testID}-source`} selectable class="rounded-md border border-border bg-background px-3 py-2">
              <Text class="font-mono text-xs text-foreground">{props.text()}</Text>
            </View>
          }
        >
          {(e) => (
            <Input
              testID={e().inputTestID ?? `${props.testID}-source`}
              value={props.text()}
              onChange={({ value }) => e().onChange(value)}
              onPaste={(ev) => e().onPaste?.(ev)}
              multiline
              placeholder={e().placeholder}
              class="min-h-20 rounded-md border border-input bg-background px-3 py-2 font-mono text-sm text-foreground"
            />
          )}
        </If>
      </If>
    </View>
  )
}
