import { Effect, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import {
  IntegrationSearchQuery,
  IntegrationSearchResponse,
  IntegrationSearchServer,
  InvalidInput,
  RegistryUnavailable
} from "@integragents/contracts"

export interface SearchIntegrationsOptions {
  readonly registryUrl?: string
}

const integrationsRegistryUrl = "https://integrations.sh"

const RegistrySurface = Schema.Struct({
  kind: Schema.String,
  slug: Schema.String,
  url: Schema.optional(Schema.String)
})

const RegistrySearchResponse = Schema.Struct({
  results: Schema.Array(
    Schema.Struct({
      domain: Schema.String,
      name: Schema.String,
      description: Schema.String,
      surfaces: Schema.optional(Schema.Array(RegistrySurface))
    })
  )
})

const decodeSearch = Schema.decodeUnknownEffect(Schema.fromJsonString(RegistrySearchResponse))
const decodeQuery = Schema.decodeUnknownEffect(IntegrationSearchQuery)

const mcpServersOf = (surfaces: ReadonlyArray<typeof RegistrySurface.Type>): ReadonlyArray<IntegrationSearchServer> =>
  surfaces.flatMap(({ kind, slug, url }) => (kind === "mcp" && url !== undefined ? [{ slug, url }] : []))

const fetchText = Effect.fn("Registry.fetchText")((url: URL) =>
  HttpClient.get(url).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.text),
    Effect.mapError((failure) =>
      failure.reason._tag === "StatusCodeError"
        ? new RegistryUnavailable({ reason: "status", status: failure.reason.response.status })
        : failure.reason._tag === "TransportError"
          ? new RegistryUnavailable({ reason: "unreachable" })
          : new RegistryUnavailable({ reason: "unreadable" })
    )
  )
)

export const searchIntegrations = Effect.fn("Registry.search")(function* (
  query: IntegrationSearchQuery,
  options: SearchIntegrationsOptions = {}
) {
  const decoded = yield* decodeQuery(query).pipe(
    Effect.mapError((failure) => InvalidInput.fromSchemaError("query", failure))
  )
  const registryUrl = options.registryUrl ?? integrationsRegistryUrl

  const url = new URL("/api/search", registryUrl)
  url.searchParams.set("q", decoded.q)
  url.searchParams.set("kind", "mcp")
  if (decoded.limit !== undefined) url.searchParams.set("limit", String(decoded.limit))

  const body = yield* fetchText(url)
  const parsed = yield* decodeSearch(body).pipe(
    Effect.mapError(() => new RegistryUnavailable({ reason: "unreadable" }))
  )

  const results = parsed.results.flatMap(({ surfaces = [], ...result }) => {
    const servers = mcpServersOf(surfaces)
    return servers.length === 0 ? [] : [{ ...result, servers }]
  })
  return { query: decoded.q, results } satisfies IntegrationSearchResponse
})
