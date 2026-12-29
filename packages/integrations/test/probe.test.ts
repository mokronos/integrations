import { describe, expect, it } from "@effect/vitest"
import { loopbackServer } from "@integragents/contracts/test-fixtures"
import { Effect, Option } from "effect"
import { decodeRequest, discovered, probe, services } from "./support/mcp-server.ts"

/** A stateless MCP endpoint, stopped when the test's scope ends. */
const startServer = (options: { readonly publishes: boolean; readonly scopes?: ReadonlyArray<string> }) =>
  loopbackServer(async (request) => {
    const { origin, pathname } = new URL(request.url)

    if (pathname.startsWith("/.well-known/oauth-protected-resource") && options.publishes) {
      return Response.json({
        resource: `${origin}/mcp`,
        authorization_servers: [origin],
        bearer_methods_supported: ["header"],
        scopes_supported: options.scopes ?? []
      })
    }

    if (pathname.startsWith("/.well-known/oauth-authorization-server") && options.publishes) {
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"]
      })
    }

    if (pathname !== "/mcp") return new Response("not found", { status: 404 })
    if (request.method !== "POST") return new Response(null, { status: 405 })

    const { id, method } = Option.getOrThrow(decodeRequest(await request.text()))
    return method === "server/discover"
      ? discovered(id, "StatelessServer", { tools: { listChanged: false } })
      : new Response(null, { status: 202 })
  }).pipe(Effect.map((origin) => `${origin}/mcp`))

describe("probing an MCP endpoint", () => {
  it.live("requires auth when the endpoint declares an authority, however it answers", () =>
    Effect.gen(function* () {
      const scope = "https://www.googleapis.com/auth/gmail.readonly"

      const found = yield* probe(yield* startServer({ publishes: true, scopes: [scope] }))

      expect(found.connected).toBe(true)
      expect(found.era).toBe("modern")
      expect(found.serverName).toBe("StatelessServer")
      expect(found.requiresAuthentication).toBe(true)
      expect(found.requiresOAuth).toBe(true)
      expect(found.scopes).toEqual([scope])
      expect(found.supportsDynamicRegistration).toBe(false)
    }).pipe(Effect.provide(services))
  )

  it.live("asks for nothing when the endpoint declares no authority", () =>
    Effect.gen(function* () {
      const found = yield* probe(yield* startServer({ publishes: false }))

      expect(found.connected).toBe(true)
      expect(found.requiresAuthentication).toBe(false)
      expect(found.requiresOAuth).toBe(false)
      expect(found.scopes).toEqual([])
    }).pipe(Effect.provide(services))
  )

  it.live("speaks 2026-07-28 to a server that refused the request's version and lists that one", () =>
    Effect.gen(function* () {
      const origin = yield* loopbackServer(() =>
        Response.json(
          { jsonrpc: "2.0", id: 1, error: { code: -32022, message: "", data: { supported: ["2026-07-28"] } } },
          { status: 400 }
        )
      )
      expect((yield* probe(`${origin}/mcp`)).era).toBe("modern")
    }).pipe(Effect.provide(services))
  )
})
