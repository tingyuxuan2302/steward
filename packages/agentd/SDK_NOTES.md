# Claude Agent SDK 接口记录（@anthropic-ai/claude-agent-sdk 0.3.332）

核对自 `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`。

- `query({ prompt: string | AsyncIterable<SDKUserMessage>, options?: Options }): Query`（Query 是 `AsyncGenerator<SDKMessage>`）
- Options:
  - `cwd?: string`，`model?: string`，`resume?: string`，`abortController?: AbortController`
  - `settingSources?: ('user' | 'project' | 'local')[]` — 传 `['user', 'project']` 加载 ~/.claude 的 skills 与 MCP
  - `permissionMode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto'`；`bypassPermissions` 需同时 `allowDangerouslySkipPermissions: true`
  - 追加系统提示：`systemPrompt: { type: 'preset', preset: 'claude_code', append: string }`（没有 appendSystemPrompt 字段）
  - `hooks?: Partial<Record<HookEvent, { matcher?: string; hooks: HookCallback[]; timeout?: number }[]>>`
- `HookCallback = (input: HookInput, toolUseID: string | undefined, { signal }) => Promise<HookJSONOutput>`
  - PreToolUse 输入：`{ hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id, ... }`
  - PreToolUse 拒绝：`{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason } }`
  - PostToolUse 输入：`{ hook_event_name: 'PostToolUse', tool_name, tool_input, tool_response, tool_use_id }`
- 消息：
  - init：`{ type: 'system', subtype: 'init', session_id, ... }`
  - 结果成功：`{ type: 'result', subtype: 'success', result: string, total_cost_usd: number, session_id }`
  - 结果失败：`{ type: 'result', subtype: 'error_during_execution' | 'error_max_turns' | ..., errors: string[], total_cost_usd }`
