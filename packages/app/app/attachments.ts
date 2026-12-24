import { signal, type PasteEvent } from 'nsh'
import { getApi } from './boot'

/** 和 agentd 的 MAX_ATTACHMENT_BYTES 一致：超过的传不上去，加的时候就拦下 */
export const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024

/** 一个待发出的附件：本机绝对路径（拖入 / 粘贴文件直接用原路径，粘贴的图片先传给 agentd 落盘） */
export interface PendingAttachment {
  name: string
  path: string
}

/** 拖放事件里有用的部分（View 的 onFileDrop） */
export interface FileDrop {
  uris: string[]
  files: { file: File | null; name: string; status: 'read' | 'tooLarge' }[]
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** file:///Users/a/b%20c.png → /Users/a/b c.png；不是 file: 的返回 null */
export function fileUriToPath(uri: string): string | null {
  if (!uri.startsWith('file://')) return null
  const rest = uri.slice('file://'.length)
  // file://localhost/… 与 file:///… 都要落到以 / 开头的路径
  const path = rest.startsWith('/') ? rest : rest.slice(rest.indexOf('/'))
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'heic', 'heif', 'tif', 'tiff', 'svg'])

/** 按扩展名判断能不能当图片预览 */
export function isImage(name: string): boolean {
  const dot = name.lastIndexOf('.')
  return dot > 0 && IMAGE_EXT.has(name.slice(dot + 1).toLowerCase())
}

/** 本机路径 → Image 能读的 file: URL（逐段编码，空格、中文都安全） */
export function fileUrl(path: string): string {
  return `file://${path.split('/').map(encodeURIComponent).join('/')}`
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1) || path

const ATTACH_HEAD = '附件（本机文件，按路径读取）：'

/** 把附件路径拼到发给 agent 的文字后面；agent 跑在本机，按路径直接读 */
export function withAttachments(text: string, items: readonly PendingAttachment[]): string {
  const t = text.trim()
  if (!items.length) return t
  const list = `${ATTACH_HEAD}\n${items.map((a) => `- ${a.path}`).join('\n')}`
  return t ? `${t}\n\n${list}` : list
}

/** withAttachments 的逆过程：从发出去的消息里拆回正文和附件，对话气泡里好把图片画出来；不是这个格式就原样返回 */
export function splitAttachments(message: string): { text: string; files: PendingAttachment[] } {
  const i = message.lastIndexOf(ATTACH_HEAD)
  if (i < 0) return { text: message, files: [] }
  const lines = message
    .slice(i + ATTACH_HEAD.length)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  if (!lines.length || !lines.every((l) => l.startsWith('- /'))) return { text: message, files: [] }
  const files = lines.map((l) => {
    const path = l.slice(2)
    return { name: baseName(path), path }
  })
  return { text: message.slice(0, i).trim(), files }
}

/** 一个输入框的附件状态：拖入、粘贴都汇到这里 */
export function createAttachments() {
  const items = signal<PendingAttachment[]>([])
  const uploading = signal(0)
  const error = signal<string | null>(null)

  const add = (a: PendingAttachment) => {
    if (!items().some((x) => x.path === a.path)) items.set([...items(), a])
  }
  const tooLarge = (names: string[]) => {
    if (names.length) error.set(`${names.join('、')} 超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB，没有加上`)
  }
  const upload = async (file: Blob, name: string) => {
    uploading.set(uploading() + 1)
    try {
      const a = await getApi().uploadAttachment(file, name)
      add({ name: a.name, path: a.path })
    } catch (e) {
      error.set(`${name} 上传失败：${errText(e)}`)
    } finally {
      uploading.set(uploading() - 1)
    }
  }
  const addUris = (uris: string[]) => {
    for (const uri of uris) {
      const path = fileUriToPath(uri)
      if (path) add({ name: baseName(path), path })
    }
  }

  return {
    items,
    uploading,
    error,
    /** 拖进来的文件：桌面端给 file: 路径直接用；Web 端只给字节，传上去 */
    async drop(e: FileDrop) {
      error.set(null)
      addUris(e.uris)
      tooLarge(e.files.filter((f) => f.status === 'tooLarge' || !f.file).map((f) => f.name))
      await Promise.all(e.files.filter((f) => f.file).map((f) => upload(f.file!, f.name)))
    },
    /** 输入框里粘贴：Finder 里复制的文件给路径，截图等图片给字节 */
    async paste(e: PasteEvent) {
      if (!e.uris.length && !e.files.length && !e.tooLarge.length) return
      error.set(null)
      addUris(e.uris)
      tooLarge(e.tooLarge.map((f) => f.name))
      await Promise.all(e.files.map((f, i) => upload(f, f.name || `pasted-${i + 1}.${f.type.split('/')[1] || 'png'}`)))
    },
    remove(path: string) {
      items.set(items().filter((a) => a.path !== path))
    },
    clear() {
      items.set([])
      error.set(null)
    },
    busy: () => uploading() > 0,
  }
}

export type Attachments = ReturnType<typeof createAttachments>
