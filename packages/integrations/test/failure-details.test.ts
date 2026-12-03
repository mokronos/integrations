import { describe, expect, it } from "@effect/vitest"
import { OAuthFailed } from "@integragents/contracts"
import { failureDetails, McpError } from "../src/errors.ts"

class RequestFailed extends Error {
  readonly code = "ECONNREFUSED"
  readonly request = {
    url: "https://mcp.example.com/mcp",
    headers: { authorization: "Bearer live-token", accept: "application/json" }
  }
  readonly apiKey = "sk-live"
}

describe("failure details", () => {
  it("report every field of a failure and of each cause under it, leaving out credentials", () => {
    const failure = new McpError({
      endpoint: "https://user:hunter2@mcp.example.com/mcp?workspace=7&access_token=abc",
      reason: "network",
      detail: "could not reach mcp.example.com",
      cause: new TypeError("fetch failed", { cause: new RequestFailed("connect ECONNREFUSED 127.0.0.1:443") })
    })

    expect(failureDetails(failure).split("\n")).toEqual([
      "McpError: MCP server mcp.example.com: could not reach mcp.example.com",
      "  endpoint: https://user:redacted@mcp.example.com/mcp?workspace=7&access_token=redacted",
      "  reason: network",
      "  detail: could not reach mcp.example.com",
      "caused by TypeError: fetch failed",
      "caused by Error: connect ECONNREFUSED 127.0.0.1:443",
      "  code: ECONNREFUSED",
      '  request: {"url":"https://mcp.example.com/mcp","headers":{"authorization":"(redacted)","accept":"application/json"}}',
      "  apiKey: (redacted)"
    ])
  })

  it("give a presented failure's hint, and stop following a cause that loops", () => {
    const looping = new Error("again")
    looping.cause = looping
    const failure = new OAuthFailed({
      integration: "linear",
      stage: "refresh",
      reason: "reconnect_required",
      detail: "The provider refused the refresh"
    })

    expect(failureDetails(failure).split("\n").slice(0, 2)).toEqual([
      "OAuthFailed: OAuth for linear failed at refresh: The provider refused the refresh",
      "  hint: Connect the integration again"
    ])
    expect(failureDetails(looping).split("\n")).toHaveLength(8)
  })
})
