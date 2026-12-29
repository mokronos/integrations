import { PayloadTooLarge, webCryptoLayer, type CryptoServices } from "@integragents/contracts"
import type { OAuthGrantId, Profile } from "@integragents/contracts"
import {
  newOAuthAccessToken,
  newOAuthApplicationId,
  newOAuthDeviceCode,
  newOAuthRefreshToken,
  newOAuthRequestId,
  newOAuthTokenFamilyId,
  newOAuthUserCode,
  OAuthSecretHash,
  sha256Base64Url,
  sha256Hex
} from "@integragents/gateway-core"
import type { GatewayStore, OAuthActor, OAuthApplication } from "@integragents/gateway-core"
import { defaultUrlPolicy, httpsOnlyUrlPolicy, parseDestination, parseEndpoint } from "@integragents/integrations"
import { DateTime, Duration, Effect, Exit, Layer, ManagedRuntime, Option, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"
import type { GatewaySettings } from "./services.ts"

const ClientName = Schema.String.check(Schema.isMinLength(1))

const DcrMetadata = Schema.Struct({
  client_name: Schema.optionalKey(ClientName),
  redirect_uris: Schema.optionalKey(Schema.Array(Schema.String)),
  client_uri: Schema.optionalKey(Schema.String),
  logo_uri: Schema.optionalKey(Schema.String),
  grant_types: Schema.optionalKey(Schema.Array(Schema.String)),
  response_types: Schema.optionalKey(Schema.Array(Schema.String)),
  token_endpoint_auth_method: Schema.optionalKey(Schema.String),
  application_type: Schema.optionalKey(Schema.String)
})

/** A client ID metadata document, which names its client. */
const ClientDocument = Schema.Struct({ ...DcrMetadata.fields, client_id: Schema.String, client_name: ClientName })

class OAuthClientMetadataError extends Schema.TaggedError<OAuthClientMetadataError>()("OAuthClientMetadataError", {
  message: Schema.String
}) {}

class RequestBodyUnreadable extends Schema.TaggedError<RequestBodyUnreadable>()("RequestBodyUnreadable", {
  cause: Schema.Defect()
}) {}

type OAuthRuntime = ManagedRuntime.ManagedRuntime<HttpClient.HttpClient | CryptoServices, never>

const json = <A>(body: A, status = 200, headers: HeadersInit = {}): Response =>
  Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "access-control-allow-origin": "*",
      ...headers
    }
  })

const oauthError = (error: string, description: string, status = 400): Response =>
  json({ error, error_description: description }, status)

const validRedirectUri = (value: string): boolean => parseEndpoint(value, defaultUrlPolicy) !== undefined

/** Compared exactly, but for the port of a loopback address, which a native app picks as it starts (RFC 8252). */
const redirectUriRegistered = (registered: ReadonlyArray<string>, requested: string): boolean => {
  if (registered.includes(requested)) return true
  const withoutPort = (value: string): string | undefined => {
    const url = parseEndpoint(value, defaultUrlPolicy)
    if (url?.protocol !== "http:") return undefined
    url.port = ""
    return url.href
  }
  const asked = withoutPort(requested)
  return asked !== undefined && registered.some((value) => withoutPort(value) === asked)
}

/** A client ID metadata document URL: HTTPS to a public host, with a path. */
const validCimdIdentifier = (value: string): URL | undefined => {
  const url = parseDestination(value, httpsOnlyUrlPolicy)
  return url === undefined || url.pathname === "/" ? undefined : url
}

const maxBodyBytes = 64 * 1024

/** The body, refused once it passes `maxBodyBytes` whatever content-length claimed. */
const cappedText = <E>(body: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const decoder = new TextDecoder()
    return body.pipe(
      Stream.runFoldEffect(
        () => ({ size: 0, text: "" }),
        (read, chunk) => {
          const size = read.size + chunk.length
          return size > maxBodyBytes
            ? Effect.fail(new PayloadTooLarge({ limitBytes: maxBodyBytes }))
            : Effect.succeed({ size, text: read.text + decoder.decode(chunk, { stream: true }) })
        }
      ),
      Effect.map(({ text }) => text + decoder.decode())
    )
  })

const requestText = ({ body }: Request) =>
  body === null
    ? Effect.succeed("")
    : cappedText(
        Stream.fromReadableStream({
          evaluate: () => body,
          onError: (cause) => new RequestBodyUnreadable({ cause })
        })
      )

