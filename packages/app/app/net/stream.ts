import type { StreamMessage } from '../../../protocol/src/index'

export interface StreamConn {
  read(): Promise<string | Uint8Array | null>
  write?(data: string): Promise<void>
  close(): Promise<void>
}

export type StreamStatus = 'connecting' | 'open' | 'closed'

export interface StreamOptions {
  url: string
  connect: (url: string) => Promise<StreamConn>
  onMessage: (m: StreamMessage) => void
  onStatus: (s: StreamStatus) => void
  schedule: (fn: () => void, ms: number) => void
}

export const backoff = (attempt: number) => Math.min(1000 * 2 ** attempt, 30000)

/** 连接 agentd 的推送流；断线后按 1s、2s、4s… 封顶 30s 重连，连上后重置。 */
export interface Stream {
  close(): void
  /** 往当前连接发一帧；没连上时丢弃，返回 false */
  send(text: string): boolean
}

export function createStream(o: StreamOptions): Stream {
  let attempt = 0
  let stopped = false
  let current: StreamConn | null = null

  const retry = () => {
    if (stopped) return
    o.onStatus('closed')
    o.schedule(() => void run(), backoff(attempt))
    attempt++
  }

  async function run(): Promise<void> {
    if (stopped) return
    o.onStatus('connecting')
    try {
      current = await o.connect(o.url)
    } catch {
      retry()
      return
    }
    attempt = 0
    o.onStatus('open')
    try {
      for (;;) {
        const frame = await current.read()
        if (frame === null || stopped) break
        const text = typeof frame === 'string' ? frame : new TextDecoder().decode(frame)
        try {
          o.onMessage(JSON.parse(text) as StreamMessage)
        } catch {
          // 坏帧丢弃
        }
      }
    } catch {
      // 读失败按断线处理
    }
    current = null
    retry()
  }

  void run()
  return {
    close() {
      stopped = true
      void current?.close()
    },
    send(text) {
      if (!current?.write) return false
      current.write(text).catch(() => {})
      return true
    },
  }
}
