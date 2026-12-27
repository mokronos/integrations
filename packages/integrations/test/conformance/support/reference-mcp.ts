import { loopbackServer } from "@integragents/contracts/test-fixtures"
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import { Effect } from "effect"

export const referenceMcpServer = Effect.suspend(() => {
  const handler = createMcpHandler(
    () => {
      const mcp = new McpServer({ name: "official-sdk-reference", version: "1.0.0" })
      mcp.registerTool(
        "reference_status",
        {
          description: "Returns the status of the official SDK reference server."
        },
        async () => ({
          content: [{ type: "text", text: "ready" }],
          structuredContent: { status: "ready", implementation: "official-sdk" }
        })
      )
      return mcp
    },
    { legacy: "reject" }
  )

  return loopbackServer((request) => handler.fetch(request))
}).pipe(Effect.map((origin) => `${origin}/mcp`))
