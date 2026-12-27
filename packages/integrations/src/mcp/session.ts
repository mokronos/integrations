import {
  Client,
  InsufficientScopeError,
  ProtocolError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  SSEClientTransport,
  SseError,
  StreamableHTTPClientTransport,
  UnauthorizedError
} from "@modelcontextprotocol/client"
import type { FetchLike, VersionNegotiationMode } from "@modelcontextprotocol/client"
import { Clock, Context, Data, Duration, Effect, Exit, Option, Predicate, Schema, Scope } from "effect"
import { McpError } from "../errors.ts"
import type { McpFailureReason } from "../errors.ts"
import { DestinationRefused, gatewayUserAgent } from "../egress/egress.ts"
import { hostOf, refusedDestination, transportCode } from "../unreachable.ts"
import { Base64 } from "effect/encoding"
import {
  asJson,
  gatewayVersion,
  mcpAppMimeType,
  mcpAppsExtension,
  mcpEventsExtension,
  utf8Bytes,
  whenPresent,
  whenTrue
} from "@integragents/contracts"
import type { Json, McpEra } from "@integragents/contracts"
import { legacyElicitationAnswer } from "./unrelayable-input.ts"
import { tracedFetch } from "@integragents/observability"

export const PROTOCOL_VERSION = "2026-07-28"

const clientInfo = { name: gatewayUserAgent, version: gatewayVersion }

export const requestMeta = {
  "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientInfo": clientInfo,
  "io.modelcontextprotocol/clientCapabilities": {}
} as const

/** How long a server may take to connect, or to answer a request that only probes it. */
export const connectTimeout = Duration.seconds(30)
const cleanupTimeout = Duration.seconds(1)

export interface McpCredential {
  readonly headerName: string
  readonly headerValue: string
}

const credentialHeaders = (credential: Option.Option<McpCredential>): Record<string, string> =>
  Option.match(credential, {
    onNone: () => ({}),
    onSome: (present) => ({ [present.headerName]: present.headerValue })
  })

export interface McpServer {
  readonly endpoint: string
  readonly era: Option.Option<McpEra>
}

const negotiation = (era: Option.Option<McpEra>): VersionNegotiationMode =>
  Option.match(era, {
    onNone: () => "auto",
    onSome: (known) => (known === "modern" ? { pin: PROTOCOL_VERSION } : "legacy")
  })

const excerptLimit = 600

const excerpt = (text: string): string => (text.length <= excerptLimit ? text : `${text.slice(0, excerptLimit)}…`)

const ErrorBody = Schema.Union([
  Schema.Struct({ message: Schema.String }),
  Schema.Struct({ error: Schema.String }),
  Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })
])
const decodeErrorBody = Schema.decodeUnknownOption(Schema.fromJsonString(ErrorBody))

/** The message a JSON error body was written to carry; any other body says nothing. */
const providerMessage = (text: string): Option.Option<string> =>
  Option.map(decodeErrorBody(text), (body) =>
    "message" in body ? body.message : Predicate.isString(body.error) ? body.error : body.error.message
  )

/** What the last request on a session learned about the server, apart from the SDK's error text. */
type Exchange =
  | {
      readonly kind: "rejected"
      readonly status: number
      readonly headers: globalThis.Headers
      readonly message: Option.Option<string>
    }
  | { readonly kind: "unreachable"; readonly code: Option.Option<string> }
  | { readonly kind: "blocked"; readonly detail: string }

interface ExchangeLog {
  last: Option.Option<Exchange>
}

class CrossOriginRequest extends Error {
  constructor(readonly origin: string) {
    super(`the session tried to reach ${origin}, outside the endpoint's origin`)
    this.name = "CrossOriginRequest"
  }
}

const recordFailure =
  (log: ExchangeLog, init: RequestInit | undefined) =>
  (cause: unknown): never => {
    if (init?.signal?.aborted !== true) {
      log.last = Option.some(
        Option.match(refusedDestination(cause), {
          onNone: (): Exchange => ({ kind: "unreachable", code: transportCode(cause) }),
          onSome: (refused): Exchange => ({ kind: "blocked", detail: refused.message })
        })
      )
    }
    throw cause
  }

const NamedRequest = Schema.Struct({
  method: Schema.String,
  params: Schema.optional(Schema.Struct({ name: Schema.optional(Schema.String) }))
})
const decodeNamedRequest = Schema.decodeUnknownOption(Schema.fromJsonString(NamedRequest))

