import { Effect, Option, Result, Schema } from "effect"
import { HttpBody, HttpClient, HttpClientResponse } from "effect/http"
import { McpError } from "../errors.ts"
import type { OAuthError } from "../errors.ts"
import type { Protocol } from "../oauth/protocol.ts"
import type { SessionPool } from "./session.ts"
import { hostOf, refusedDestination, transportCode } from "../unreachable.ts"
import { serviceName, slugify } from "@integragents/contracts"
import { parseJsonString, type Json } from "@integragents/contracts"
import { McpProbe } from "@integragents/contracts"
import { asMcpError, connectTimeout, failure, httpFailure, PROTOCOL_VERSION, requestMeta } from "./session.ts"

interface McpAuthority {
  readonly supportsDynamicRegistration: boolean
  readonly scopes: ReadonlyArray<string>
}

/** The authorization server the endpoint names, the way a connection will discover it. */
const inspectAuthority = (protocol: Protocol, endpoint: string): Effect.Effect<McpAuthority, OAuthError> =>
  protocol.discoverServer(endpoint).pipe(
    Effect.map((found) => ({
      supportsDynamicRegistration: found.server.registration_endpoint !== undefined,
      scopes:
        Option.getOrUndefined(found.challenge)?.scopes ?? Option.getOrUndefined(found.resource)?.scopes_supported ?? []
    }))
  )

const ServerInfo = Schema.Struct({
  name: Schema.String,
  title: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String)
})

const DiscoverResult = Schema.Struct({
  supportedVersions: Schema.Array(Schema.String),
  instructions: Schema.optional(Schema.String),
  _meta: Schema.optional(
    Schema.Struct({
      "io.modelcontextprotocol/serverInfo": Schema.optional(ServerInfo)
    })
  )
})

const decodeDiscoverResponse = Schema.decodeUnknownOption(Schema.Struct({ result: DiscoverResult }))

const lastEventData = (body: string): Option.Option<string> =>
  Option.fromNullishOr(
    body
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .pop()
  )

const unreachable = (endpoint: string, cause: unknown) =>
  asMcpError(
    endpoint,
    Option.none()
  )(
    Option.match(refusedDestination(cause), {
      onNone: () => failure("network", `could not reach ${hostOf(endpoint)}`, { diagnostic: transportCode(cause) }),
      onSome: (refused) => failure("network", refused.message)
    })
  )

const readBody = (
  endpoint: string,
  response: HttpClientResponse.HttpClientResponse
): Effect.Effect<Option.Option<Json>, McpError> =>
  response.text.pipe(
    Effect.catch((cause) => unreachable(endpoint, cause)),
    Effect.map((text) => {
      const payload =
        response.headers["content-type"]?.includes("text/event-stream") === true
          ? lastEventData(text)
          : Option.some(text)
      return Option.flatMap(payload, parseJsonString)
    })
  )

type Discovery =
  | { readonly kind: "auth" }
  | { readonly kind: "undescribed" }
  | { readonly kind: "described"; readonly result: typeof DiscoverResult.Type }

const probeDiscovery = (client: HttpClient.HttpClient, endpoint: string): Effect.Effect<Discovery, McpError> =>
  client
    .post(endpoint, {
      headers: {
        accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": PROTOCOL_VERSION,
        "Mcp-Method": "server/discover"
      },
      body: HttpBody.jsonUnsafe({
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
        params: { _meta: requestMeta }
      })
    })
    .pipe(
      Effect.catch((cause) => unreachable(endpoint, cause)),
      Effect.flatMap((response): Effect.Effect<Discovery, McpError> => {
        if (response.status === 401 || response.status === 403) return Effect.succeed({ kind: "auth" })
        if (response.status === 429 || response.status >= 500) {
          const failed = httpFailure(response.status, new globalThis.Headers(response.headers), Option.none())
          return asMcpError(endpoint, Option.some("server/discover"))(failed)
        }
        if (response.status >= 400) return Effect.succeed({ kind: "undescribed" })
        return Effect.map(readBody(endpoint, response), (body) =>
          Option.match(Option.flatMap(body, decodeDiscoverResponse), {
            onNone: () => ({ kind: "undescribed" }),
            onSome: ({ result }) => ({ kind: "described", result })
          })
        )
      }),
      // A server that takes the connection and never answers would otherwise hold discovery forever.
      Effect.timeoutOrElse({
        duration: connectTimeout,
        orElse: () =>
          asMcpError(endpoint, Option.some("server/discover"))(failure("timeout", "the server did not answer in time"))
      })
    )

