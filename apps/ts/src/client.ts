import { Duration, Effect, Schema } from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import type { HttpClientResponse } from "effect/http"
import { HttpApiClient } from "effect/http-api"
// The definition alone: importing the package index would pull the server
// — handlers, store, MCP — into every consumer of this client.
import { AgentApi } from "@integragents/gateway-api/agent-definition"
import {
  Connection,
  GatewayIncompatible,
  GatewayMetadata,
  gatewayProtocolVersion,
  GatewayUnavailable,
  protocolVersionHeader,
  UnexpectedResponse,
  Integration,
  IntegrationDiscovery,
  IntegrationOverview,
  IntegrationSearchResponse,
  IntegrationValidationReport,
  Tool,
  ToolSummary
} from "@integragents/contracts"

export type GatewayCredential =
  /** A client API key, presented as a bearer token. */
  | { readonly apiKey: string }
  /** An operator sign-in, presented as the session cookie the dashboard uses. */
  | { readonly sessionToken: string }

export type GatewayClientOptions = { readonly url: string } & GatewayCredential

const authorize = (options: GatewayClientOptions) =>
  "apiKey" in options
    ? HttpClientRequest.setHeader("authorization", `Bearer ${options.apiKey}`)
    : HttpClientRequest.setHeaders({
        cookie: `integrations_session=${options.sessionToken}`,
        origin: options.url
      })

const decodeGatewayMetadata = Schema.decodeUnknownEffect(GatewayMetadata)

export const readGatewayMetadata = Effect.fn("GatewayClient.readMetadata")(function* (
  url: string
): Effect.fn.Return<
  GatewayMetadata,
  GatewayIncompatible | GatewayUnavailable | UnexpectedResponse,
  HttpClient.HttpClient
> {
  const base = url.replace(/\/+$/, "")
  const metadataUrl = `${base}/v1/metadata`
  const response = yield* HttpClient.get(metadataUrl).pipe(
    Effect.mapError((cause) => new GatewayUnavailable({ url: base, detail: cause.message }))
  )
  if (response.status >= 500) {
    return yield* new GatewayUnavailable({ url: base, detail: `it answered HTTP ${response.status}` })
  }
  if (response.status < 200 || response.status >= 300) {
    return yield* new UnexpectedResponse({ method: "GET", url: metadataUrl, status: response.status })
  }
  const metadata = yield* response.json.pipe(
    Effect.flatMap(decodeGatewayMetadata),
    Effect.mapError(() => new UnexpectedResponse({ method: "GET", url: metadataUrl, status: response.status }))
  )
  if (metadata.protocolVersion !== gatewayProtocolVersion) {
    return yield* new GatewayIncompatible({ expected: gatewayProtocolVersion, received: metadata.protocolVersion })
  }
  return metadata
})

/**
 * Where calls go and what each carries: the credential, and the protocol this
 * client speaks. A short process passes it to `HttpApiClient.endpoint` with
 * `AgentApi`, which builds the one endpoint it calls and none of the others.
 */
export interface GatewayTransport {
  readonly baseUrl: string
  readonly httpClient: HttpClient.HttpClient
}

const attemptsWhenRateLimited = 3

/** A rate-limited call never ran, so it is made again once the gateway says there is room. */
const waitOutRateLimit = <E, R>(
  send: Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>,
  attempts = attemptsWhenRateLimited
): Effect.Effect<HttpClientResponse.HttpClientResponse, E, R> =>
  Effect.flatMap(send, (response) => {
    const seconds = Number(response.headers["retry-after"])
    return response.status === 429 && Number.isFinite(seconds) && attempts > 1
      ? Effect.andThen(Effect.sleep(Duration.seconds(seconds)), waitOutRateLimit(send, attempts - 1))
      : Effect.succeed(response)
  })

export const gatewayTransport = (
  options: GatewayClientOptions
): Effect.Effect<GatewayTransport, never, HttpClient.HttpClient> =>
  Effect.map(HttpClient.HttpClient, (http) => ({
    baseUrl: options.url.replace(/\/+$/, ""),
    httpClient: http.pipe(
      HttpClient.mapRequest(authorize(options)),
      HttpClient.mapRequest(HttpClientRequest.setHeader(protocolVersionHeader, String(gatewayProtocolVersion))),
      HttpClient.transformResponse((send) => waitOutRateLimit(send))
    )
  }))

/**
 * Every endpoint agents call, derived from the API definition the gateway
 * serves. Request shapes, response decoding, and the error each route can
 * return all come from that one description rather than being restated here.
 */
export type GatewayEndpoints = Effect.Success<ReturnType<typeof makeEndpoints>>

const makeEndpoints = (transport: GatewayTransport) => HttpApiClient.makeWith(AgentApi, transport)

export interface GatewayClient extends GatewayEndpoints {
  readonly url: string
  readonly metadata: Effect.Effect<GatewayMetadata, GatewayIncompatible | GatewayUnavailable | UnexpectedResponse>
  readonly health: Effect.Effect<boolean>
}

export const makeGatewayClient = Effect.fn("GatewayClient.make")(function* (
  options: GatewayClientOptions
): Effect.fn.Return<GatewayClient, never, HttpClient.HttpClient> {
  const http = yield* HttpClient.HttpClient
  const transport = yield* gatewayTransport(options)
  const metadata = readGatewayMetadata(transport.baseUrl).pipe(Effect.provideService(HttpClient.HttpClient, http))
  return {
    ...(yield* makeEndpoints(transport)),
    url: transport.baseUrl,
    metadata,
    health: Effect.match(metadata, { onFailure: () => false, onSuccess: () => true })
  }
})

export {
  AgentApi,
  Connection,
  GatewayMetadata,
  gatewayProtocolVersion,
  Integration,
  IntegrationDiscovery,
  IntegrationOverview,
  IntegrationSearchResponse,
  IntegrationValidationReport,
  Tool,
  ToolSummary
}
