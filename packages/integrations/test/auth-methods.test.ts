import { describe, expect, it } from "@effect/vitest"
import { mcpAuthMethods, requiresAuthentication } from "../src/catalog/auth-methods.ts"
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
})
