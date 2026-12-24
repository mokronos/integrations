import { Context, Duration, Effect, Layer, Option, Result } from "effect"
import { RateLimiter } from "effect/persistence"
import { HttpEffect, HttpServerRequest, HttpServerResponse } from "effect/http"
import { Authority } from "./middleware.ts"
import {
  authenticateKey,
  authorizeProfileCapability,
  GatewayStoreService,
  OAuthSecretHash,
  sha256Hex
} from "@integragents/gateway-core"
import { SessionTokenHash } from "@integragents/gateway-core"
import { hashSessionToken } from "@integragents/gateway-core"
import {
  GatewayIncompatible,
  gatewayProtocolVersion,
  protocolVersionHeader,
  webCryptoLayer,
  type CryptoServices
} from "@integragents/contracts"
import type { GatewayStore } from "@integragents/gateway-core"
import {
  Identity,
  Forbidden,
  RequiredAccess,
  Unauthorized,
  Unmetered,
  rateLimitedResponse,
  refusedKey,
  requiredCapability
} from "./identity.ts"
import type { Access, Principal } from "./identity.ts"

export {
  callerProfileId,
  currentSession,
  decidedBy,
  Forbidden,
  Identity,
  requireProfileCaller,
  requireTenant,
  Unauthorized
} from "./identity.ts"
import { capture } from "./observability.ts"
import { gatewayApiResource } from "./authorization-server.ts"
import { GatewayConfig } from "./services.ts"
export type { Principal } from "./identity.ts"

const sessionCookieName = "integrations_session"

export const readSessionCookieValue = (header: string | undefined): Option.Option<string> => {
  if (header === undefined) return Option.none()
  for (const part of header.split(";")) {
    const equals = part.indexOf("=")
    if (equals === -1) continue
    if (part.slice(0, equals).trim() === sessionCookieName) {
      const value = part.slice(equals + 1).trim()
      return value.length === 0 ? Option.none() : Option.some(value)
    }
  }
  return Option.none()
}

const sessionCookieOptions = (options: { readonly maxAgeSeconds: number; readonly secure: boolean }) =>
  ({
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    secure: options.secure,
    maxAge: Duration.seconds(options.maxAgeSeconds)
  }) as const

export const setSessionCookie = (
  token: string,
  options: {
    readonly maxAgeSeconds: number
    readonly secure: boolean
  }
): Effect.Effect<void, never, HttpServerRequest.HttpServerRequest> =>
  HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(
      HttpServerResponse.setCookieUnsafe(response, sessionCookieName, token, sessionCookieOptions(options))
    )
  )

export const clearSessionCookie = (options: {
  readonly secure: boolean
}): Effect.Effect<void, never, HttpServerRequest.HttpServerRequest> =>
  HttpEffect.appendPreResponseHandler((_request, response) =>
    Effect.succeed(
      HttpServerResponse.setCookieUnsafe(
        response,
        sessionCookieName,
        "",
        sessionCookieOptions({ maxAgeSeconds: 0, secure: options.secure })
      )
    )
  )

const presentedSecret = (headers: Readonly<Record<string, string>>): Option.Option<string> => {
  const authorization = headers["authorization"]
  if (authorization !== undefined) {
    const match = /^Bearer\s+(.+)$/i.exec(authorization.trim())
    if (match?.[1] !== undefined) return Option.some(match[1])
  }
  const apiKey = headers["x-api-key"]
  return apiKey === undefined || apiKey.length === 0 ? Option.none() : Option.some(apiKey)
}

const sameOrigin = (headers: Readonly<Record<string, string>>): boolean => {
  const fetchSite = headers["sec-fetch-site"]?.trim().toLowerCase()
  if (fetchSite === "same-origin" || fetchSite === "none") return true
  const origin = headers["origin"]
  const host = headers["host"]
  if (origin === undefined || host === undefined) return false
  return Option.match(Option.liftThrowable(() => new URL(origin).host)(), {
    onNone: () => false,
    onSome: (originHost) => originHost === host.trim().toLowerCase()
  })
}

export interface RequestContext {
  readonly localSecret?: string
  readonly remoteAddress?: string
}

