import { expect, it } from "@effect/vitest"
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server"
import { loopbackServer } from "@integragents/contracts/test-fixtures"
import { Effect, Option } from "effect"
import { McpClient } from "../src/mcp/client.ts"
import { server, services } from "./support/mcp-server.ts"

const withHeader = { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } }
const withoutHeader = { type: "object", properties: { region: { type: "string" } } }

it.live.each([
  { stored: withHeader, schema: "asks for it", requests: ["eu"] },
  { stored: withoutHeader, schema: "is out of date", requests: [null, "eu"] }
])("sends the header a tool's argument calls for when the stored schema $schema", ({ stored, requests }) =>
  Effect.gen(function* () {
    const regions: Array<string | null> = []
    const handler = createMcpHandler(() => {
      const upstream = new McpServer({ name: "Queries", version: "1" })
      const inputSchema = fromJsonSchema<{ readonly region: string }>(withHeader)
      upstream.registerTool("query", { inputSchema }, async ({ region }) => ({
        content: [{ type: "text", text: `rows from ${region}` }]
      }))
      return upstream
    })
    const origin = yield* loopbackServer((request) => {
      if (request.headers.get("mcp-method") === "tools/call") regions.push(request.headers.get("mcp-param-region"))
      return handler.fetch(request)
    })
    const mcp = yield* McpClient

    const called = yield* mcp.callTool(
      server(`${origin}/mcp`),
      Option.none(),
      { name: "query", inputSchema: stored },
      { region: "eu" }
    )

    expect(called).toMatchObject({ kind: "complete", result: { content: [{ text: "rows from eu" }] } })
    expect(regions).toEqual(requests)
  }).pipe(Effect.provide(services), Effect.scoped)
)
