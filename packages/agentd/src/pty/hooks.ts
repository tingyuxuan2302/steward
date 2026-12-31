// claude 的 HTTP 钩子打到 agentd：/hooks/<taskId>/<事件>，带每个任务自己的 token。
// PreToolUse 出任何问题（token 不对、任务不认识、处理出错）都回「拒绝」：HTTP 钩子失败时 claude 会放行，必须自己兜住。
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { AgentToolContext } from '../agent/tools.js'

// StopFailure：一轮因为 API 出错（断连、限流等）结束时 claude 只发它、不发 Stop
export type HookEvent = 'PreToolUse' | 'PostToolUse' | 'PostToolUseFailure' | 'UserPromptSubmit' | 'Stop' | 'StopFailure' | 'Elicitation'
export const HOOK_EVENTS: HookEvent[] = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'UserPromptSubmit', 'Stop', 'StopFailure', 'Elicitation']

/** 钩子的超时（秒）：Elicitation 要等你在对话里答，给一天；其余很快 */
export const hookTimeout = (ev: HookEvent) => (ev === 'Elicitation' ? 86_400 : 30)

/** 钩子收到的 JSON（只列用得到的字段） */
export interface HookInput {
  hook_event_name?: string
  session_id?: string
  transcript_path?: string
  cwd?: string
  tool_name?: string
  tool_input?: unknown
  tool_response?: unknown
  tool_use_id?: string
  error?: string
  prompt?: string
  last_assistant_message?: string
  /** Elicitation：MCP 要你填的表单 */
  mcp_server_name?: string
  message?: string
  mode?: string
  requested_schema?: unknown
}

export type HookHandlers = Partial<Record<HookEvent, (input: HookInput, signal?: AbortSignal) => Promise<unknown> | unknown>>

interface Registration {
  token: string
  handlers: HookHandlers
  /** 给 /mcp/<taskId> 用：agent 工具的上下文（每次现取，任务状态是新的） */
  toolContext: () => AgentToolContext
}

export const denyOutput = (reason: string) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
})

/** 放行，但换成改过的参数执行 */
export const allowOutput = (updatedInput: Record<string, unknown>) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput },
})

/** 交给你在终端里确认（--dangerously-skip-permissions 下钩子的 ask 也会弹框） */
export const askOutput = (reason: string) => ({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason },
})

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export class HookHub {
  private regs = new Map<string, Registration>()

  /** onCwd：每个通过校验的钩子都带上 claude 当前的工作目录（它在会话里 cd 过就跟着变） */
  constructor(private o: { onCwd?: (taskId: string, cwd: string) => void } = {}) {}

  /** 登记一个任务；已登记的沿用 token（续跑时 claude 进程还是那个） */
  register(taskId: string, handlers: HookHandlers, toolContext: () => AgentToolContext): string {
    const prev = this.regs.get(taskId)
    const token = prev?.token ?? randomBytes(24).toString('hex')
    this.regs.set(taskId, { token, handlers, toolContext })
    return token
  }

  unregister(taskId: string): void {
    this.regs.delete(taskId)
  }

  private auth(taskId: string, token: string): Registration | null {
    const r = this.regs.get(taskId)
    return r && safeEqual(r.token, token) ? r : null
  }

  /** signal：claude 不等了（按了 Esc、进程退了）就中止 */
  async handle(taskId: string, token: string, event: string, input: HookInput, signal?: AbortSignal): Promise<unknown> {
    const r = this.auth(taskId, token)
    if (!r) return event === 'PreToolUse' ? denyOutput('agentd 不认识这个任务的终端，拒绝执行') : {}
    if (typeof input?.cwd === 'string' && input.cwd) {
      try {
        this.o.onCwd?.(taskId, input.cwd)
      } catch (e) {
        console.error(`[agentd] 记录任务 ${taskId} 的目录失败：${e instanceof Error ? e.message : String(e)}`)
      }
    }
    const h = r.handlers[event as HookEvent]
    if (!h) return {}
    try {
      return (await h(input, signal)) ?? {}
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      console.error(`[agentd] 钩子 ${event} 出错（任务 ${taskId}）：${msg}`)
      return event === 'PreToolUse' ? denyOutput(`护栏出错：${msg}`) : {}
    }
  }

  toolContext(taskId: string, token: string): AgentToolContext | null {
    return this.auth(taskId, token)?.toolContext() ?? null
  }
}