export const CurrentRequestContext = Context.Reference<RequestContext>("@integragents/gateway-api/RequestContext", {
  defaultValue: (): RequestContext => ({})
})

export interface RateLimits {
  readonly addressPerMinute: number
  readonly principalPerMinute: number
}

export interface AuthorityOptions {
  readonly rateLimits?: RateLimits
}

interface ResolvedAuthority {
  readonly store: GatewayStore
  /** The resource an OAuth access token must be issued for to open this API; none without OAuth. */
  readonly apiResource: string | undefined
}

const oauthAccessTokenPrefix = "igoa_"

const resolvePrincipal = Effect.fn("Authority.resolvePrincipal")(function* (
  options: ResolvedAuthority,
  headers: Readonly<Record<string, string>>,
  context: RequestContext
) {
  const secret = presentedSecret(headers)
  if (Option.isSome(secret) && secret.value.startsWith(oauthAccessTokenPrefix)) {
    const granted =
      options.apiResource === undefined
        ? undefined
        : yield* capture(
            options.store.resolveOAuthAccessToken({
              hash: OAuthSecretHash.make(yield* sha256Hex(secret.value)),
              resource: options.apiResource
            })
          )
    if (granted === undefined) return yield* new Unauthorized({ code: "invalid-token" })
    return { kind: "grant", profile: granted.profile, actor: granted.actor } satisfies Principal
  }
  if (Option.isSome(secret)) {
    const authentication = yield* capture(authenticateKey(options.store, secret.value))
    if (authentication.status !== "authenticated") {
      return yield* refusedKey(authentication.status)
    }
    return {
      kind: "key",
      profile: authentication.profile,
      key: authentication.key,
      secret: secret.value
    } satisfies Principal
  }

  const token = readSessionCookieValue(headers["cookie"])
  if (Option.isSome(token)) {
    const session = yield* capture(
      options.store.findLiveSession(SessionTokenHash.make(yield* hashSessionToken(token.value)))
    )
    if (session === undefined) return { kind: "anonymous", sessionExpired: true } satisfies Principal
    return {
      kind: "session",
      tenantId: session.tenantId,
      subjectId: session.subjectId,
      email: session.email,
      tokenHash: session.tokenHash
    } satisfies Principal
  }

  const localSecret = context.localSecret
  if (localSecret !== undefined) {
    const authentication = yield* capture(authenticateKey(options.store, localSecret))
    if (authentication.status === "authenticated") {
      return { kind: "local", profile: authentication.profile, key: authentication.key } satisfies Principal
    }
  }

  return { kind: "anonymous" } satisfies Principal
})

const admit = Effect.fn("Authority.admit")(function* (
  options: ResolvedAuthority,
  caller: Principal,
  access: Access,
  method: string,
  headers: Readonly<Record<string, string>>
) {
  if (caller.kind === "session" && method !== "GET" && !sameOrigin(headers)) {
    return yield* new Forbidden({ code: "cross-site" })
  }

  if (access === "public") return

  if (caller.kind === "session" || caller.kind === "local") {
    if (access === "delegated") {
      return yield* new Forbidden({ code: "not-permitted" })
    }
    return
  }

  if (caller.kind === "anonymous") {
    return yield* new Unauthorized({ code: caller.sessionExpired === true ? "session-expired" : "missing-credential" })
  }

  if (access === "human") return yield* new Forbidden({ code: "not-permitted" })

  const capability = requiredCapability(access)
  if (capability === undefined) return
  if (caller.kind === "grant") {
    if (!caller.profile.capabilities.includes(capability)) {
      return yield* new Forbidden({ code: "not-permitted", capability })
    }
    return
  }
  const authorization = yield* capture(authorizeProfileCapability(options.store, caller.secret, capability))
  if (authorization.status === "not-permitted") return yield* new Forbidden({ code: "not-permitted", capability })
  if (authorization.status !== "authorized") return yield* refusedKey(authorization.status)
})

