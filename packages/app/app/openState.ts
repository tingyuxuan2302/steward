import { signal } from 'nsh'

/** 一页里各处「展开 / 收起」的状态，按 key 记。虚拟列表的行滚出去会被回收、挪给别的消息用，状态不能放在行里 */
export function createOpenState() {
  // 只记和默认值不同的那些
  const flipped = signal<ReadonlySet<string>>(new Set())
  return {
    isOpen: (key: string, initial = false) => flipped().has(key) !== initial,
    toggle: (key: string) =>
      flipped.update((s) => {
        const next = new Set(s)
        if (!next.delete(key)) next.add(key)
        return next
      }),
  }
}

export type OpenState = ReturnType<typeof createOpenState>
