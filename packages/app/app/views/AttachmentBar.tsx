import type { JSX } from 'nsh'
import { Image, Text, View, keymap, signal } from 'nsh'
import { Button, Dialog } from 'nsh/base'
import { fileUrl, isImage, type Attachments, type PendingAttachment } from '../attachments'
import { Icon } from './Icon'

/** 移除按钮：图片缩略图上压在右上角，普通附件跟在文件名后面 */
function RemoveButton(props: { testID: string; item: PendingAttachment; a: Attachments; class: string }) {
  return (
    <Button testID={props.testID} accessibilityLabel={`移除 ${props.item.name}`} onPress={() => props.a.remove(props.item.path)} class={props.class}>
      <Icon name="x" size={11} strokeWidth={2.5} />
    </Button>
  )
}

/** 图片附件：缩略图，点开看大图；读不出来（权限外、不是真图片）就退回成文件名 */
function ImageThumb(props: { item: () => PendingAttachment; a: Attachments; testID: string; onOpen: () => void; onBroken: () => void }) {
  return (
    <View class="relative">
      <Button
        testID={`${props.testID}-preview-${props.item().name}`}
        accessibilityLabel={`预览 ${props.item().name}`}
        tooltip={props.item().path}
        onPress={props.onOpen}
        class="h-16 w-16 overflow-hidden rounded-md border border-border bg-muted active:opacity-70"
      >
        <Image src={fileUrl(props.item().path)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} onError={props.onBroken} />
      </Button>
      <RemoveButton
        testID={`${props.testID}-remove-${props.item().name}`}
        item={props.item()}
        a={props.a}
        class="absolute -right-1.5 -top-1.5 h-5 w-5 items-center justify-center rounded-full border border-border bg-background active:opacity-60"
      />
    </View>
  )
}

/** 看大图的弹窗：Esc、点背景、点 ✕ 都能关 */
function ImagePreview(props: { item: PendingAttachment; testID: string; onClose: () => void }) {
  // 对话在跑时也占着 Esc（打断）：看大图时要先轮到关预览
  keymap.bind('escape', () => props.onClose(), { when: 'always', overFocused: true })
  return (
    <Dialog
      testID={`${props.testID}-dialog`}
      open
      animation="fade"
      accessibilityLabel={props.item.name}
      closeOnEscape
      closeOnBackdropPress
      onOpenChange={({ open }) => !open && props.onClose()}
      backdropTestID={`${props.testID}-backdrop`}
      backdropClass="bg-black/60"
      class="m-auto max-h-[85%] max-w-[85%] gap-2 rounded-lg bg-background p-3"
    >
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-sm text-foreground line-clamp-1">{props.item.name}</Text>
        <Button testID={`${props.testID}-dialog-close`} accessibilityLabel="关闭预览" onPress={props.onClose} class="rounded px-1.5 active:bg-muted">
          <Icon name="x" size={11} strokeWidth={2.5} />
        </Button>
      </View>
      <Image src={fileUrl(props.item.path)} style={{ width: 960, height: 600, maxWidth: '100%', objectFit: 'contain' }} />
    </Dialog>
  )
}

/** 已发出的消息里带的附件（只读）：图片画缩略图、点开看大图，其它文件只列文件名 */
export function SentAttachments(props: { files: readonly PendingAttachment[]; testID: string }) {
  const preview = signal<PendingAttachment | null>(null)
  const broken = signal<string[]>([])
  const showThumb = (x: PendingAttachment) => isImage(x.name) && !broken().includes(x.path)
  return (
    <View testID={props.testID} class="flex-row flex-wrap items-start justify-end gap-2">
      <Each of={props.files} key={(x) => x.path}>
        {(item) => (
          <If
            when={showThumb(item())}
            else={
              <View class="flex-row items-center gap-1 rounded-md bg-control px-2 py-0.5" tooltip={item().path}>
                <Icon name="paperclip" size={11} />
                <Text class="max-w-60 text-xs text-foreground line-clamp-1">{item().name}</Text>
              </View>
            }
          >
            <Button
              testID={`${props.testID}-preview-${item().name}`}
              accessibilityLabel={`预览 ${item().name}`}
              tooltip={item().path}
              onPress={() => preview.set(item())}
              class="h-24 w-24 overflow-hidden rounded-md border border-border bg-muted active:opacity-70"
            >
              <Image src={fileUrl(item().path)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} onError={() => broken.set([...broken(), item().path])} />
            </Button>
          </If>
        )}
      </Each>
      <If when={preview()}>{(p) => <ImagePreview item={p()} testID={props.testID} onClose={() => preview.set(null)} />}</If>
    </View>
  )
}

/** 已加上的附件（可移除，图片可预览）、上传中、出错提示；什么都没有时不占位 */
export function AttachmentList(props: { a: Attachments; testID: string }) {
  const preview = signal<PendingAttachment | null>(null)
  const broken = signal<string[]>([])
  const showThumb = (x: PendingAttachment) => isImage(x.name) && !broken().includes(x.path)
  return (
    <If when={props.a.items().length > 0 || props.a.busy() || props.a.error()}>
      <View testID={props.testID} class="gap-1">
        <View class="flex-row flex-wrap items-center gap-2 pt-1.5">
          <Each of={props.a.items()} key={(x) => x.path}>
            {(item) => (
              <If
                when={showThumb(item())}
                else={
                  <View class="flex-row items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5" tooltip={item().path}>
                    <Text class="max-w-60 text-xs text-foreground line-clamp-1">{item().name}</Text>
                    <RemoveButton testID={`${props.testID}-remove-${item().name}`} item={item()} a={props.a} class="rounded px-0.5 active:opacity-60" />
                  </View>
                }
              >
                <ImageThumb
                  item={item}
                  a={props.a}
                  testID={props.testID}
                  onOpen={() => preview.set(item())}
                  onBroken={() => broken.set([...broken(), item().path])}
                />
              </If>
            )}
          </Each>
          <If when={props.a.busy()}>
            <Text class="text-xs text-muted-foreground">上传中…</Text>
          </If>
        </View>
        <If when={props.a.error()}>{(e) => <Text class="text-xs text-destructive">{e()}</Text>}</If>
      </View>
      <If when={preview()}>{(p) => <ImagePreview item={p()} testID={props.testID} onClose={() => preview.set(null)} />}</If>
    </If>
  )
}

/** 能把文件拖进来的区域：拖到上面时高亮 */
export function DropZone(props: { a: Attachments; class?: string; children: JSX.Element }) {
  const over = signal(false)
  return (
    <View
      class={`${props.class ?? ''} ${over() ? 'bg-accent' : ''}`}
      onFileDragEnter={() => over.set(true)}
      onFileDragLeave={() => over.set(false)}
      onFileDrop={(e) => {
        over.set(false)
        void props.a.drop(e)
      }}
    >
      {props.children}
    </View>
  )
}
