import { extractWWWAuthenticateParams } from "@modelcontextprotocol/client"
import {
  gatewayVersion,
  isJsonObject,
  isJsonString,
  parseJsonString,
  property,
  whenPresent,
  whenPresentMap
} from "@integragents/contracts"
import type { Json, JsonObject } from "@integragents/contracts"
import { tracedFetch } from "@integragents/observability"
import { Cache, Context, Duration, Effect, Exit, Fiber, Layer, Option, Schema } from "effect"
import * as oauth from "oauth4webapi"
import { ClientAuthMethod } from "../catalog/store.ts"
import { DestinationRefused, Egress, gatewayUserAgent } from "../egress/egress.ts"
import type { FetchLike } from "../egress/egress.ts"
import { isLoopbackHostname, parseDestination } from "../egress/url-policy.ts"
import type { UrlPolicy } from "../egress/url-policy.ts"
import { OAuthError } from "../errors.ts"
import { PROTOCOL_VERSION, requestMeta } from "../mcp/session.ts"

type Stage = OAuthError["stage"]

const definitiveProviderErrors = new Map<string, OAuthError["reason"]>([
  ["invalid_grant", "invalid_grant"],
  // What Slack and GitHub call a grant that has ended.
  ["invalid_refresh_token", "invalid_grant"],
  ["token_revoked", "invalid_grant"],
  ["token_expired", "invalid_grant"],
  ["bad_refresh_token", "invalid_grant"],
  ["invalid_client", "invalid_client"],
  ["unauthorized_client", "invalid_client"],
  ["invalid_scope", "invalid_scope"],
  ["access_denied", "denied"]
])

const reportedField = (message: string): string | undefined =>
  /^"response" body "([a-z_]+)" property/.exec(message)?.[1]

/** Maps a library or transport failure to what may be shown: codes, statuses, field names. */
const protocolFailure =
  (stage: Stage) =>
  // oxlint-disable-next-line anti-slop/no-unknown-parameters
  (error: unknown): OAuthError => {
    if (error instanceof OAuthError) return error
    if (error instanceof DestinationRefused) {
      return new OAuthError({ stage, reason: "destination_blocked", detail: error.message })
    }
    if (error instanceof oauth.ResponseBodyError) {
      return new OAuthError({
        stage,
        reason: definitiveProviderErrors.get(error.error) ?? "request",
        detail: `the provider answered ${error.error} (HTTP ${error.status})`
      })
    }
    if (error instanceof oauth.AuthorizationResponseError) {
      return new OAuthError({
        stage,
        reason: definitiveProviderErrors.get(error.error) ?? "denied",
        detail: `the provider returned ${error.error}`
      })
    }
    if (error instanceof oauth.WWWAuthenticateChallengeError) {
      return new OAuthError({
        stage,
        reason: "request",
        detail: `the provider refused the request (HTTP ${error.status})`
      })
    }
    if (error instanceof oauth.UnsupportedOperationError) {
      return new OAuthError({
        stage,
        reason: "unsupported",
        detail: `the provider does not support this (${error.code})`
      })
    }
    if (error instanceof oauth.OperationProcessingError) {
      const field = reportedField(error.message)
      return new OAuthError({
        stage,
        reason: "invalid_response",
        detail:
          field === undefined
            ? `the provider's response was not valid (${error.code})`
            : `the provider's response has an invalid "${field}" (${error.code})`
      })
    }
    if (error instanceof TypeError) {
      return new OAuthError({ stage, reason: "request", detail: "the provider could not be reached" })
    }
    return new OAuthError({ stage, reason: "request", detail: "the request to the provider failed" })
  }

const requestTimeout = "30 seconds"

/** The library's fetch hook: every request through egress, traced, with the gateway's User-Agent. */
const transport = (fetch: FetchLike, context: Parameters<typeof tracedFetch>[0]) => {
  const traced = tracedFetch(context, fetch)
  return (url: string, init: oauth.CustomFetchOptions<string, BodyInit | undefined>): Promise<Response> => {
    const headers = new Headers(init.headers)
    headers.set("user-agent", gatewayUserAgent)
    return traced(url, {
      method: init.method,
      headers,
      ...whenPresent("body", init.body),
      ...whenPresent("signal", init.signal),
      redirect: "manual"
    })
  }
}

