import { describe, expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { services } from "../../support/mcp-server.ts"
import { verifyMcpConformance } from "../support/mcp-conformance.ts"
import { referenceMcpServer } from "../support/reference-mcp.ts"

describe("official MCP SDK reference server", () => {
  it.live("passes the MCP client conformance contract", () =>
    Effect.gen(function* () {
      const endpoint = yield* referenceMcpServer

      yield* verifyMcpConformance({
        endpoint,
        credential: Option.none(),
        expectedTool: "reference_status",
        assertResult: (result) => {
          expect(result).toEqual({
            content: [{ type: "text", text: "ready" }],
            structuredContent: { status: "ready", implementation: "official-sdk" },
            _meta: {
              "io.modelcontextprotocol/serverInfo": {
                name: "official-sdk-reference",
                version: "1.0.0"
              }
            }
          })
        }
      })
    }).pipe(Effect.provide(services))
  )
})