/** A header value as SEP-2243 carries it: plain when it is safe ASCII, otherwise the base64 sentinel. */
const headerValue = (value: string): string =>
  value.length > 0 && value === value.trim() && /^[\x20-\x7e]*$/.test(value) && !value.startsWith("=?base64?")
    ? value
    : `=?base64?${Base64.encode(utf8Bytes(value))}?=`

/**
 * The `Mcp-Name` an `events/*` request must carry (SEP-3415): its event
 * name. The SDK sets it only for the core methods it knows.
 */
const eventName = (body: RequestInit["body"]): Option.Option<string> =>
  Predicate.isString(body)
    ? Option.flatMap(decodeNamedRequest(body), (request) =>
        request.method.startsWith("events/") ? Option.fromNullishOr(request.params?.name) : Option.none()
      )
    : Option.none()

/**
 * The transport's `fetch`: only the endpoint's origin, a default User-Agent,
 * the routing header of an extension request, and a record of how the last
 * POST was turned down, since the SDK reports that as text that may embed the
 * response body.
 */
const sessionFetch =
  (endpoint: URL, send: FetchLike, log: ExchangeLog): FetchLike =>
  async (url, init) => {
    const target = new URL(url)
    if (target.origin !== endpoint.origin) throw new CrossOriginRequest(target.origin)
    const method = (init?.method ?? "GET").toUpperCase()
    if (method === "POST") log.last = Option.none()
    const headers = new globalThis.Headers(init?.headers)
    if (!headers.has("user-agent")) headers.set("user-agent", gatewayUserAgent)
    const named = method === "POST" && !headers.has("mcp-name") ? eventName(init?.body) : Option.none()
    if (Option.isSome(named)) headers.set("mcp-name", headerValue(named.value))
    const response = await send(target, { ...init, headers }).catch(recordFailure(log, init))
    if (method !== "POST" || response.status < 400) return response
    const text = await response.text()
    log.last = Option.some({
      kind: "rejected",
      status: response.status,
      headers: response.headers,
      message: providerMessage(text)
    })
    return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers })
  }

/** A JSON-RPC error the server answered with. */
export interface RpcRefusal {
  readonly code: number
  readonly message: string
  readonly data: Option.Option<Json>
}

export class SessionFailure extends Data.TaggedError("SessionFailure")<{
  readonly reason: McpFailureReason
  readonly detail: string
  readonly status: Option.Option<number>
  /** The server's own answer, which the caller can act on. */
  readonly refusal: Option.Option<string>
  /** For spans and logs only: an errno-style code or the SDK's error class. */
  readonly diagnostic: Option.Option<string>
  /** What an `insufficient_scope` challenge said the call needs. */
  readonly requiredScopes: ReadonlyArray<string>
  /** The JSON-RPC error, when the server answered with one. */
  readonly rpc: Option.Option<RpcRefusal>
}> {}

export const failure = (
  reason: McpFailureReason,
  detail: string,
  fields: {
    readonly status?: number
    readonly refusal?: string
    readonly diagnostic?: Option.Option<string>
    readonly requiredScopes?: ReadonlyArray<string>
    readonly rpc?: RpcRefusal
  } = {}
) =>
  new SessionFailure({
    reason,
    detail,
    status: Option.fromNullishOr(fields.status),
    refusal: Option.fromNullishOr(fields.refusal),
    diagnostic: fields.diagnostic ?? Option.none(),
    requiredScopes: fields.requiredScopes ?? [],
    rpc: Option.fromNullishOr(fields.rpc)
  })

const rateLimited = (headers: globalThis.Headers): boolean => {
  const retry = headers.get("retry-after")
  return (
    headers.get("x-ratelimit-remaining") === "0" ||
    (retry !== null && (/^\d+$/.test(retry) || !Number.isNaN(Date.parse(retry))))
  )
}

const insufficientScope = (headers: globalThis.Headers): boolean =>
  /\bBearer\b.*\berror="insufficient_scope"/i.test(headers.get("www-authenticate") ?? "")

const scopesOf = (scope: string | undefined): ReadonlyArray<string> =>
  (scope ?? "").split(/\s+/).filter((token) => token.length > 0)

/** The `scope` a Bearer challenge names: what the resource server wants the token to carry. */
const challengedScopes = (headers: globalThis.Headers): ReadonlyArray<string> =>
  scopesOf(/\bscope="([^"]*)"/i.exec(headers.get("www-authenticate") ?? "")?.[1])