type RequestSettings = {
  readonly [oauth.customFetch]: ReturnType<typeof transport>
  readonly [oauth.allowInsecureRequests]: true
  readonly signal: AbortSignal
}

const withNormalizedResponse = (response: Response, rewrite: (body: JsonObject) => JsonObject): Promise<Response> =>
  response
    .clone()
    .text()
    .then((text) => {
      const parsed = parseJsonString(text)
      if (Option.isNone(parsed) || !isJsonObject(parsed.value)) return response
      return new Response(JSON.stringify(rewrite(parsed.value)), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      })
    })

const SlackGrant = Schema.Struct({
  access_token: Schema.optional(Schema.String),
  token_type: Schema.optional(Schema.String),
  refresh_token: Schema.optional(Schema.String),
  expires_in: Schema.optional(Schema.Number),
  scope: Schema.optional(Schema.String)
})
const decodeSlackEnvelope = Schema.decodeUnknownOption(
  Schema.Struct({
    ...SlackGrant.fields,
    ok: Schema.Literal(true),
    authed_user: Schema.optional(SlackGrant)
  })
)

/**
 * Slack answers with `token_type: "bot" | "user"`, which names the account,
 * not an HTTP scheme, and may put a user-only grant under `authed_user`.
 * Everything else passes through, minus the ID token: the gateway needs access, not who signed in.
 */
const tokenBody = (body: JsonObject): JsonObject => {
  const { id_token: _idToken, ...base } = body
  const envelope = decodeSlackEnvelope(body)
  if (Option.isNone(envelope)) return base
  const user = envelope.value.authed_user
  const grant =
    user?.access_token !== undefined &&
    (envelope.value.access_token === undefined || envelope.value.scope?.trim() === "")
      ? user
      : envelope.value
  if (grant.access_token === undefined || (grant.token_type !== "bot" && grant.token_type !== "user")) return base
  const scope = grant.scope
    ?.split(/[\s,]+/)
    .filter((entry) => entry.length > 0)
    .join(" ")
  return {
    access_token: grant.access_token,
    token_type: "Bearer",
    ...whenPresent("refresh_token", grant.refresh_token),
    ...whenPresent("expires_in", grant.expires_in),
    ...whenPresent("scope", scope === "" ? undefined : scope)
  }
}

/** Slack and GitHub refuse with 200 and an `error` in the body, which RFC 6749 answers with 400. */
const tokenResponse = async (response: Response): Promise<Response> => {
  const normalized = await withNormalizedResponse(response, tokenBody)
  if (!normalized.ok) return normalized
  const body = parseJsonString(await normalized.clone().text())
  return Option.exists(body, (found) => isJsonString(property(found, "error")))
    ? new Response(normalized.body, { status: 400, headers: normalized.headers })
    : normalized
}

/** A secret registered without `client_secret_expires_at` never expires, which RFC 7591 spells as 0. */
const registrationBody = (body: JsonObject): JsonObject =>
  body["client_secret"] !== undefined && body["client_secret_expires_at"] === undefined
    ? { ...body, client_secret_expires_at: 0 }
    : body

const ProtectedResource = Schema.Struct({
  resource: Schema.String,
  authorization_servers: Schema.optional(Schema.Array(Schema.String)),
  scopes_supported: Schema.optional(Schema.Array(Schema.String))
})

const RegisteredClient = Schema.Struct({
  client_id: Schema.String,
  client_secret: Schema.optional(Schema.String),
  client_secret_expires_at: Schema.optional(Schema.Number),
  token_endpoint_auth_method: Schema.optional(ClientAuthMethod)
})

export type AuthorizingServer = oauth.AuthorizationServer & { readonly authorization_endpoint: string }

interface Challenge {
  /** Whether the endpoint turned a request without a credential away. */
  readonly refused: boolean
  readonly resourceMetadata: URL | undefined
  readonly scopes: ReadonlyArray<string> | undefined
}