const decodeClientMetadata = Schema.decodeUnknownEffect(Schema.fromJsonString(ClientDocument))

export const deviceCodeGrantType = "urn:ietf:params:oauth:grant-type:device_code"

/**
 * What this server registers of the metadata a client gave, which may be written for every authorization server: a
 * public client that redirects a browser back with a code, or else (a device with no browser of its own, such as `i`)
 * polls while a person confirms its user code elsewhere. Nothing when it can do neither here.
 */
const supportedMetadata = (asked: typeof DcrMetadata.Type) => {
  const { grant_types: grants = ["authorization_code"], redirect_uris: redirectUris = [] } = asked
  const refresh = grants.filter((type) => type === "refresh_token")
  if (grants.includes("authorization_code")) {
    if (redirectUris.length === 0 || !redirectUris.every(validRedirectUri)) return undefined
    if (asked.response_types?.includes("code") === false) return undefined
    return {
      ...asked,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code", ...refresh],
      response_types: ["code"],
      token_endpoint_auth_method: "none"
    }
  }
  if (!grants.includes(deviceCodeGrantType)) return undefined
  return {
    ...asked,
    redirect_uris: [],
    grant_types: [deviceCodeGrantType, ...refresh],
    response_types: [],
    token_endpoint_auth_method: "none"
  }
}

/** What a person is shown of a client that did not name itself. */
const unnamedClient = (redirectUris: ReadonlyArray<string>): string =>
  URL.parse(redirectUris[0] ?? "")?.hostname ?? "Unnamed app"

const GrantTypes = Schema.Struct({ grant_types: Schema.optional(Schema.Array(Schema.String)) })
const decodeGrantTypes = Schema.decodeUnknownOption(GrantTypes)

const registeredForDevices = (application: OAuthApplication): boolean =>
  Option.exists(decodeGrantTypes(application.metadata), (metadata) =>
    (metadata.grant_types ?? []).includes(deviceCodeGrantType)
  )

const validPkceValue = (value: string): boolean => /^[A-Za-z0-9._~-]{43,128}$/.test(value)

/** What the MCP endpoint asks of a token; `offline_access` is between a client and the authorization server. */
const resourceScope = "mcp"

const supportedScopes = [resourceScope, "offline_access"]

const deviceErrorDescriptions = {
  invalid_grant: "The device code is invalid or was already used",
  access_denied: "The person denied the request",
  expired_token: "The device code expired; start a new login",
  authorization_pending: "Waiting for a person to confirm the code"
} as const

const grantedScope = supportedScopes.join(" ")

/** Any order and either or both of `supportedScopes`; an omitted scope means `mcp`. */
const supportedScopeRequest = (scope: string): boolean =>
  scope
    .split(" ")
    .filter((value) => value.length > 0)
    .every((value) => supportedScopes.includes(value))

const bearerChallenge = (metadataUrl: string, error?: string): string =>
  `Bearer resource_metadata="${metadataUrl}", scope="${resourceScope}"${error === undefined ? "" : `, error="${error}"`}`

const oauthResourceUrl = (settings: GatewaySettings): URL | undefined => {
  const resource = settings.mcpUrl?.()
  return resource === undefined ? undefined : parseEndpoint(resource, defaultUrlPolicy)
}

const sameUrl = (left: string, right: string): boolean => URL.parse(left)?.href === URL.parse(right)?.href

export const mcpOAuthIssuer = (settings: GatewaySettings): string | undefined => oauthResourceUrl(settings)?.origin

/**
 * The gateway's HTTP API as an OAuth resource, apart from its MCP endpoint, so
 * a token issued for one never opens the other. `i` logs in for this one.
 */
export const gatewayApiResource = mcpOAuthIssuer

export interface McpOAuthAuthentication {
  readonly profile: Profile
  readonly actor: OAuthActor
}

export interface McpOAuthHandle {
  handle(request: Request, context?: { readonly remoteAddress?: string }): Promise<Response | undefined>
  authenticate(token: string): Promise<McpOAuthAuthentication | undefined>
  challenge(error?: string): string
  dispose(): Promise<void>
}

/** The OAuth authorization server's own endpoints, which the MCP endpoint's clients discover. */
export const mcpOAuthPaths = {
  protectedResource: "/.well-known/oauth-protected-resource",
  authorizationServer: "/.well-known/oauth-authorization-server",
  register: "/oauth/register",
  authorize: "/oauth/authorize",
  deviceAuthorization: "/oauth/device_authorization",
  token: "/oauth/token"
} as const