const scopeRefusal = (status: number, requiredScopes: ReadonlyArray<string>) =>
  failure("forbidden", "the credential lacks a permission this needs (HTTP 403)", { status, requiredScopes })

export const httpFailure = (
  status: number,
  headers: globalThis.Headers,
  message: Option.Option<string>
): SessionFailure => {
  if (status === 401) return failure("unauthorized", "the server rejected the credential (HTTP 401)", { status })
  if (status === 429 || (status === 403 && rateLimited(headers))) {
    return failure("rate_limited", `the server is rate limiting requests (HTTP ${status})`, { status })
  }
  if (status === 403) {
    return insufficientScope(headers)
      ? scopeRefusal(status, challengedScopes(headers))
      : failure("rejected", "the server denied access (HTTP 403)", { status })
  }
  if (status >= 500) return failure("unavailable", `the server failed (HTTP ${status})`, { status })
  return Option.match(message, {
    onNone: () => failure("rejected", `the server rejected the request (HTTP ${status})`, { status }),
    onSome: (said) =>
      failure("refused", `the server refused it (HTTP ${status}): ${excerpt(said)}`, {
        status,
        refusal: excerpt(said)
      })
  })
}

const sdkName = (cause: unknown): string =>
  cause instanceof SdkError ? `${cause.name} ${cause.code}` : cause instanceof Error ? cause.name : "a non-error value"

const isAbort = (cause: unknown): boolean =>
  cause instanceof Error && (cause.name === "AbortError" || cause.name === "TimeoutError")

/**
 * Turns whatever the SDK threw into a reason. Only structure is read: status
 * codes, headers, error classes and a JSON-RPC error's own message. The SDK's
 * other messages can embed response bodies, so none of them is copied.
 */
const classify =
  (host: string, log: ExchangeLog) =>
  (cause: unknown): SessionFailure => {
    if (cause instanceof ProtocolError) {
      const said = cause.message.trim()
      return failure(
        "refused",
        `the server refused it (JSON-RPC ${cause.code})${said.length === 0 ? "" : `: ${excerpt(said)}`}`,
        {
          refusal: said.length === 0 ? `The server refused the call (JSON-RPC ${cause.code})` : excerpt(said),
          rpc: {
            code: cause.code,
            message: excerpt(said),
            data: cause.data === undefined ? Option.none() : Option.some(asJson(cause.data))
          }
        }
      )
    }
    const recorded = Option.getOrUndefined(log.last)
    if (recorded !== undefined) {
      switch (recorded.kind) {
        case "rejected":
          return httpFailure(recorded.status, recorded.headers, recorded.message)
        case "unreachable":
          return failure("network", `could not reach ${host}`, { diagnostic: recorded.code })
        case "blocked":
          return failure("network", recorded.detail)
      }
    }
    const none = new globalThis.Headers()
    if (cause instanceof UnauthorizedError) return httpFailure(401, none, Option.none())
    if (cause instanceof InsufficientScopeError) return scopeRefusal(403, scopesOf(cause.requiredScope))
    if (cause instanceof SdkHttpError) return httpFailure(cause.status, none, Option.none())
    if (cause instanceof SseError && cause.code !== undefined) return httpFailure(cause.code, none, Option.none())
    if ((cause instanceof SdkError && cause.code === SdkErrorCode.RequestTimeout) || isAbort(cause)) {
      return failure("timeout", "the server did not answer in time")
    }
    if (cause instanceof DestinationRefused) return failure("network", cause.message)
    if (cause instanceof CrossOriginRequest) return failure("protocol", cause.message)
    return failure("protocol", `the server's answer was not usable MCP (${sdkName(cause)})`, {
      diagnostic: Option.some(sdkName(cause))
    })
  }

export const asMcpError = (endpoint: string, phase: Option.Option<string>) => (failed: SessionFailure) =>
  Effect.gen(function* () {
    if (Option.isSome(failed.diagnostic)) {
      yield* Effect.annotateCurrentSpan({ "mcp.failure.reason": failed.reason, "error.type": failed.diagnostic.value })
      if (failed.reason === "network") {
        yield* Effect.logWarning("MCP endpoint unreachable").pipe(
          Effect.annotateLogs({
            "server.address": hostOf(endpoint),
            "error.code": failed.diagnostic.value
          })
        )
      }
    }
    return yield* new McpError({
      endpoint,
      reason: failed.reason,
      detail: Option.match(phase, { onNone: () => failed.detail, onSome: (name) => `${name}: ${failed.detail}` }),
      ...whenPresent("status", Option.getOrUndefined(failed.status)),
      ...whenTrue(failed.requiredScopes.length > 0, () => ({ requiredScopes: failed.requiredScopes }))
    })
  })

