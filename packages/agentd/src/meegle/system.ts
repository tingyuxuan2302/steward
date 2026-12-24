// 缺陷属于新系统还是老系统：Meegle 上没有这个字段，
// 先按标题 / 关联需求猜（正则在 config.yaml 的 meegle.systemPatterns，不配不猜），你在 App 里改过的记在本地文件里，以你改的为准。
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import type { MeegleItem, MeegleSystem } from '@personal-agent/protocol'

export type SystemPatterns = Partial<Record<MeegleSystem, string | null>>

/** 猜一条缺陷属于哪个系统：新系统的优先；都不像为 null */
export function guessSystem(i: Pick<MeegleItem, 'title' | 'story'>, patterns: SystemPatterns): MeegleSystem | null {
  const text = `${i.title}\n${i.story?.name ?? ''}`
  for (const s of ['new', 'old'] as const) if (patterns[s] && new RegExp(patterns[s], 'i').test(text)) return s
  return null
}

/** 你手动标过的：缺陷 ID → 新 / 老。存成一个 JSON 文件，量很小，整份读写 */
export class SystemPins {
  private pins: Map<string, MeegleSystem>

  constructor(private file: string, private patterns: SystemPatterns = {}) {
    this.pins = new Map()
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
      for (const [id, v] of Object.entries(raw)) if (v === 'new' || v === 'old') this.pins.set(id, v)
    } catch {
      // 没有文件或读坏了：当作没标过
    }
  }

  /** 标上或清掉（system 为 null 时恢复成猜的） */
  async set(ids: string[], system: MeegleSystem | null): Promise<void> {
    for (const id of ids) {
      if (system) this.pins.set(id, system)
      else this.pins.delete(id)
    }
    await writeFile(this.file, JSON.stringify(Object.fromEntries(this.pins), null, 2), { mode: 0o600 })
  }

  /** 给缺陷标上系统：标过的以标的为准，没标过的按关键词猜；需求不标。repos：新 / 老系统各对应哪个主仓 */
  apply(items: MeegleItem[], repos: Partial<Record<MeegleSystem, string | null>> = {}): MeegleItem[] {
    return items.map((i) => {
      if (i.kind !== 'bug') return i
      const pinned = this.pins.get(i.id)
      const system = pinned ?? guessSystem(i, this.patterns)
      return { ...i, system, systemPinned: !!pinned, repo: system ? (repos[system] ?? null) : null }
    })
  }
}
