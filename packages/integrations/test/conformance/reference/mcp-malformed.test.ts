import { describe, expect, it } from "@effect/vitest"
import { loopbackServer } from "@integragents/contracts/test-fixtures"
import { Effect } from "effect"
import { listTools, services } from "../../support/mcp-server.ts"

describe("malformed MCP servers", () => {
  it.live("rejects a non-JSON initialize response", () =>
    Effect.gen(function* () {
      const endpoint = yield* loopbackServer(
        () => new Response("not json", { headers: { "content-type": "application/json" } })
      )

      expect((yield* Effect.flip(listTools(endpoint))).reason).toBe("protocol")
    }).pipe(Effect.provide(services))
  )

  it.live("rejects an invalid JSON-RPC envelope", () =>
    Effect.gen(function* () {
      const endpoint = yield* loopbackServer(() => Response.json({ result: { tools: [] } }))

      expect((yield* Effect.flip(listTools(endpoint))).reason).toBe("protocol")
    }).pipe(Effect.provide(services))
  )
})
