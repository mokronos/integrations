import { describe, expect, it } from "@effect/vitest"
import { OAuthFailed } from "@integragents/contracts"
import { EventsRefused, failureDetails, McpError, SpecError } from "../src/errors.ts"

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

  it("leave a URL's credentials out of the message too", () => {
    const failures = [
      new SpecError({ source: "https://api.example.com/openapi.json?api_key=sk-live", detail: "HTTP 500" }),
      new EventsRefused({
        endpoint: "https://user:hunter2@mcp.example.com/mcp",
        method: "events/poll",
        refusal: "forbidden",
        code: -32024,
        detail: "no"
      })
    ]
    expect(failures.map((failure) => failureDetails(failure).match(/sk-live|hunter2/g))).toEqual([null, null])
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
