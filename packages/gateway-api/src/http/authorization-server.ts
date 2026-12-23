import { whenPresent, webCryptoLayer, type CryptoServices } from "@integragents/contracts"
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
import { httpsOnlyUrlPolicy, isLoopbackHostname, parseDestination } from "@integragents/integrations"
import { DateTime, Duration, Effect, Exit, Layer, ManagedRuntime, Option, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/http"
import type { GatewaySettings } from "./services.ts"

const ClientMetadata = Schema.Struct({
  client_id: Schema.optional(Schema.String),
  client_name: Schema.String.check(Schema.isMinLength(1)),
  redirect_uris: Schema.optional(Schema.Array(Schema.String)),
  client_uri: Schema.optional(Schema.String),
  logo_uri: Schema.optional(Schema.String),
  grant_types: Schema.optional(Schema.Array(Schema.String)),
  response_types: Schema.optional(Schema.Array(Schema.String)),
  token_endpoint_auth_method: Schema.optional(Schema.String),
  application_type: Schema.optional(Schema.String)
})

const DcrMetadata = Schema.Struct({
  client_name: Schema.String.check(Schema.isMinLength(1)),
  redirect_uris: Schema.optional(Schema.Array(Schema.String)),
  client_uri: Schema.optional(Schema.String),
  logo_uri: Schema.optional(Schema.String),
  grant_types: Schema.optional(Schema.Array(Schema.String)),
  response_types: Schema.optional(Schema.Array(Schema.String)),
  token_endpoint_auth_method: Schema.optional(Schema.String),
  application_type: Schema.optional(Schema.String)
})

class OAuthClientMetadataError extends Schema.TaggedError<OAuthClientMetadataError>()("OAuthClientMetadataError", {
  message: Schema.String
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

const parsedUrl = (value: string): URL | undefined => {
  try {
    return new URL(value)
  } catch {
    return undefined
  }
}

const validRedirectUri = (value: string): boolean => {
  const url = parsedUrl(value)
  if (url === undefined || url.hash !== "" || url.username !== "" || url.password !== "") return false
  return url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname))
}

const redirectUriRegistered = (registered: ReadonlyArray<string>, requested: string): boolean => {
  if (registered.includes(requested)) return true
  const url = parsedUrl(requested)
  if (url === undefined || url.protocol !== "http:" || !isLoopbackHostname(url.hostname)) return false
  url.port = ""
  return registered.includes(url.toString())
}

/** A client ID metadata document URL: HTTPS to a public host, with a path. */
const validCimdIdentifier = (value: string): URL | undefined => {
  const url = parseDestination(value, httpsOnlyUrlPolicy)
  return url === undefined || url.pathname === "/" ? undefined : url
}

const maxMetadataBytes = 64 * 1024

/** The body, refused once it passes `maxMetadataBytes` whatever content-length claimed. */
const cappedText = (response: HttpClientResponse.HttpClientResponse) =>
  Effect.suspend(() => {
    const decoder = new TextDecoder()
    return response.stream.pipe(
      Stream.runFoldEffect(
        () => ({ size: 0, text: "" }),
        (read, chunk) => {
          const size = read.size + chunk.length
          return size > maxMetadataBytes
            ? Effect.fail(new OAuthClientMetadataError({ message: "Client metadata is too large" }))
            : Effect.succeed({ size, text: read.text + decoder.decode(chunk, { stream: true }) })
        }
      ),
      Effect.map(({ text }) => text + decoder.decode())
    )
  })

const decodeClientMetadata = Schema.decodeUnknownEffect(Schema.fromJsonString(ClientMetadata))

export const deviceCodeGrantType = "urn:ietf:params:oauth:grant-type:device_code"

/**
 * A public client that either redirects a browser back with a code, or (a
 * device with no browser of its own, such as `i`) polls while a person
 * confirms its user code elsewhere. Never both.
 */
const safeMetadata = (metadata: typeof ClientMetadata.Type): boolean => {
  if (metadata.token_endpoint_auth_method !== undefined && metadata.token_endpoint_auth_method !== "none") return false
  const grants = metadata.grant_types ?? ["authorization_code"]
  const redirectUris = metadata.redirect_uris ?? []
  if (grants.includes(deviceCodeGrantType)) {
    return (
      grants.every((type) => type === deviceCodeGrantType || type === "refresh_token") &&
      redirectUris.length === 0 &&
      (metadata.response_types ?? []).length === 0
    )
  }
  return (
    redirectUris.length > 0 &&
    redirectUris.every(validRedirectUri) &&
    (metadata.response_types === undefined ||
      (metadata.response_types.includes("code") && metadata.response_types.every((type) => type === "code"))) &&
    grants.includes("authorization_code") &&
    grants.every((type) => type === "authorization_code" || type === "refresh_token")
  )
}

const GrantTypes = Schema.Struct({ grant_types: Schema.optional(Schema.Array(Schema.String)) })
const decodeGrantTypes = Schema.decodeUnknownOption(GrantTypes)

const registeredForDevices = (application: OAuthApplication): boolean =>
  Option.exists(decodeGrantTypes(application.metadata), (metadata) =>
    (metadata.grant_types ?? []).includes(deviceCodeGrantType)
  )

const validPkceValue = (value: string): boolean => /^[A-Za-z0-9._~-]{43,128}$/.test(value)

const metadataJson = (metadata: typeof ClientMetadata.Type): typeof Schema.Json.Type => ({
  client_name: metadata.client_name,
  redirect_uris: metadata.redirect_uris ?? [],
  ...whenPresent("client_id", metadata.client_id),
  ...whenPresent("client_uri", metadata.client_uri),
  ...whenPresent("logo_uri", metadata.logo_uri),
  ...whenPresent("grant_types", metadata.grant_types),
  ...whenPresent("response_types", metadata.response_types),
  ...whenPresent("token_endpoint_auth_method", metadata.token_endpoint_auth_method),
  ...whenPresent("application_type", metadata.application_type)
})

const supportedScopes = ["mcp", "offline_access"]

const deviceErrorDescriptions = {
  invalid_grant: "The device code is invalid or was already used",
  access_denied: "The person denied the request",
  expired_token: "The device code expired; start a new login",
  authorization_pending: "Waiting for a person to confirm the code"
} as const

/** Every grant is for the MCP resource and comes with a refresh token. */
const grantedScope = supportedScopes.join(" ")

/** Any order and either or both of `supportedScopes`; an omitted scope means `mcp`. */
const supportedScopeRequest = (scope: string): boolean =>
  scope
    .split(" ")
    .filter((value) => value.length > 0)
    .every((value) => supportedScopes.includes(value))

const bearerChallenge = (metadataUrl: string, error?: string): string =>
  `Bearer resource_metadata="${metadataUrl}", scope="${grantedScope}"${error === undefined ? "" : `, error="${error}"`}`

const oauthResourceUrl = (settings: GatewaySettings): URL | undefined => {
  const resource = settings.mcpUrl?.()
  const url = resource === undefined ? undefined : parsedUrl(resource)
  return url !== undefined &&
    (url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname)))
    ? url
    : undefined
}