const callerAttributes = (caller: Principal) => {
  switch (caller.kind) {
    case "session":
      return { "caller.kind": caller.kind, "tenant.id": caller.tenantId }
    case "key":
    case "local":
      return {
        "caller.kind": caller.kind,
        "profile.id": caller.profile.id,
        "api_key.id": caller.key.id,
        "tenant.id": caller.profile.tenantId
      }
    case "grant":
      return {
        "caller.kind": caller.kind,
        "profile.id": caller.profile.id,
        "oauth_grant.id": caller.actor.grantId,
        "tenant.id": caller.profile.tenantId
      }
    case "anonymous":
      return { "caller.kind": caller.kind }
  }
}

const principalKey = (caller: Principal): Option.Option<string> => {
  switch (caller.kind) {
    case "session":
      return Option.some(`subject:${caller.subjectId}`)
    case "key":
    case "local":
      return Option.some(`${caller.kind}:${caller.key.id}`)
    case "grant":
      return Option.some(`grant:${caller.actor.grantId}`)
    case "anonymous":
      return Option.none()
  }
}

const rateLimitWindow = Duration.minutes(1)

const refusalOf = (
  error: RateLimiter.RateLimiterError
): Effect.Effect<Option.Option<HttpServerResponse.HttpServerResponse>> =>
  error.reason._tag === "RateLimitExceeded"
    ? Effect.succeed(
        Option.some(rateLimitedResponse(Math.max(1, Math.ceil(Duration.toMillis(error.reason.retryAfter) / 1_000))))
      )
    : Effect.die(error)

/**
 * The gateway's own notion of who is calling: its API keys, its dashboard
 * session cookie, or the local host's borrowed credential. A host with its
 * own identity provides another `Authority` in its place.
 */
export const authorityLayer = (
  options: AuthorityOptions = {}
): Layer.Layer<Authority, never, GatewayStoreService | GatewayConfig> =>
  Layer.effect(
    Authority,
    Effect.gen(function* () {
      const store = yield* GatewayStoreService
      const resolved: ResolvedAuthority = { store, apiResource: gatewayApiResource(yield* GatewayConfig) }
      const limits = options.rateLimits
      const crypto = yield* Effect.context<CryptoServices>()
      const limiter = yield* RateLimiter.RateLimiter
      const meter = (key: string, limit: number) =>
        limiter
          .consume({ key, limit, window: rateLimitWindow })
          .pipe(Effect.as(Option.none<HttpServerResponse.HttpServerResponse>()), Effect.catch(refusalOf))

      return (httpEffect, { endpoint }) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          const context = yield* CurrentRequestContext
          const headers = request.headers
          const unmetered = Context.get(endpoint.annotations, Unmetered)

          const spoken = Option.fromNullishOr(headers[protocolVersionHeader]).pipe(Option.map(Number))
          if (Option.isSome(spoken) && spoken.value !== gatewayProtocolVersion) {
            return yield* new GatewayIncompatible({ expected: spoken.value, received: gatewayProtocolVersion })
          }

          const strangerRefused =
            unmetered || limits === undefined
              ? Effect.succeedNone
              : meter(`addr:${context.remoteAddress ?? "unknown"}`, limits.addressPerMinute)

          const resolution = yield* Effect.result(
            unmetered ? Effect.succeed<Principal>({ kind: "anonymous" }) : resolvePrincipal(resolved, headers, context)
          )
          if (Result.isFailure(resolution)) {
            const refused = yield* strangerRefused
            return Option.isSome(refused) ? refused.value : yield* resolution.failure
          }
          const caller = resolution.success
          yield* Effect.annotateCurrentSpan(callerAttributes(caller))

          const refused = yield* Option.match(principalKey(caller), {
            onNone: () => strangerRefused,
            onSome: (key) =>
              unmetered || limits === undefined ? Effect.succeedNone : meter(key, limits.principalPerMinute)
          })
          if (Option.isSome(refused)) return refused.value

          if (!unmetered) {
            const access = Context.getOrElse(endpoint.annotations, RequiredAccess, () => RequiredAccess.defaultValue())
            yield* admit(resolved, caller, access, request.method, headers)
          }

          return yield* Effect.provideService(httpEffect, Identity, caller)
        }).pipe(Effect.provideContext(crypto))
    })
  ).pipe(
    Layer.provide(RateLimiter.layer.pipe(Layer.provide(RateLimiter.layerStoreMemory))),
    Layer.provide(webCryptoLayer)
  )

export { Authority }
