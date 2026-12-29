import { describe, expect, it } from "@effect/vitest"
import { mcpAuthMethods, openApiAuthMethods, requiresAuthentication } from "../src/catalog/auth-methods.ts"
import type { McpProbe } from "@integragents/contracts"

const probe = (overrides: Partial<McpProbe>): McpProbe => ({
  connected: true,
  requiresAuthentication: false,
  requiresOAuth: false,
  supportsDynamicRegistration: false,
  scopes: [],
  name: "Example",
  slug: "example",
  era: "modern",
  serverName: "Example",
  instructions: null,
  ...overrides
})

describe("MCP auth methods", () => {
  it("offers nothing to supply when the endpoint answers anonymously", () => {
    const methods = mcpAuthMethods(probe({}), "https://mcp.example.com/mcp")
    expect(methods).toHaveLength(1)
    expect(methods[0]?.kind).toBe("none")
    expect(requiresAuthentication(methods)).toBe(false)
  })

  it("offers OAuth first, with a bearer token as the alternative, even to a server that answers anonymously", () => {
    const methods = mcpAuthMethods(
      probe({
        requiresAuthentication: true,
        requiresOAuth: true,
        supportsDynamicRegistration: true,
        scopes: ["read"]
      }),
      "https://mcp.linear.app/mcp"
    )
    expect(methods[0]?.kind).toBe("oauth")
    expect(methods[0]?.oauth?.discoveryUrl).toBe("https://mcp.linear.app/mcp")
    expect(methods[0]?.oauth?.supportsDynamicRegistration).toBe(true)
    expect(methods[0]?.oauth?.scopes).toEqual(["read"])
    expect(methods.map((method) => method.template)).toEqual(["oauth2", "bearer", "headers"])
    expect(requiresAuthentication(methods)).toBe(true)
  })

  it("falls back to a bearer token when the wall is not an OAuth one", () => {
    const methods = mcpAuthMethods(
      probe({ connected: false, requiresAuthentication: true }),
      "https://mcp.example.com/mcp"
    )
    expect(methods.map((method) => method.template)).toEqual(["bearer", "headers"])
    expect(methods[0]?.kind).toBe("header")
    expect(methods[0]?.placements?.[0]).toEqual({
      carrier: "header",
      name: "Authorization",
      prefix: "Bearer "
    })
  })
})

describe("OpenAPI auth methods", () => {
  it.each([
    ["an API key in a cookie", { type: "apiKey", in: "cookie", name: "session" }],
    ["digest authentication", { type: "http", scheme: "digest" }],
    [
      "an OAuth flow without a token endpoint",
      { type: "oauth2", flows: { implicit: { authorizationUrl: "https://a.example", scopes: {} } } }
    ]
  ])("offers nothing for %s", (_, scheme) => {
    expect(openApiAuthMethods([["scheme", scheme]]).map(({ kind }) => kind)).toEqual(["none"])
  })
})
