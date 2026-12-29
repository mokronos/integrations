import { describe, expect, it } from "@effect/vitest"
import { loopbackServer } from "@integragents/contracts/test-fixtures"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { searchIntegrations } from "../src/registry.ts"

describe("integration registry", () => {
  it.effect("browses the MCP servers with an empty query", () =>
    Effect.gen(function* () {
      const paths: Array<string> = []
      const registryUrl = yield* loopbackServer((request) => {
        const url = new URL(request.url)
        paths.push(url.pathname + url.search)
        return Response.json({
          results: [
            {
              domain: "example.com",
              name: "Example",
              description: "Example integration",
              surfaces: [
                { kind: "mcp", slug: "example-mcp", url: "https://example.com/mcp" },
                { kind: "openapi", slug: "example-api", url: "https://example.com/openapi.json" }
              ]
            },
            {
              domain: "nothing.example",
              name: "nothing.example",
              description: "No developer endpoints found"
            },
            {
              domain: "api.example",
              name: "Only an API",
              description: "An API without an MCP server",
              surfaces: [{ kind: "openapi", slug: "api", url: "https://api.example/openapi.json" }]
            }
          ]
        })
      })
      const response = yield* searchIntegrations({ q: "", limit: 100 }, { registryUrl }).pipe(
        Effect.provide(FetchHttpClient.layer)
      )

      expect(paths).toEqual(["/api/search?q=&kind=mcp&limit=100"])
      expect(response.results).toEqual([
        {
          domain: "example.com",
          name: "Example",
          description: "Example integration",
          servers: [{ slug: "example-mcp", url: "https://example.com/mcp" }]
        }
      ])
    })
  )

  it.effect("tells a registry that is down apart from a query it refused", () =>
    Effect.gen(function* () {
      const registryUrl = yield* loopbackServer(() => new Response("upstream down", { status: 503 }))
      const down = yield* Effect.flip(searchIntegrations({ q: "linear", limit: 5 }, { registryUrl }))
      const malformed = yield* Effect.flip(searchIntegrations({ q: " linear", limit: 5 }, { registryUrl }))

      expect(down).toMatchObject({ _tag: "RegistryUnavailable", reason: "status", status: 503, retryable: true })
      expect(malformed).toMatchObject({ _tag: "InvalidInput", field: "query", retryable: false })
    }).pipe(Effect.provide(FetchHttpClient.layer))
  )
})