export interface ClientCredentials {
  readonly clientId: string
  readonly clientSecret: string | undefined
  readonly tokenAuthMethod: ClientAuthMethod
}

export type TokenResponse = oauth.TokenEndpointResponse

const clientOf = (credentials: ClientCredentials): oauth.Client => ({
  client_id: credentials.clientId,
  token_endpoint_auth_method: credentials.tokenAuthMethod
})

const formEncoded = (value: string): string => new URLSearchParams([["", value]]).toString().slice(1)

/** Encoded as RFC 6749 asks, and no further: many servers read an id with a dash in it without decoding. */
const basicAuth =
  (secret: string): oauth.ClientAuth =>
  (_server, client, _body, headers) => {
    headers.set("authorization", `Basic ${btoa(`${formEncoded(client.client_id)}:${formEncoded(secret)}`)}`)
  }

const clientAuthOf = (credentials: ClientCredentials): oauth.ClientAuth => {
  const secret = credentials.clientSecret ?? ""
  switch (credentials.tokenAuthMethod) {
    case "none":
      return oauth.None()
    case "client_secret_basic":
      return basicAuth(secret)
    case "client_secret_post":
      return oauth.ClientSecretPost(secret)
  }
}

/**
 * A metadata answer, read to its end. A web page or an event stream is what some servers answer every path with, so it
 * counts as nothing published there.
 */
const readDocument = async (response: Response): Promise<Response> => {
  if (response.ok && /^text\/(html|event-stream)\b/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel()
    return new Response(null, { status: 404 })
  }
  const text = await response.text()
  return new Response(text === "" ? null : text, { status: response.status, headers: response.headers })
}

/** RFC 8414 or OIDC well-known URL → the issuer it describes. */
const issuerOfWellKnown = (url: URL): URL | undefined => {
  const oidc = "/.well-known/openid-configuration"
  if (url.pathname.endsWith(oidc)) {
    return new URL(`${url.origin}${url.pathname.slice(0, -oidc.length)}`)
  }
  const rfc8414 = "/.well-known/oauth-authorization-server"
  if (url.pathname.startsWith(rfc8414)) {
    return new URL(`${url.origin}${url.pathname.slice(rfc8414.length)}`)
  }
  return undefined
}

const scopeBudget = 8 * 1024

/** Servers that advertise hundreds of scopes still need a request URL that fits. */
export const boundScopes = (scopes: ReadonlyArray<string>): ReadonlyArray<string> => {
  const kept: Array<string> = []
  let length = 0
  for (const scope of scopes) {
    const next = length + (kept.length === 0 ? 0 : 1) + scope.length
    if (next > scopeBudget) break
    kept.push(scope)
    length = next
  }
  return kept
}

/**
 * The client authentication to register or use: none when the server allows
 * public clients, post when that is all it lists, otherwise basic, the
 * RFC 6749 default.
 */
export const preferredAuthMethod = (server: oauth.AuthorizationServer): ClientAuthMethod => {
  const supported = server.token_endpoint_auth_methods_supported
  if (supported?.includes("none") === true) return "none"
  if (supported?.includes("client_secret_post") === true && !supported.includes("client_secret_basic")) {
    return "client_secret_post"
  }
  return "client_secret_basic"
}

/** For a client someone created by hand: their secret decides between public and confidential. */
export const suppliedAuthMethod = (server: oauth.AuthorizationServer, hasSecret: boolean): ClientAuthMethod => {
  if (!hasSecret) return "none"
  const supported = server.token_endpoint_auth_methods_supported
  return supported?.includes("client_secret_basic") === true && !supported.includes("client_secret_post")
    ? "client_secret_basic"
    : "client_secret_post"
}

/** Authorize-URL parameters some providers need for a refresh token, keyed by authorization host. */
const providerAuthorizeExtras = new Map<string, ReadonlyArray<readonly [string, string]>>([
  [
    "accounts.google.com",
    [
      ["access_type", "offline"],
      ["prompt", "consent"]
    ]
  ],
  ["www.dropbox.com", [["token_access_type", "offline"]]]
])

