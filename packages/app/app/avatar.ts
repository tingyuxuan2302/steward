import { Picker, Storage, signal } from 'nsh'

const KEY = 'profile.avatar'
/** 存之前缩到这么大（长边像素）：设置页预览在高分屏上也够清楚，又不占存储 */
const MAX_DIMENSION = 512

/** 你在对话里的头像（data: URL）；null 用默认的人像图标。只存在这台机器上 */
export const userAvatar = signal<string | null>(null)

async function toDataUrl(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let bin = ''
  // 分段转，一次展开太多参数会爆栈
  for (let i = 0; i < bytes.length; i += 8192) bin += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return `data:${file.type || 'image/png'};base64,${btoa(bin)}`
}

/** 弹系统选图框，选中就换上并存下来；取消不动。存不下会抛错，头像保持原样 */
export async function pickUserAvatar(): Promise<void> {
  const [picked] = await Picker.pickImages({ maxDimension: MAX_DIMENSION })
  if (!picked) return
  const url = await toDataUrl(picked.file)
  await Storage.setItem(KEY, url)
  userAvatar.set(url)
}

/** 恢复默认头像 */
export async function clearUserAvatar(): Promise<void> {
  await Storage.removeItem(KEY)
  userAvatar.set(null)
}

export async function restoreUserAvatar(): Promise<void> {
  try {
    const raw = await Storage.getItem(KEY)
    if (raw?.startsWith('data:image/')) userAvatar.set(raw)
  } catch {
    // 存储不可用：用默认头像
  }
}