const fallbackName = (endpoint: string): string => {
  const parsed = Option.getOrUndefined(Option.liftThrowable(() => new URL(endpoint))())
  return parsed === undefined ? endpoint : serviceName(parsed.hostname)
}

const describeProbe = (endpoint: string, probe: McpProbe) =>
  Schema.decodeUnknownEffect(McpProbe)(probe).pipe(
    Effect.mapError(
      (cause) => new McpError({ endpoint, reason: "protocol", detail: "Could not describe probe", cause })
    )
  )

const authorityFields = (authority: Option.Option<McpAuthority>) => ({
  requiresOAuth: Option.isSome(authority),
  supportsDynamicRegistration: Option.match(authority, {
    onNone: () => false,
    onSome: (found) => found.supportsDynamicRegistration
  }),
  scopes: Option.match(authority, {
    onNone: (): ReadonlyArray<string> => [],
    onSome: (found) => found.scopes
  })
})

/**
 * Older servers do not answer `server/discover`, so a legacy session is
 * the only way they describe themselves.
 */
const describeLegacySession = (sessions: SessionPool, endpoint: string) =>
  sessions.withClient({ endpoint, era: Option.some("legacy") }, Option.none(), (session) =>
    Effect.sync(() => ({
      serverName: session.client.getServerVersion()?.name ?? null,
      instructions: session.client.getInstructions() ?? null
    }))
  )

/** Failures that leave open whether a protected server offers OAuth, so it is not added as one that does not. */
const unansweredForNow: ReadonlySet<OAuthError["reason"]> = new Set(["unavailable", "timeout"])

/** What an endpoint says about itself before any credential is attached. */
export const probeServer = (client: HttpClient.HttpClient, protocol: Protocol, sessions: SessionPool) =>
  Effect.fnUntraced(function* (endpoint: string) {
    const [discovery, inspected] = yield* Effect.all(
      [probeDiscovery(client, endpoint), Effect.result(inspectAuthority(protocol, endpoint))],
      { concurrency: "unbounded" }
    )
    const name = fallbackName(endpoint)
    const slug = Option.getOrElse(slugify(name), () => "mcp")
    const ambientAuthority = Result.getSuccess(inspected)

    if (discovery.kind === "auth") {
      if (Result.isFailure(inspected) && unansweredForNow.has(inspected.failure.reason)) {
        return yield* new McpError({ endpoint, reason: "unavailable", detail: inspected.failure.detail })
      }
      return yield* describeProbe(endpoint, {
        connected: false,
        requiresAuthentication: true,
        ...authorityFields(ambientAuthority),
        name,
        slug,
        era: null,
        serverName: null,
        instructions: null
      })
    }

    const modern = discovery.kind === "described" && discovery.result.supportedVersions.includes(PROTOCOL_VERSION)
    const described = modern
      ? {
          serverName: discovery.result._meta?.["io.modelcontextprotocol/serverInfo"]?.name ?? null,
          instructions: discovery.result.instructions ?? null
        }
      : yield* describeLegacySession(sessions, endpoint)

    return yield* describeProbe(endpoint, {
      connected: true,
      requiresAuthentication: Option.isSome(ambientAuthority),
      ...authorityFields(ambientAuthority),
      name: described.serverName ?? name,
      slug: described.serverName === null ? slug : Option.getOrElse(slugify(described.serverName), () => slug),
      era: modern ? "modern" : "legacy",
      serverName: described.serverName,
      instructions: described.instructions
    })
  })