export const mcpOAuthIssuer = (settings: GatewaySettings): string | undefined => oauthResourceUrl(settings)?.origin

/**
 * The gateway's HTTP API as an OAuth resource, apart from its MCP endpoint, so
 * a token issued for one never opens the other. `i` logs in for this one.
 */
export const gatewayApiResource = mcpOAuthIssuer

export interface McpOAuthAuthentication {
  readonly profile: Profile
  readonly actor: OAuthActor
  readonly expiresAt: Date
  readonly scope: "mcp"
}

export interface McpOAuthHandle {
  readonly enabled: boolean
  readonly resource: string | undefined
  readonly metadataUrl: string | undefined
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
  const servedResource = (value: string | null): value is string =>
    value !== null && (value === resource || value === apiResource)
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

  const applicationFor = (clientIdentifier: string) =>
    Effect.gen(function* () {
      const cimdUrl = validCimdIdentifier(clientIdentifier)
      if (cimdUrl === undefined) return yield* store.findOAuthApplication(clientIdentifier)
      const http = yield* HttpClient.HttpClient
      const metadata = yield* http
        .get(cimdUrl)
        .pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(cappedText),
          Effect.flatMap(decodeClientMetadata),
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.timeout("5 seconds")
        )
      if (metadata.client_id !== clientIdentifier || !safeMetadata(metadata)) {
        return yield* new OAuthClientMetadataError({
          message: "Client metadata is not valid for this authorization server"
        })
      }
      const existing = yield* store.findOAuthApplication(clientIdentifier)
      return yield* store.upsertOAuthApplication({
        id: existing?.id ?? (yield* newOAuthApplicationId),
        kind: "cimd",
        clientIdentifier,
        name: metadata.client_name,
        redirectUris: metadata.redirect_uris ?? [],
        metadata: metadataJson(metadata)
      })
    })

  const protectedResourceMetadata = () =>
    json({
      resource,
      authorization_servers: [issuer],
      bearer_methods_supported: ["header"],
      scopes_supported: supportedScopes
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

  const register = (request: Request) =>
    Effect.gen(function* () {
      const declared = Number(request.headers.get("content-length") ?? 0)
      if (declared > 64 * 1024) return oauthError("invalid_client_metadata", "Registration is too large", 413)
      const text = yield* Effect.promise(() => request.text())
      if (text.length > 64 * 1024) return oauthError("invalid_client_metadata", "Registration is too large", 413)
      const decoded = Schema.decodeUnknownExit(Schema.fromJsonString(DcrMetadata))(text)
      if (Exit.isFailure(decoded) || !safeMetadata(decoded.value)) {
        return oauthError("invalid_client_metadata", "Client metadata is not valid")
      }
      const id = yield* newOAuthApplicationId
      const clientIdentifier = `igo_client_${id}`
      const application = yield* store.upsertOAuthApplication({
        id,
        kind: "dcr",
        clientIdentifier,
        name: decoded.value.client_name,
        redirectUris: decoded.value.redirect_uris ?? [],
        metadata: metadataJson(decoded.value)
      })
      return json(
        {
          ...decoded.value,
          client_id: application.clientIdentifier,
          client_id_issued_at: Math.floor(application.createdAt.getTime() / 1_000),
          token_endpoint_auth_method: "none"
        },
        201
      )
    })

  const authorize = (request: Request) =>
    Effect.gen(function* () {
      if (resource === undefined || issuer === undefined) return oauthError("server_error", "OAuth is unavailable", 503)
      const query = new URL(request.url).searchParams
      const clientIdentifier = query.get("client_id")
      const redirectUri = query.get("redirect_uri")
      const requestedResource = query.get("resource")
      const challenge = query.get("code_challenge")
      const state = query.get("state")
      const scope = query.get("scope") ?? ""
      if (query.get("response_type") !== "code")
        return oauthError("unsupported_response_type", "Only response_type=code is supported")
      if (clientIdentifier === null || redirectUri === null || challenge === null)
        return oauthError("invalid_request", "client_id, redirect_uri, and code_challenge are required")
      if (query.get("code_challenge_method") !== "S256")
        return oauthError("invalid_request", "PKCE with S256 is required")
      if (!validPkceValue(challenge)) return oauthError("invalid_request", "code_challenge is not valid")
      if (!servedResource(requestedResource))
        return oauthError("invalid_target", "The resource must identify this gateway's MCP server or API")
      if (!supportedScopeRequest(scope))
        return oauthError("invalid_scope", `Only the ${supportedScopes.join(" and ")} scopes are supported`)
      const applicationResult = yield* Effect.exit(applicationFor(clientIdentifier))
      if (Exit.isFailure(applicationResult) || applicationResult.value === undefined) {
        return oauthError("invalid_client", "The OAuth application could not be verified")
      }
      const application = applicationResult.value
      if (!redirectUriRegistered(application.redirectUris, redirectUri))
        return oauthError("invalid_request", "redirect_uri is not registered")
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

  const deviceAuthorization = (request: Request) =>
    Effect.gen(function* () {
      if (issuer === undefined) return oauthError("server_error", "OAuth is unavailable", 503)
      const form = new URLSearchParams(yield* Effect.promise(() => request.text()))
      const requestedResource = form.get("resource")
      if (!servedResource(requestedResource))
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

  const issueTokens = (grant: {
    readonly grantId: OAuthGrantId
    readonly applicationId: OAuthApplication["id"]
    readonly resource: string
  }) =>
    Effect.gen(function* () {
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
  const exchangeDeviceCode = (deviceCode: string, clientIdentifier: string, requestedResource: string) =>
    Effect.gen(function* () {
      const application = yield* store.findOAuthApplication(clientIdentifier)
      const request = yield* store.takeOAuthDeviceRequest(OAuthSecretHash.make(yield* sha256Hex(deviceCode)))
      if (
        application === undefined ||
        request === undefined ||
        request.applicationId !== application.id ||
        request.resource !== requestedResource
      )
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

  const issueInitialTokens = (
    code: string,
    verifier: string,
    clientIdentifier: string,
    redirectUri: string,
    requestedResource: string
  ) =>
    Effect.gen(function* () {
      if (!validPkceValue(verifier)) return undefined
      const application = yield* store.findOAuthApplication(clientIdentifier)
      if (application === undefined) return undefined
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

  const refreshTokens = (refreshToken: string, clientIdentifier: string, requestedResource: string) =>
    Effect.gen(function* () {
      const application = yield* store.findOAuthApplication(clientIdentifier)
      if (application === undefined) return undefined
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

  const token = (request: Request) =>
    Effect.gen(function* () {
      if (resource === undefined) return oauthError("server_error", "OAuth is unavailable", 503)
      const declared = Number(request.headers.get("content-length") ?? 0)
      if (declared > 64 * 1024) return oauthError("invalid_request", "Token request is too large", 413)
      const text = yield* Effect.promise(() => request.text())
      if (text.length > 64 * 1024) return oauthError("invalid_request", "Token request is too large", 413)
      const form = new URLSearchParams(text)
      const clientIdentifier = form.get("client_id")
      const requestedResource = form.get("resource")
      if (clientIdentifier === null || !servedResource(requestedResource))
        return oauthError("invalid_request", "client_id and a resource this gateway serves are required")
      const grantType = form.get("grant_type")
      if (grantType === deviceCodeGrantType) {
        const exchanged = yield* exchangeDeviceCode(form.get("device_code") ?? "", clientIdentifier, requestedResource)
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
              clientIdentifier,
              form.get("redirect_uri") ?? "",
              requestedResource
            )
          : grantType === "refresh_token"
            ? yield* refreshTokens(form.get("refresh_token") ?? "", clientIdentifier, requestedResource)
            : undefined
      if (issued === undefined) return oauthError("invalid_grant", "The authorization grant is invalid or expired")
      return tokenResponse(issued)
    })

  const run = <E>(
    endpoint: string,
    effect: Effect.Effect<Response, E, HttpClient.HttpClient | CryptoServices>
  ): Promise<Response> =>
    runtime.runPromise(
      effect.pipe(
        Effect.tapCause((cause) => Effect.logWarning(`MCP OAuth ${endpoint} failed`, cause)),
        Effect.catchCause(() =>
          Effect.succeed(oauthError("server_error", "The authorization server could not complete the request", 500))
        ),
        Effect.withSpan(`McpOAuth.${endpoint}`, { kind: "server" })
      )
    )

  return {
    enabled,
    resource,
    metadataUrl,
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
      if (!enabled || issuer === undefined || resourceUrl === undefined) return undefined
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
            "access-control-allow-headers": "content-type, authorization"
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