/** A handshake that failed, the only failure that may be retried over the other transport. */
class ConnectFailure extends Data.TaggedError("ConnectFailure")<{ readonly failure: SessionFailure }> {}

export interface Session {
  readonly client: Client
  /** `signal` aborts when the effect is interrupted, so a cancelled call closes its upstream request too. */
  readonly run: <A>(request: (client: Client, signal: AbortSignal) => Promise<A>) => Effect.Effect<A, SessionFailure>
  /** What a 2025-era server asked by pushing `elicitation/create`, each declined. */
  readonly declined: ReadonlyArray<string>
}

/** A session with what the pool needs to lend it out again. */
interface PooledSession extends Session {
  /** Forgets the previous use: its declined questions, its failures and the span its requests belonged to. */
  readonly renew: (context: Context.Context<never>) => void
  /** Whether the server has said it no longer knows this session, before doing what was asked. */
  readonly forgotten: () => boolean
}

type TransportKind = "streamable-http" | "sse"

const release = (client: Client, transport: StreamableHTTPClientTransport | SSEClientTransport) =>
  Effect.gen(function* () {
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId !== undefined) {
      yield* Effect.tryPromise(() => transport.terminateSession()).pipe(Effect.timeout(cleanupTimeout), Effect.ignore)
    }
    yield* Effect.tryPromise(() => client.close()).pipe(Effect.timeout(cleanupTimeout), Effect.ignore)
  })

const openSession = (
  send: FetchLike,
  server: McpServer,
  credential: Option.Option<McpCredential>,
  kind: TransportKind
): Effect.Effect<PooledSession, ConnectFailure, Scope.Scope> =>
  Effect.gen(function* () {
    const endpoint = URL.parse(server.endpoint)
    if (endpoint === null) {
      return yield* new ConnectFailure({ failure: failure("protocol", "the endpoint is not a URL") })
    }
    let context = yield* Effect.context<never>()
    const log: ExchangeLog = { last: Option.none() }
    const fetch = sessionFetch(endpoint, (url, init) => tracedFetch(context, send)(url, init), log)
    const requestInit = { headers: credentialHeaders(credential) }
    const declined: Array<string> = []
    const { client, transport } = yield* Effect.acquireRelease(
      Effect.sync(() => ({
        client: new Client(clientInfo, {
          capabilities: {
            elicitation: { form: {}, url: {} },
            // The gateway relays App views to the hosts that render them, so a server that lists its UI tools only for such clients lists them.
            // Events: the gateway polls and subscribes webhooks for the application embedding it.
            extensions: { [mcpAppsExtension]: { mimeTypes: [mcpAppMimeType] }, [mcpEventsExtension]: {} }
          },
          inputRequired: { autoFulfill: false },
          versionNegotiation: { mode: kind === "sse" ? "legacy" : negotiation(server.era) }
        }),
        transport:
          kind === "sse"
            ? new SSEClientTransport(endpoint, { requestInit, fetch })
            : new StreamableHTTPClientTransport(endpoint, { requestInit, fetch })
      })),
      ({ client, transport }) => release(client, transport)
    )
    client.setRequestHandler("elicitation/create", async (request) => {
      declined.push(request.params.message)
      return legacyElicitationAnswer
    })
    const run = <A>(request: (client: Client, signal: AbortSignal) => Promise<A>) =>
      Effect.tryPromise({ try: (signal) => request(client, signal), catch: classify(endpoint.host, log) })
    yield* run((session) => session.connect(transport)).pipe(
      Effect.timeoutOrElse({
        duration: connectTimeout,
        orElse: () => Effect.fail(failure("timeout", "the server did not finish connecting in time"))
      }),
      Effect.mapError((failed) => new ConnectFailure({ failure: failed })),
      Effect.withSpan("McpClient.connect", { attributes: { "mcp.transport": kind } })
    )
    return {
      client,
      run,
      declined,
      renew: (next) => {
        context = next
        declined.length = 0
        log.last = Option.none()
      },
      forgotten: () =>
        transport instanceof StreamableHTTPClientTransport &&
        transport.sessionId !== undefined &&
        Option.exists(log.last, (last) => last.kind === "rejected" && last.status === 404)
    }
  })

