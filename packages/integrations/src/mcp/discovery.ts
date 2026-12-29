import { Effect, Option, Result, Schema } from "effect"
import { ProtocolErrorCode } from "@modelcontextprotocol/client"
import { HttpBody, HttpClient, HttpClientResponse } from "effect/http"
import { McpError } from "../errors.ts"
import type { OAuthError } from "../errors.ts"
import type { Protocol } from "../oauth/protocol.ts"
import type { SessionPool } from "./session.ts"
import { hostOf, refusedDestination, transportCode } from "../unreachable.ts"
import { serviceName, slugify } from "@integragents/contracts"
import { parseJsonString, type Json } from "@integragents/contracts"
import type { McpEra, McpProbe } from "@integragents/contracts"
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

const DiscoverResult = Schema.Struct({
  supportedVersions: Schema.Array(Schema.String),
  instructions: Schema.optional(Schema.String),
  _meta: Schema.optional(
    Schema.Struct({
      "io.modelcontextprotocol/serverInfo": Schema.optional(Schema.Struct({ name: Schema.String }))
    })
  )
})

const decodeDiscoverResponse = Schema.decodeUnknownOption(Schema.Struct({ result: DiscoverResult }))

/** A server that turned the request's version down and says which it speaks. */
const decodeSupportedVersions = Schema.decodeUnknownOption(
  Schema.Struct({
    error: Schema.Struct({
      code: Schema.Literal(ProtocolErrorCode.UnsupportedProtocolVersion),
      data: Schema.Struct({ supported: Schema.Array(Schema.String) })
    })
  })
)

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
  /** A 403 that asks for no sign-in itself; it stands for one only where the endpoint names an authority. */
  | { readonly kind: "denied"; readonly failure: McpError }
  | {
      readonly kind: "described"
      readonly era: McpEra
      readonly serverName: string | null
      readonly instructions: string | null
    }

const denied = (failed: Effect.Effect<never, McpError>): Effect.Effect<Discovery> =>
  Effect.map(Effect.flip(failed), (failure) => ({ kind: "denied", failure }))

/** Undefined when the server has no answer in the current protocol. */
type ModernDiscovery = Discovery | undefined

const modernDiscovery = (result: typeof DiscoverResult.Type): ModernDiscovery =>
  result.supportedVersions.includes(PROTOCOL_VERSION)
    ? {
        kind: "described",
        era: "modern",
        serverName: result._meta?.["io.modelcontextprotocol/serverInfo"]?.name ?? null,
        instructions: result.instructions ?? null
      }
    : undefined

const probeDiscovery = (client: HttpClient.HttpClient, endpoint: string): Effect.Effect<ModernDiscovery, McpError> =>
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
      Effect.flatMap((response): Effect.Effect<ModernDiscovery, McpError> => {
        const challenged = /\bBearer\b/i.test(response.headers["www-authenticate"] ?? "")
        if (response.status === 401 || (response.status === 403 && challenged)) {
          return Effect.succeed({ kind: "auth" })
        }
        if (response.status === 403 || response.status === 429 || response.status >= 500) {
          const failed = asMcpError(
            endpoint,
            Option.some("server/discover")
          )(httpFailure(response.status, new globalThis.Headers(response.headers), Option.none()))
          return response.status === 403 ? denied(failed) : failed
        }
        if (response.status >= 400) {
          return Effect.map(readBody(endpoint, response), (body) =>
            Option.match(Option.flatMap(body, decodeSupportedVersions), {
              onNone: () => undefined,
              onSome: ({ error }) => modernDiscovery({ supportedVersions: error.data.supported })
            })
          )
        }
        return Effect.map(readBody(endpoint, response), (body) =>
          Option.match(Option.flatMap(body, decodeDiscoverResponse), {
            onNone: () => undefined,
            onSome: ({ result }) => modernDiscovery(result)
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
 * Older servers do not answer `server/discover`, so a legacy session is the only way they describe themselves. Some
 * turn the version down before they ask who is there, and ask for a sign-in only here.
 */
const describeLegacySession = (sessions: SessionPool, endpoint: string): Effect.Effect<Discovery, McpError> =>
  sessions
    .withClient({ endpoint, era: Option.some("legacy") }, Option.none(), (session) =>
      Effect.sync((): Discovery => ({
        kind: "described",
        era: "legacy",
        serverName: session.client.getServerVersion()?.name ?? null,
        instructions: session.client.getInstructions() ?? null
      }))
    )
    .pipe(
      Effect.catch((failed): Effect.Effect<Discovery, McpError> => {
        if (failed.status === 401 || failed.reason === "forbidden") return Effect.succeed({ kind: "auth" })
        return failed.status === 403 ? denied(Effect.fail(failed)) : Effect.fail(failed)
      })
    )

/** Failures that leave open whether a protected server offers OAuth, so it is not added as one that does not. */
const unansweredForNow: ReadonlySet<OAuthError["reason"]> = new Set(["unavailable", "timeout"])

/** What an endpoint says about itself before any credential is attached. */
export const probeServer = (client: HttpClient.HttpClient, protocol: Protocol, sessions: SessionPool) =>
  Effect.fnUntraced(function* (endpoint: string): Effect.fn.Return<McpProbe, McpError> {
    const [modern, inspected] = yield* Effect.all(
      [probeDiscovery(client, endpoint), Effect.result(inspectAuthority(protocol, endpoint))],
      { concurrency: "unbounded" }
    )
    const name = serviceName(new URL(endpoint).hostname)
    const slug = Option.getOrElse(slugify(name), () => "mcp")
    const ambientAuthority = Result.getSuccess(inspected)

    const discovery = modern ?? (yield* describeLegacySession(sessions, endpoint))
    if (discovery.kind !== "described") {
      if (Result.isFailure(inspected) && unansweredForNow.has(inspected.failure.reason)) {
        return yield* new McpError({ endpoint, reason: "unavailable", detail: inspected.failure.detail })
      }
      if (discovery.kind === "denied" && Option.isNone(ambientAuthority)) return yield* discovery.failure
      return {
        connected: false,
        requiresAuthentication: true,
        ...authorityFields(ambientAuthority),
        name,
        slug,
        era: null,
        serverName: null,
        instructions: null
      }
    }

    return {
      connected: true,
      requiresAuthentication: Option.isSome(ambientAuthority),
      ...authorityFields(ambientAuthority),
      name: discovery.serverName ?? name,
      slug: discovery.serverName === null ? slug : Option.getOrElse(slugify(discovery.serverName), () => slug),
      era: discovery.era,
      serverName: discovery.serverName,
      instructions: discovery.instructions
    }
  })