/** The dashboard page where a person confirms a device's user code. */
export const deviceVerificationPath = "/oauth/device"

const deviceRequestLifetime = Duration.minutes(10)
const devicePollIntervalSeconds = 5

export const createMcpOAuthHandler = (options: {
  readonly store: GatewayStore
  readonly settings: GatewaySettings
  readonly httpClient: Layer.Layer<HttpClient.HttpClient>
  readonly telemetry: Layer.Layer<never>
  readonly registrationLimitPerMinute?: number
}): McpOAuthHandle => {
  const resource = options.settings.mcpUrl?.()
  const resourceUrl = oauthResourceUrl(options.settings)
  const enabled = resourceUrl !== undefined
  const issuer = mcpOAuthIssuer(options.settings)
  const apiResource = gatewayApiResource(options.settings)
  /** The resource a request is for, as this gateway spells it; one that names none is an MCP client's. */
  const servedResource = (requested: string | null): string | undefined =>
    requested === null
      ? resource
      : [resource, apiResource].find((served) => served !== undefined && sameUrl(served, requested))
  const metadataUrl =
    resourceUrl !== undefined
      ? `${resourceUrl.origin}${mcpOAuthPaths.protectedResource}${resourceUrl.pathname === "/" ? "" : resourceUrl.pathname}`
      : undefined
  const runtime: OAuthRuntime = ManagedRuntime.make(
    Layer.mergeAll(options.httpClient, webCryptoLayer, options.telemetry)
  )
  const store = options.store
  const registrationWindows = new Map<string, number>()
  let registrationMinute = -1

  const registrationAllowed = (remoteAddress: string | undefined): boolean => {
    const limit = options.registrationLimitPerMinute
    if (limit === undefined) return true
    const key = remoteAddress ?? "unidentified"
    const minute = Math.floor(Date.now() / 60_000)
    if (registrationMinute !== minute) {
      registrationWindows.clear()
      registrationMinute = minute
    }
    const count = (registrationWindows.get(key) ?? 0) + 1
    registrationWindows.set(key, count)
    return count <= limit
  }

  const applicationFor = Effect.fnUntraced(function* (clientIdentifier: string) {
    const cimdUrl = validCimdIdentifier(clientIdentifier)
    if (cimdUrl === undefined) return yield* store.findOAuthApplication(clientIdentifier)
    const http = yield* HttpClient.HttpClient
    const document = yield* http.get(cimdUrl).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(({ stream }) => cappedText(stream)),
      Effect.flatMap(decodeClientMetadata),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.timeout("5 seconds")
    )
    const publicClient = (document.token_endpoint_auth_method ?? "none") === "none"
    const metadata = supportedMetadata(document)
    if (document.client_id !== clientIdentifier || !publicClient || metadata === undefined) {
      return yield* new OAuthClientMetadataError({
        message: "Client metadata is not valid for this authorization server"
      })
    }
    const existing = yield* store.findOAuthApplication(clientIdentifier)
    return yield* store.upsertOAuthApplication({
      id: existing?.id ?? (yield* newOAuthApplicationId),
      kind: "cimd",
      clientIdentifier,
      name: document.client_name,
      redirectUris: metadata.redirect_uris,
      metadata
    })
  })

  const protectedResourceMetadata = () =>
    json({
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: [resourceScope]
    })

  const authorizationServerMetadata = () =>
    json({
      issuer,
      authorization_endpoint: `${issuer}${mcpOAuthPaths.authorize}`,
      token_endpoint: `${issuer}${mcpOAuthPaths.token}`,
      registration_endpoint: `${issuer}${mcpOAuthPaths.register}`,
      device_authorization_endpoint: `${issuer}${mcpOAuthPaths.deviceAuthorization}`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token", deviceCodeGrantType],
      token_endpoint_auth_methods_supported: ["none"],
      code_challenge_methods_supported: ["S256"],
      scopes_supported: supportedScopes,
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true
    })

  const register = Effect.fnUntraced(function* (request: Request) {
    const decoded = Schema.decodeUnknownExit(Schema.fromJsonString(DcrMetadata))(yield* requestText(request))
    if (Exit.isFailure(decoded)) return oauthError("invalid_client_metadata", "Client metadata is not valid")
    const supported = supportedMetadata(decoded.value)
    if (supported === undefined) {
      return oauthError(
        "invalid_client_metadata",
        "A client needs the authorization_code grant with HTTPS or loopback redirect_uris, or the device code grant"
      )
    }
    const metadata = { ...supported, client_name: supported.client_name ?? unnamedClient(supported.redirect_uris) }
    const id = yield* newOAuthApplicationId
    const clientIdentifier = `igo_client_${id}`
    const application = yield* store.upsertOAuthApplication({
      id,
      kind: "dcr",
      clientIdentifier,
      name: metadata.client_name,
      redirectUris: metadata.redirect_uris,
      metadata
    })
    return json(
      {
        ...metadata,
        client_id: application.clientIdentifier,
        client_id_issued_at: Math.floor(application.createdAt.getTime() / 1_000)
      },
      201
    )
  })

  const authorize = Effect.fnUntraced(function* (request: Request) {
    const query = new URL(request.url).searchParams
    const clientIdentifier = query.get("client_id")
    const redirectUri = query.get("redirect_uri")
    if (clientIdentifier === null || redirectUri === null)
      return oauthError("invalid_request", "client_id and redirect_uri are required")
    const applicationResult = yield* Effect.exit(applicationFor(clientIdentifier))
    if (Exit.isFailure(applicationResult) || applicationResult.value === undefined) {
      return oauthError("invalid_client", "The OAuth application could not be verified")
    }
    const application = applicationResult.value
    if (!redirectUriRegistered(application.redirectUris, redirectUri))
      return oauthError("invalid_request", "redirect_uri is not registered")
    const state = query.get("state")
    const refused = (error: string, description: string): Response => {
      const redirect = new URL(redirectUri)
      redirect.searchParams.set("error", error)
      redirect.searchParams.set("error_description", description)
      if (state !== null) redirect.searchParams.set("state", state)
      if (issuer !== undefined) redirect.searchParams.set("iss", issuer)
      return Response.redirect(redirect.href, 302)
    }
    const challenge = query.get("code_challenge")
    const requestedResource = servedResource(query.get("resource"))
    if (query.get("response_type") !== "code")
      return refused("unsupported_response_type", "Only response_type=code is supported")
    if (challenge === null || query.get("code_challenge_method") !== "S256" || !validPkceValue(challenge))
      return refused("invalid_request", "PKCE with a valid S256 code_challenge is required")
    if (requestedResource === undefined)
      return refused("invalid_target", "The resource must identify this gateway's MCP server or API")
    if (!supportedScopeRequest(query.get("scope") ?? ""))
      return refused("invalid_scope", `Only the ${supportedScopes.join(" and ")} scopes are supported`)
    const id = yield* newOAuthRequestId
    yield* store.createOAuthAuthorizationRequest({
      id,
      applicationId: application.id,
      redirectUri,
      state,
      codeChallenge: challenge,
      resource: requestedResource,
      scope: "mcp",
      expiresAt: DateTime.toDateUtc(DateTime.addDuration(yield* DateTime.now, Duration.minutes(10)))
    })
    return Response.redirect(`${issuer}/oauth/consent?request=${encodeURIComponent(id)}`, 302)
  })

  const deviceAuthorization = Effect.fnUntraced(function* (request: Request) {
    if (issuer === undefined) return oauthError("server_error", "OAuth is unavailable", 503)
    const form = new URLSearchParams(yield* requestText(request))
    const requestedResource = servedResource(form.get("resource"))
    if (requestedResource === undefined)
      return oauthError("invalid_target", "The resource must identify this gateway's MCP server or API")
    if (!supportedScopeRequest(form.get("scope") ?? ""))
      return oauthError("invalid_scope", `Only the ${supportedScopes.join(" and ")} scopes are supported`)
    const application = yield* store.findOAuthApplication(form.get("client_id") ?? "")
    if (application === undefined || !registeredForDevices(application))
      return oauthError("invalid_client", "The client is not registered for the device authorization grant")
    const deviceCode = yield* newOAuthDeviceCode
    const userCode = yield* newOAuthUserCode
    yield* store.createOAuthDeviceRequest({
      deviceCodeHash: OAuthSecretHash.make(yield* sha256Hex(deviceCode)),
      userCode,
      applicationId: application.id,
      resource: requestedResource,
      scope: "mcp",
      expiresAt: DateTime.toDateUtc(DateTime.addDuration(yield* DateTime.now, deviceRequestLifetime))
    })
    const verificationUri = `${(options.settings.dashboardUrl?.() ?? issuer).replace(/\/+$/, "")}${deviceVerificationPath}`
    return json({
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: verificationUri,
      verification_uri_complete: `${verificationUri}?user_code=${encodeURIComponent(userCode)}`,
      expires_in: Duration.toSeconds(deviceRequestLifetime),
      interval: devicePollIntervalSeconds
    })
  })

  const issueTokens = Effect.fnUntraced(function* (grant: {
    readonly grantId: OAuthGrantId
    readonly applicationId: OAuthApplication["id"]
    readonly resource: string
  }) {
    const access = yield* newOAuthAccessToken
    const refresh = yield* newOAuthRefreshToken
    const familyId = yield* newOAuthTokenFamilyId
    const at = yield* DateTime.now
    yield* store.createOAuthTokens([
      {
        hash: OAuthSecretHash.make(yield* sha256Hex(access)),
        kind: "access",
        familyId,
        grantId: grant.grantId,
        applicationId: grant.applicationId,
        resource: grant.resource,
        scope: "mcp",
        expiresAt: DateTime.toDateUtc(DateTime.addDuration(at, Duration.hours(1)))
      },
      {
        hash: OAuthSecretHash.make(yield* sha256Hex(refresh)),
        kind: "refresh",
        familyId,
        grantId: grant.grantId,
        applicationId: grant.applicationId,
        resource: grant.resource,
        scope: "mcp",
        expiresAt: DateTime.toDateUtc(DateTime.addDuration(at, Duration.days(90)))
      }
    ])
    return { access, refresh }
  })

  /** What the device's poll answers: an RFC 8628 error while the person has not approved, tokens once they have. */
  const exchangeDeviceCode = Effect.fnUntraced(function* (
    deviceCode: string,
    application: OAuthApplication,
    requestedResource: string
  ) {
    const request = yield* store.takeOAuthDeviceRequest(OAuthSecretHash.make(yield* sha256Hex(deviceCode)))
    if (request === undefined || request.applicationId !== application.id || request.resource !== requestedResource)
      return { error: "invalid_grant" } as const
    if (request.deniedAt !== null) return { error: "access_denied" } as const
    if (request.grantId !== null) {
      return yield* issueTokens({
        grantId: request.grantId,
        applicationId: request.applicationId,
        resource: request.resource
      })
    }
    if (request.expiresAt.getTime() <= DateTime.toEpochMillis(yield* DateTime.now))
      return { error: "expired_token" } as const
    return { error: "authorization_pending" } as const
  })

  const issueInitialTokens = Effect.fnUntraced(function* (
    code: string,
    verifier: string,
    application: OAuthApplication,
    redirectUri: string,
    requestedResource: string
  ) {
    if (!validPkceValue(verifier)) return undefined
    const authorization = yield* store.consumeOAuthAuthorizationCode(OAuthSecretHash.make(yield* sha256Hex(code)))
    if (
      authorization === undefined ||
      authorization.applicationId !== application.id ||
      authorization.redirectUri !== redirectUri ||
      authorization.resource !== requestedResource ||
      (yield* sha256Base64Url(verifier)) !== authorization.codeChallenge
    )
      return undefined
    return yield* issueTokens(authorization)
  })

  const refreshTokens = Effect.fnUntraced(function* (
    refreshToken: string,
    application: OAuthApplication,
    requestedResource: string
  ) {
    const access = yield* newOAuthAccessToken
    const refresh = yield* newOAuthRefreshToken
    const at = yield* DateTime.now
    const rotated = yield* store.rotateOAuthRefreshToken({
      hash: OAuthSecretHash.make(yield* sha256Hex(refreshToken)),
      applicationId: application.id,
      resource: requestedResource,
      accessHash: OAuthSecretHash.make(yield* sha256Hex(access)),
      refreshHash: OAuthSecretHash.make(yield* sha256Hex(refresh)),
      accessExpiresAt: DateTime.toDateUtc(DateTime.addDuration(at, Duration.hours(1))),
      refreshExpiresAt: DateTime.toDateUtc(DateTime.addDuration(at, Duration.days(30)))
    })
    return rotated === undefined || rotated === "reused" ? undefined : { access, refresh }
  })

  const tokenResponse = (issued: { readonly access: string; readonly refresh: string }) =>
    json({
      access_token: issued.access,
      token_type: "Bearer",
      expires_in: 3_600,
      refresh_token: issued.refresh,
      scope: grantedScope
    })

  const token = Effect.fnUntraced(function* (request: Request) {
    const form = new URLSearchParams(yield* requestText(request))
    const clientIdentifier = form.get("client_id")
    if (clientIdentifier === null) return oauthError("invalid_request", "client_id is required")
    const application = yield* store.findOAuthApplication(clientIdentifier)
    if (application === undefined) return oauthError("invalid_client", "The client is not registered here", 401)
    const requestedResource = servedResource(form.get("resource"))
    if (requestedResource === undefined)
      return oauthError("invalid_target", "The resource must identify this gateway's MCP server or API")
    const grantType = form.get("grant_type")
    if (grantType === deviceCodeGrantType) {
      const exchanged = yield* exchangeDeviceCode(form.get("device_code") ?? "", application, requestedResource)
      return "error" in exchanged
        ? oauthError(exchanged.error, deviceErrorDescriptions[exchanged.error])
        : tokenResponse(exchanged)
    }
    if (grantType !== "authorization_code" && grantType !== "refresh_token") {
      return oauthError(
        "unsupported_grant_type",
        "Only authorization_code, refresh_token, and the device code grant are supported"
      )
    }
    const issued =
      grantType === "authorization_code"
        ? yield* issueInitialTokens(
            form.get("code") ?? "",
            form.get("code_verifier") ?? "",
            application,
            form.get("redirect_uri") ?? "",
            requestedResource
          )
        : yield* refreshTokens(form.get("refresh_token") ?? "", application, requestedResource)
    if (issued === undefined) return oauthError("invalid_grant", "The authorization grant is invalid or expired")
    return tokenResponse(issued)
  })

  const run = <E>(
    endpoint: string,
    effect: Effect.Effect<Response, E, HttpClient.HttpClient | CryptoServices>
  ): Promise<Response> =>
    runtime.runPromise(
      effect.pipe(
        Effect.catchIf(
          (error) => error instanceof PayloadTooLarge,
          (error) => Effect.succeed(oauthError("invalid_request", error.message, 413))
        ),
        Effect.tapCause((cause) => Effect.logWarning(`MCP OAuth ${endpoint} failed`, cause)),
        Effect.catchCause(() =>
          Effect.succeed(oauthError("server_error", "The authorization server could not complete the request", 500))
        ),
        Effect.withSpan(`McpOAuth.${endpoint}`, { kind: "server" })
      )
    )

  return {
    challenge: (error) => (metadataUrl === undefined ? "Bearer" : bearerChallenge(metadataUrl, error)),
    authenticate: async (secret) => {
      if (!enabled || resource === undefined) return undefined
      return runtime.runPromise(
        store.resolveOAuthAccessToken({
          hash: OAuthSecretHash.make(await runtime.runPromise(sha256Hex(secret))),
          resource
        })
      )
    },
    handle: async (request, context) => {
      if (resourceUrl === undefined) return undefined
      const url = new URL(request.url)
      if (
        request.method === "OPTIONS" &&
        (url.pathname.startsWith("/oauth/") || url.pathname.startsWith("/.well-known/"))
      ) {
        return new Response(null, {
          status: 204,
          headers: {
            "access-control-allow-origin": "*",
            "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
            "access-control-allow-headers": "content-type, authorization, mcp-protocol-version"
          }
        })
      }
      if (
        request.method === "GET" &&
        (url.pathname === metadataUrl?.slice(resourceUrl.origin.length) ||
          url.pathname === mcpOAuthPaths.protectedResource)
      )
        return protectedResourceMetadata()
      if (request.method === "GET" && url.pathname === mcpOAuthPaths.authorizationServer)
        return authorizationServerMetadata()
      if (request.method === "POST" && url.pathname === mcpOAuthPaths.register) {
        if (!registrationAllowed(context?.remoteAddress)) {
          return json({ error: "rate_limited", error_description: "Too many client registrations" }, 429, {
            "retry-after": "60"
          })
        }
        return run("register", register(request))
      }
      if (request.method === "GET" && url.pathname === mcpOAuthPaths.authorize)
        return run("authorize", authorize(request))
      if (request.method === "POST" && url.pathname === mcpOAuthPaths.deviceAuthorization)
        return run("deviceAuthorization", deviceAuthorization(request))
      if (request.method === "POST" && url.pathname === mcpOAuthPaths.token) return run("token", token(request))
      return undefined
    },
    dispose: () => runtime.dispose()
  }
}
