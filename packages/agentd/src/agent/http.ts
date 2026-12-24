// 终端里的 claude 经 HTTP MCP 用 agent 工具（工具名同样是 mcp__agent__<name>）。
// 无状态：每个请求现建一个 MCP 服务和传输，用完即关。
import type { IncomingMessage, ServerResponse } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { agentToolServer } from './server.js'
import type { AgentToolContext } from './tools.js'

export async function handleMcp(ctx: AgentToolContext, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
  const server = agentToolServer(ctx).instance
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  res.on('close', () => {
    void transport.close()
    void server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, body)
}
