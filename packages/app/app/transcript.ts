import { computed, effect, signal } from 'nsh'
import type { TranscriptEntry } from '../../protocol/src/index'
import { getApi } from './boot'
import { subscribeTaskFeed, type TaskFeedEvent } from './store'

/** 实时推来的日志最多留多少条（更早的走分页） */
const MAX_TAIL = 300

/**
 * 一个任务的执行日志（claude 会话 jsonl 里的主线消息）：分页拉的 + 实时推来的，外加正在输出的半截文本。
 * 要在组件里调用（订阅随组件卸载取消）。
 */
export function createTranscript(id: () => string) {
  const log = signal<TranscriptEntry[]>([])
  const total = signal(0)
  /** 打开页面后推来的日志；和分页拉到的 log 之间可能隔着一段没加载的 */
  const tail = signal<TranscriptEntry[]>([])
  /** Claude 正在输出、还没成为完整消息的文本 */
  const live = signal('')
  let loading: Promise<void> | null = null

  const loadMore = (limit?: number) =>
    (loading ??= getApi()
      .transcript(id(), log().length, limit)
      .then((page) => {
        log.update((l) => [...l, ...page.entries.filter((e) => e.seq >= l.length)])
        total.update((n) => Math.max(n, page.total))
        // 分页追上了实时那段：重叠的部分从 tail 里去掉
        tail.update((t) => t.filter((e) => e.seq >= log().length))
      })
      .finally(() => {
        loading = null
      }))

  const onFeed = (e: TaskFeedEvent) => {
    if (e.type === 'delta') return live.update((v) => v + e.text)
    const { entry } = e
    total.update((n) => Math.max(n, entry.seq + 1))
    if (entry.seq >= log().length) tail.update((t) => [...t.filter((x) => x.seq !== entry.seq), entry].slice(-MAX_TAIL))
    // 完整的 assistant 消息到了，正在输出的那段由它取代
    if ((entry.message as { type?: unknown } | null)?.type === 'assistant') live.set('')
  }
  effect(() => subscribeTaskFeed(id(), onFeed))

  /** 分页拉到的 + 实时推来的（去掉重叠） */
  const tailShown = computed(() => tail().filter((e) => e.seq >= log().length))
  /** 分页还没拉到的条数：拉到实时那段的开头，或者拉到总数为止 */
  const unloaded = computed(() => (tailShown()[0]?.seq ?? total()) - log().length)
  /** 已经拿到的全部条目，按顺序（中间没加载的那段跳过） */
  const all = computed(() => [...log(), ...tailShown()])

  return { log, total, live, tailShown, unloaded, all, loadMore }
}
export type Transcript = ReturnType<typeof createTranscript>
