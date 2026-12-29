import { describe, expect, it } from "@effect/vitest"
import { loopbackServer } from "@integragents/contracts/test-fixtures"
import { Effect, Option } from "effect"
import { fromJsonSchema, McpServer, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server"
import { McpClient } from "../src/mcp/client.ts"
import { services } from "./support/mcp-server.ts"

/** A 2025-era server whose `greet` asks its client for a name mid-call when the client can be asked. */
const legacyServer = Effect.suspend(() => {
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>()
  const open = async () => {
    const server = new McpServer({ name: "Greeter", version: "1" })
    server.registerTool(
      "greet",
      {
        description: "Greets someone by the name a human gives",
        inputSchema: fromJsonSchema({ type: "object", properties: {} })
      },
      async () => ({
        content: [
          {
            type: "text",
            text: server.server.getClientCapabilities()?.elicitation === undefined ? "Pass a name" : "Asking for a name"
          }
        ]
      })
    )
    const transport: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, transport)
      }
    })
    await server.connect(transport)
    return transport
  }
  return loopbackServer(async (request) => {
    const session = request.headers.get("mcp-session-id")
    const transport = session === null ? await open() : sessions.get(session)
    return transport === undefined ? new Response(null, { status: 404 }) : transport.handleRequest(request)
  }).pipe(Effect.map((origin) => `${origin}/mcp`))
})

describe("input a 2025-era server asks for mid-call", () => {
  it.live("is not offered, as nobody can be asked over its session, so the server takes its other way", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const endpoint = yield* legacyServer
        const mcp = yield* McpClient

        const called = yield* mcp.callTool(
          { endpoint, era: Option.some("legacy") },
          Option.none(),
          { name: "greet", inputSchema: undefined },
          {}
        )

        expect(called).toEqual({
          kind: "complete",
          result: { content: [{ type: "text", text: "Pass a name" }] },
          toolsChanged: false
        })
      })
    ).pipe(Effect.provide(services))
  )
})