const fallsBackToSse = (failed: ConnectFailure): boolean =>
  Option.exists(failed.failure.status, (status) => status === 404 || status === 405)

/** How long an unused session is kept for the next operation on the same server with the same credential. */
const idleSession = Duration.seconds(60)
const idleSessionsPerServer = 4

interface Idle {
  readonly session: PooledSession
  readonly scope: Scope.Closeable
  readonly since: number
}

/**
 * Lends sessions to operations, one operation at a time per session. Connecting takes several round trips and ending a
 * session one more, so a session that worked is kept for the next operation, and closing never holds up an answer.
 */
export interface SessionPool {
  readonly withClient: <A, E>(
    server: McpServer,
    credential: Option.Option<McpCredential>,
    use: (session: Session) => Effect.Effect<A, E>
  ) => Effect.Effect<A, E | McpError>
}

export const sessionPool = (send: FetchLike): Effect.Effect<SessionPool, never, Scope.Scope> =>
  Effect.gen(function* () {
    const owner = yield* Effect.scope
    const idle = new Map<string, Array<Idle>>()

    const closeInBackground = (scope: Scope.Closeable) =>
      Effect.forkIn(Scope.close(scope, Exit.void), owner, { startImmediately: true }).pipe(Effect.asVoid)

    yield* Effect.addFinalizer(() =>
      Effect.suspend(() => {
        const kept = [...idle.values()].flat()
        idle.clear()
        return Effect.forEach(kept, (entry) => Scope.close(entry.scope, Exit.void), {
          concurrency: "unbounded",
          discard: true
        })
      })
    )

    const keep = (key: string, session: PooledSession, scope: Scope.Closeable) =>
      Effect.gen(function* () {
        const entries = idle.get(key) ?? []
        if (entries.length >= idleSessionsPerServer) return yield* closeInBackground(scope)
        const entry: Idle = { session, scope, since: yield* Clock.currentTimeMillis }
        entries.push(entry)
        idle.set(key, entries)
        yield* Effect.sleep(idleSession).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const current = idle.get(key)
              const position = current?.indexOf(entry) ?? -1
              if (current === undefined || position < 0) return Effect.void
              current.splice(position, 1)
              if (current.length === 0) idle.delete(key)
              return Scope.close(scope, Exit.void)
            })
          ),
          Effect.forkIn(owner)
        )
      })

    /**
     * A server that answers the Streamable HTTP handshake with 404 or 405 only speaks the older HTTP+SSE transport.
     * Only the handshake falls back; whatever an operation sends is never sent twice.
     */
    const open = (server: McpServer, credential: Option.Option<McpCredential>, scope: Scope.Closeable) =>
      openSession(send, server, credential, "streamable-http").pipe(
        Effect.catchTag("ConnectFailure", (failed) =>
          fallsBackToSse(failed) ? openSession(send, server, credential, "sse") : Effect.fail(failed)
        ),
        Effect.catchTag("ConnectFailure", (failed) => asMcpError(server.endpoint, Option.none())(failed.failure)),
        Scope.provide(scope)
      )

    const withClient: SessionPool["withClient"] = (server, credential, use) => {
      const key = JSON.stringify([
        server.endpoint,
        Option.getOrNull(server.era),
        Option.match(credential, { onNone: () => [], onSome: (held) => [held.headerName, held.headerValue] })
      ])
      const lend = <A, E>(
        session: PooledSession,
        scope: Scope.Closeable,
        used: (session: Session) => Effect.Effect<A, E>
      ) =>
        used(session).pipe(
          Effect.onExit((exit) =>
            Exit.isSuccess(exit) && !session.forgotten() ? keep(key, session, scope) : closeInBackground(scope)
          )
        )
      const fresh = Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          const session = yield* restore(open(server, credential, scope)).pipe(
            Effect.onError(() => closeInBackground(scope))
          )
          return yield* lend(session, scope, (opened) => restore(use(opened)))
        })
      )
      return Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const held = idle.get(key)?.pop()
          if (held === undefined) return yield* restore(fresh)
          held.session.renew(yield* Effect.context<never>())
          const used = yield* Effect.result(lend(held.session, held.scope, (session) => restore(use(session))))
          // The server ended the session while it was idle and refused the request unread, so a new one may carry it.
          return yield* held.session.forgotten() ? restore(fresh) : Effect.fromResult(used)
        })
      )
    }

    return { withClient }
  })
