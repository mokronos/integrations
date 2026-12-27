import { describe, expect, it } from "@effect/vitest"
import { Effect, Option } from "effect"
import { property } from "@integragents/contracts"
import { services } from "../../support/mcp-server.ts"
import { verifyMcpConformance } from "../support/mcp-conformance.ts"

const enabled = process.env["RUN_REMOTE_INTEGRATION_TESTS"] === "1"
const remoteDescribe = enabled ? describe : describe.skip

remoteDescribe("remote MCP conformance", () => {
  const githubToken = process.env["INTEGRATIONS_TEST_GITHUB_TOKEN"]?.trim() || undefined

  it.live.runIf(githubToken !== undefined)("GitHub's hosted MCP server", () =>
    verifyMcpConformance({
      endpoint: "https://api.githubcopilot.com/mcp/",
      credential: Option.some({
        headerName: "Authorization",
        headerValue: `Bearer ${githubToken ?? ""}`
      }),
      expectedTool: "get_me",
      assertResult: (result) => expect(Array.isArray(property(result, "content"))).toBe(true)
    }).pipe(Effect.provide(services))
  )

  const ownedEndpoint = process.env["INTEGRATIONS_TEST_MCP_URL"]?.trim() || undefined

  it.live.runIf(ownedEndpoint !== undefined)("the project-owned authless MCP reference deployment", () =>
    verifyMcpConformance({
      endpoint: ownedEndpoint ?? "",
      credential: Option.none(),
      expectedTool: "reference_status",
      assertResult: (result) => expect(Array.isArray(property(result, "content"))).toBe(true)
    }).pipe(Effect.provide(services))
  )
})
