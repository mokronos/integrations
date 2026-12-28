import { expect } from "@effect/vitest"
import { Effect, Option } from "effect"
import { property, type Json } from "@integragents/contracts"
import { McpClient, type McpCredential } from "../../../src/mcp/client.ts"

interface McpConformanceTarget {
  readonly endpoint: string
  readonly credential: Option.Option<McpCredential>
  readonly expectedTool: string
  readonly assertResult: (result: Json) => void
}

export const verifyMcpConformance = Effect.fnUntraced(function* (target: McpConformanceTarget) {
  const host = yield* McpClient
  const server = { endpoint: target.endpoint, era: Option.none() }
  const { tools } = yield* host.listTools(server, target.credential)
  const names = tools.map((tool) => tool.name)

  expect(new Set(names).size).toBe(names.length)
  expect(names).toContain(target.expectedTool)

  const tool = tools.find((candidate) => candidate.name === target.expectedTool)
  expect(tool?.description?.length).toBeGreaterThan(0)
  expect(tool?.inputSchema).toBeDefined()

  const result = yield* host.callTool(
    server,
    target.credential,
    { name: target.expectedTool, inputSchema: tool?.inputSchema },
    {}
  )
  expect(result.kind).toBe("complete")
  if (result.kind !== "complete") return
  expect(property(result.result, "isError")).not.toBe(true)
  target.assertResult(result.result)
})