const makeProtocol = (egress: { readonly policy: UrlPolicy; readonly fetch: FetchLike }) => {
  const request = <A>(stage: Stage, run: (settings: RequestSettings) => Promise<A>) =>
    Effect.flatMap(Effect.context<never>(), (context) =>
      Effect.tryPromise({
        try: (signal) =>
          run({
            [oauth.customFetch]: transport(egress.fetch, context),
            [oauth.allowInsecureRequests]: true,
            signal
          }),
        catch: protocolFailure(stage)
      })
    ).pipe(
      Effect.timeoutOrElse({
        duration: requestTimeout,
        orElse: () =>
          Effect.fail(new OAuthError({ stage, reason: "timeout", detail: "the provider did not answer in time" }))
      })
    )

  const destination = (stage: Stage, value: string) => {
    const url = parseDestination(value, egress.policy)
    return url === undefined
      ? Effect.fail(
          new OAuthError({
            stage,
            reason: "destination_blocked",
            detail: `${URL.parse(value)?.hostname ?? "The URL"} is not a destination this gateway may reach`
          })
        )
      : Effect.succeed(url)
  }

  const headersOnly = (url: URL, init: RequestInit) =>
    Effect.promise((signal) =>
      egress
        .fetch(url, {
          ...init,
          signal,
          redirect: "manual",
          headers: { "user-agent": gatewayUserAgent, accept: "application/json, text/event-stream", ...init.headers }
        })
        .then(
          async (response) => {
            await response.body?.cancel()
            return Option.some(response)
          },
          () => Option.none<Response>()
        )
    ).pipe(Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed(Option.none<Response>()) }))

  const noChallenge: Challenge = { refused: false, resourceMetadata: undefined, scopes: undefined }
  const challengeOf = (response: Response): Challenge => {
    if (response.status !== 401 && response.status !== 403) return noChallenge
    const params = extractWWWAuthenticateParams(response)
    return {
      refused: response.status === 401,
      resourceMetadata: params.resourceMetadataUrl,
      scopes: params.scope?.split(" ").filter((scope) => scope.length > 0)
    }
  }

  /** Whether the endpoint answers a 2026-07-28 request with a result, and the challenge it sends when it does not. */
  const askModern = (endpoint: URL) =>
    Effect.promise((signal) =>
      egress
        .fetch(endpoint, {
          method: "POST",
          signal,
          redirect: "manual",
          headers: {
            "user-agent": gatewayUserAgent,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
            "mcp-protocol-version": PROTOCOL_VERSION,
            "mcp-method": "tools/list"
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: requestMeta } })
        })
        .then(async (response) => {
          const served = response.ok && /"result"\s*:/.test(await response.text())
          if (!response.ok) await response.body?.cancel()
          return { served, challenge: challengeOf(response) }
        })
        .catch(() => ({ served: false, challenge: noChallenge }))
    ).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.succeed({ served: false, challenge: noChallenge })
      })
    )

  /** The challenge to an MCP `initialize`. A session it opens is deleted again. */
  const askLegacy = (endpoint: URL) =>
    Effect.gen(function* () {
      const answer = yield* headersOnly(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: gatewayUserAgent, version: gatewayVersion }
          }
        })
      })
      const session = Option.flatMapNullishOr(answer, (response) => response.headers.get("mcp-session-id"))
      const served = Option.exists(answer, (response) => response.ok)
      if (served && Option.isSome(session)) {
        yield* Effect.forkDetach(
          headersOnly(endpoint, {
            method: "DELETE",
            headers: { "mcp-session-id": session.value, "mcp-protocol-version": "2025-11-25" }
          }).pipe(Effect.timeout("1 second"), Effect.ignore)
        )
      }
      return { served, challenge: Option.match(answer, { onNone: () => noChallenge, onSome: challengeOf }) }
    })

  /**
   * Reads the protected endpoint's Bearer challenge. A request a 2026-07-28 client sends and a GET go out together,
   * since servers differ in which of the two they challenge and each costs a round trip; `initialize` follows for a
   * server that neither serves nor challenges the first. The POST is what a client would send, so its answer is used as
   * soon as it names the metadata. A successful GET may open an endless stream, so an endpoint that accepts a POST is
   * not waited on for long.
   */
  const challenge = (endpoint: URL) =>
    Effect.gen(function* () {
      const getting = yield* Effect.forkScoped(headersOnly(endpoint, { method: "GET" }), { startImmediately: true })
      const modern = yield* askModern(endpoint)
      const post =
        modern.served || modern.challenge.resourceMetadata !== undefined || modern.challenge.scopes !== undefined
          ? modern
          : yield* askLegacy(endpoint)
      if (post.challenge.resourceMetadata !== undefined) return post.challenge
      const get = post.served
        ? yield* Fiber.join(getting).pipe(
            Effect.timeoutOrElse({
              duration: "2 seconds",
              orElse: () => Effect.succeed(Option.none<Response>())
            })
          )
        : yield* Fiber.join(getting)
      const fromGet = Option.match(get, { onNone: () => noChallenge, onSome: challengeOf })
      const named = fromGet.resourceMetadata === undefined && post.challenge.scopes !== undefined
      return { ...(named ? post.challenge : fromGet), refused: post.challenge.refused || fromGet.refused }
    }).pipe(Effect.scoped)

  /** Metadata a server fails to answer for now says nothing about whether it publishes any. */
  const answered = (response: Response) =>
    response.status >= 500 || response.status === 429
      ? Effect.fail(
          new OAuthError({
            stage: "discover",
            reason: "unavailable",
            detail: `the OAuth metadata answered HTTP ${response.status}`
          })
        )
      : Effect.succeed(response)

  const metadataDocument = (stage: Stage, url: URL) =>
    request(stage, (settings) =>
      settings[oauth.customFetch](url.href, {
        method: "GET",
        body: undefined,
        headers: { accept: "application/json" },
        redirect: "manual",
        signal: settings.signal
      }).then(readDocument)
    )

  const readJson = (stage: Stage, response: Response) =>
    Effect.tryPromise({
      try: () => response.json().then((value: Json) => value),
      catch: () => new OAuthError({ stage, reason: "invalid_response", detail: "the metadata was not JSON" })
    })

  /**
   * RFC 9728 metadata for `endpoint`: the challenge's advertised document,
   * else the path-scoped and then origin-scoped well-known locations. A
   * resource may cover the endpoint from a parent path on the same origin,
   * never a sibling service or another host.
   */
  const protectedResource = (
    endpoint: URL,
    advertised: URL | undefined,
    guessed: ReadonlyArray<{ readonly url: URL; readonly response: Effect.Effect<Response, OAuthError> }>
  ) =>
    Effect.gen(function* () {
      const candidates =
        advertised === undefined
          ? guessed
          : [yield* destination("discover", advertised.href)].map(
              (url) =>
                guessed.find((candidate) => candidate.url.href === url.href) ?? {
                  url,
                  response: metadataDocument("discover", url)
                }
            )
      for (const candidate of candidates) {
        const response = yield* Effect.flatMap(candidate.response, answered)
        if (response.status >= 400 && advertised === undefined) continue
        if (!response.ok) {
          return yield* new OAuthError({
            stage: "discover",
            reason: response.status === 404 ? "metadata_missing" : "request",
            detail: `the protected resource metadata answered HTTP ${response.status}`
          })
        }
        const found = yield* readJson("discover", response).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ProtectedResource)),
          Effect.mapError(
            () =>
              new OAuthError({
                stage: "discover",
                reason: "invalid_response",
                detail: "the protected resource metadata is not valid"
              })
          )
        )
        const resource = yield* destination("discover", found.resource)
        const prefix = resource.pathname.endsWith("/") ? resource.pathname : `${resource.pathname}/`
        if (
          resource.origin !== endpoint.origin ||
          (resource.pathname !== endpoint.pathname && !endpoint.pathname.startsWith(prefix))
        ) {
          return yield* new OAuthError({
            stage: "discover",
            reason: "invalid_response",
            detail: `the protected resource metadata names ${resource.href}, which does not cover ${endpoint.href}`
          })
        }
        return Option.some(found)
      }
      return Option.none<typeof ProtectedResource.Type>()
    })

  /**
   * The well-known location for the endpoint's path is asked while the challenge is still being read, since most servers
   * use it; the origin's is asked, as MCP orders them, once that one has nothing.
   */
  const describeResource = (endpoint: URL) =>
    Effect.gen(function* () {
      const root = new URL("/.well-known/oauth-protected-resource", endpoint)
      const nearest = endpoint.pathname === "/" ? root : new URL(`${root.pathname}${endpoint.pathname}`, endpoint)
      const asked = yield* Effect.forkScoped(metadataDocument("discover", nearest), { startImmediately: true })
      const advertised = yield* challenge(endpoint)
      const resource = yield* protectedResource(endpoint, advertised.resourceMetadata, [
        { url: nearest, response: Fiber.join(asked) },
        ...(nearest === root ? [] : [{ url: root, response: metadataDocument("discover", root) }])
      ])
      return { challenge: advertised, resource }
    }).pipe(Effect.scoped)

  const processedServer = (issuer: URL, response: Response) =>
    request("discover", () => oauth.processDiscoveryResponse(issuer, response))

  /**
   * Authorization server metadata for `issuer`, from the first location that has it: RFC 8414's, then OpenID
   * Connect's with the issuer's path at its end, then with it in front. All are asked at once.
   */
  const authorizationServer = (issuer: URL) =>
    Effect.gen(function* () {
      const asked = yield* Effect.forEach(
        [
          request("discover", (settings) =>
            oauth.discoveryRequest(issuer, { ...settings, algorithm: "oauth2" }).then(readDocument)
          ),
          ...(issuer.pathname === "/"
            ? []
            : [metadataDocument("discover", new URL(`/.well-known/openid-configuration${issuer.pathname}`, issuer))]),
          request("discover", (settings) =>
            oauth.discoveryRequest(issuer, { ...settings, algorithm: "oidc" }).then(readDocument)
          )
        ],
        (asking) => Effect.forkScoped(asking, { startImmediately: true })
      )
      for (const asking of asked) {
        const response = yield* Effect.flatMap(Fiber.join(asking), answered)
        if (response.status < 400) return yield* processedServer(issuer, response)
      }
      return yield* new OAuthError({
        stage: "discover",
        reason: "metadata_missing",
        detail: `${issuer.href} publishes no authorization server metadata`
      })
    }).pipe(Effect.scoped)

  /** Whether the site has the `/authorize` MCP 2025-03-26 gives a server without metadata: it turns an empty request down. */
  const takesAuthorizations = (endpoint: URL) =>
    Effect.map(
      headersOnly(new URL("/authorize", endpoint), { method: "GET" }),
      Option.exists(({ status }) => status >= 400 && ![401, 403, 404, 405, 429].includes(status))
    )

  const undescribedServer = ({ origin }: URL): oauth.AuthorizationServer => ({
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    code_challenge_methods_supported: ["S256"]
  })

  const checkServerEndpoints = (server: oauth.AuthorizationServer) =>
    Effect.forEach(
      [server.authorization_endpoint, server.token_endpoint, server.registration_endpoint].filter(
        (address) => address !== undefined
      ),
      (address) => destination("discover", address),
      { discard: true }
    )

  return {
    destination,

    /**
     * The authorization server behind `discoveryUrl`: a well-known metadata
     * URL is read as is; anything else is a protected resource whose metadata
     * names its server, or, for servers predating RFC 9728, its own issuer.
     */
    discoverServer: (discoveryUrl: string) =>
      Effect.gen(function* () {
        const endpoint = yield* destination("discover", discoveryUrl)
        const wellKnownIssuer = issuerOfWellKnown(endpoint)
        if (wellKnownIssuer !== undefined) {
          const response = yield* metadataDocument("discover", endpoint)
          const server = yield* processedServer(wellKnownIssuer, response)
          yield* checkServerEndpoints(server)
          return { server, resource: Option.none<typeof ProtectedResource.Type>(), challenge: Option.none<Challenge>() }
        }
        const { challenge: advertised, resource } = yield* describeResource(endpoint)
        const issuers = Option.match(resource, {
          onSome: (found) => found.authorization_servers?.slice(0, 1) ?? [],
          onNone: () => (endpoint.pathname === "/" ? [endpoint.href] : [endpoint.href, endpoint.origin])
        })
        if (issuers.length === 0) {
          return yield* new OAuthError({
            stage: "discover",
            reason: "invalid_response",
            detail: "the protected resource metadata names no authorization server"
          })
        }
        let last = new OAuthError({
          stage: "discover",
          reason: "metadata_missing",
          detail: "no authorization server found"
        })
        // Asked at once, answered in order: a server that names no resource is mostly found under its origin.
        const asked = yield* Effect.forEach(issuers, (issuer) =>
          Effect.forkScoped(
            Effect.result(destination("discover", issuer).pipe(Effect.flatMap(authorizationServer), Effect.scoped)),
            { startImmediately: true }
          )
        )
        for (const answer of asked) {
          const found = yield* Fiber.join(answer)
          if (found._tag === "Success") {
            yield* checkServerEndpoints(found.success)
            return { server: found.success, resource, challenge: Option.some(advertised) }
          }
          last = found.failure
          if (Option.isSome(resource)) break
        }
        if (Option.isNone(resource) && advertised.refused && (yield* takesAuthorizations(endpoint))) {
          return { server: undescribedServer(endpoint), resource, challenge: Option.some(advertised) }
        }
        return yield* last
      }).pipe(Effect.scoped),

    register: (input: {
      readonly server: oauth.AuthorizationServer
      readonly redirectUri: string
      readonly scopes: ReadonlyArray<string>
      readonly tokenAuthMethod: ClientAuthMethod
    }) =>
      Effect.gen(function* () {
        const registered = yield* request("register", async (settings) => {
          const response = await oauth.dynamicClientRegistrationRequest(
            input.server,
            {
              client_name: "integrations gateway",
              redirect_uris: [input.redirectUri],
              application_type: isLoopbackHostname(new URL(input.redirectUri).hostname) ? "native" : "web",
              token_endpoint_auth_method: input.tokenAuthMethod,
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              ...whenPresent("scope", input.scopes.length === 0 ? undefined : input.scopes.join(" "))
            },
            settings
          )
          if (response.status >= 400 && response.status < 500 && response.status !== 429) {
            const code = Option.flatMapNullishOr(parseJsonString(await response.text()), (body) =>
              property(body, "error")
            )
            throw new OAuthError({
              stage: "register",
              reason: "client_required",
              detail: `its registration answered ${Option.getOrElse(Option.filter(code, isJsonString), () => `HTTP ${response.status}`)}`
            })
          }
          const normalized = await withNormalizedResponse(response, registrationBody)
          return oauth.processDynamicClientRegistrationResponse(
            normalized.status === 200
              ? new Response(normalized.body, { status: 201, headers: normalized.headers })
              : normalized
          )
        })
        const decoded = yield* Schema.decodeUnknownEffect(RegisteredClient)(registered).pipe(
          Effect.mapError(
            () =>
              new OAuthError({
                stage: "register",
                reason: "invalid_response",
                detail: "the registration response is not valid"
              })
          )
        )
        return {
          clientId: decoded.client_id,
          clientSecret: decoded.client_secret,
          secretExpiresAt:
            decoded.client_secret_expires_at === undefined || decoded.client_secret_expires_at === 0
              ? undefined
              : decoded.client_secret_expires_at * 1000,
          // The provider may register another method than it was asked for (RFC 7591, 3.2.1).
          tokenAuthMethod: decoded.token_endpoint_auth_method ?? input.tokenAuthMethod
        }
      }).pipe(Effect.withSpan("OAuth.register")),

    authorizationRequest: (input: {
      readonly server: AuthorizingServer
      readonly client: ClientCredentials
      readonly redirectUri: string
      readonly scopes: ReadonlyArray<string>
      readonly resource: string | undefined
    }) =>
      Effect.gen(function* () {
        const state = oauth.generateRandomState()
        const codeVerifier = oauth.generateRandomCodeVerifier()
        const codeChallenge = yield* request("start", () => oauth.calculatePKCECodeChallenge(codeVerifier))
        const url = new URL(input.server.authorization_endpoint)
        url.searchParams.set("response_type", "code")
        url.searchParams.set("client_id", input.client.clientId)
        url.searchParams.set("redirect_uri", input.redirectUri)
        url.searchParams.set("state", state)
        url.searchParams.set("code_challenge", codeChallenge)
        url.searchParams.set("code_challenge_method", "S256")
        if (input.scopes.length > 0) url.searchParams.set("scope", input.scopes.join(" "))
        if (input.resource !== undefined) url.searchParams.set("resource", input.resource)
        for (const [name, value] of providerAuthorizeExtras.get(url.host) ?? []) {
          url.searchParams.set(name, value)
        }
        return { authorizationUrl: url.href, state, codeVerifier }
      }),

    exchange: (input: {
      readonly server: oauth.AuthorizationServer
      readonly client: ClientCredentials
      readonly callback: URL
      readonly state: string
      readonly redirectUri: string
      readonly codeVerifier: string
      readonly resource: string | undefined
    }) =>
      request("complete", async (settings) => {
        const client = clientOf(input.client)
        const parameters = oauth.validateAuthResponse(input.server, client, input.callback, input.state)
        const response = await oauth.authorizationCodeGrantRequest(
          input.server,
          client,
          clientAuthOf(input.client),
          parameters,
          input.redirectUri,
          input.codeVerifier,
          {
            ...settings,
            ...whenPresentMap("additionalParameters", input.resource, (resource) => ({ resource }))
          }
        )
        return oauth.processAuthorizationCodeResponse(input.server, client, await tokenResponse(response))
      }).pipe(Effect.withSpan("OAuth.exchange")),

    refresh: (input: {
      readonly server: oauth.AuthorizationServer
      readonly client: ClientCredentials
      readonly refreshToken: string
      readonly resource: string | undefined
    }) =>
      request("refresh", async (settings) => {
        const client = clientOf(input.client)
        const response = await oauth.refreshTokenGrantRequest(
          input.server,
          client,
          clientAuthOf(input.client),
          input.refreshToken,
          {
            ...settings,
            ...whenPresentMap("additionalParameters", input.resource, (resource) => ({ resource }))
          }
        )
        return oauth.processRefreshTokenResponse(input.server, client, await tokenResponse(response))
      }).pipe(Effect.withSpan("OAuth.refresh"))
  }
}

export interface Protocol extends ReturnType<typeof makeProtocol> {
  /** `discoverServer` for a sign-in: what was read as the server was added serves once, as the server may move on. */
  readonly takeServer: ReturnType<typeof makeProtocol>["discoverServer"]
}

/** A server is mostly connected to moments after it was added. */
const discoveryFreshness = Duration.minutes(5)

export class OAuthProtocol extends Context.Service<OAuthProtocol, Protocol>()(
  "@integragents/integrations/OAuthProtocol"
) {
  static readonly layer: Layer.Layer<OAuthProtocol, never, Egress> = Layer.effect(
    OAuthProtocol,
    Effect.gen(function* () {
      const protocol = makeProtocol(yield* Egress)
      const servers = yield* Cache.makeWith(protocol.discoverServer, {
        capacity: 256,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? discoveryFreshness : Duration.zero)
      })
      const discoverServer = (discoveryUrl: string) => Cache.get(servers, discoveryUrl)
      return {
        ...protocol,
        discoverServer,
        takeServer: (discoveryUrl: string) =>
          Effect.ensuring(discoverServer(discoveryUrl), Cache.invalidate(servers, discoveryUrl))
      }
    })
  )
}
