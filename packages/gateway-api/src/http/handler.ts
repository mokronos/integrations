import { ByteSize, Cause, Context, Effect, Exit, Layer, Option, Result, Schema, Scope } from "effect"
import { FileSystem, Path } from "effect"
import {
  Etag,
  HttpClient,
  HttpEffect,
  HttpMiddleware,
  HttpPlatform,
  HttpRouter,
  HttpServerError,
  HttpServerRequest
} from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { HttpApiSchemaError } from "effect/http-api/HttpApiError"
import { GatewayApi } from "./api.ts"
import { Authority, authorityLayer, CurrentRequestContext } from "./authority.ts"
import type { RateLimits } from "./authority.ts"
import {
  AdministrativeLayer,
  AuthLayer,
  DelegatedLayer,
  AppsLayer,
  FallbackLayer,
  OAuthLayer,
  ProvisioningLayer,
  SystemLayer
} from "./handlers.ts"
import { BackgroundScope, ControlPlaneAssets, GatewayConfig, SessionPolicy } from "./services.ts"
import { ErrorCapture, undeclaredFailure } from "./observability.ts"
import { errorResponse } from "./error-response.ts"
import { gzipReads } from "./compression.ts"
import { InvalidInput, PayloadTooLarge } from "@integragents/contracts"
import type { ErrorSink } from "./observability.ts"
import type { GatewaySettings, SignInPolicy } from "./services.ts"
import { defaultMaxUploadBytes, NonNegativeIntFromString, whenPresent } from "@integragents/contracts"
import type { IntegrationServices } from "@integragents/integrations"
import { ApprovalReviewer, GatewayEvents, GatewayStoreService, OAuthFlowSessions } from "@integragents/gateway-core"
import type { EventBus } from "@integragents/gateway-core"
import type { GatewayCoreServices } from "@integragents/gateway-core"
import { webCryptoLayer } from "@integragents/contracts"
import type { GatewayStore } from "@integragents/gateway-core"
import type { OAuthSessions } from "@integragents/gateway-core"
import type { WebAssets } from "../web-assets.ts"
import { createMcpGatewayHandler } from "./mcp.ts"
import { aiCatalogPath, serveDiscoveryDocument, serverCardPath } from "./server-card.ts"
import { createMcpOAuthHandler, mcpOAuthPaths } from "./authorization-server.ts"

export interface GatewayRequestContext {
  readonly localSecret?: string
  readonly remoteAddress?: string
}

export const gatewayServicesContext = (input: {
  readonly store: GatewayStore
  readonly integrationServices: Context.Context<IntegrationServices>
  readonly oauth: OAuthSessions
  readonly events: EventBus
  readonly reviewer?: ApprovalReviewer["Service"]
}): Context.Context<GatewayCoreServices> => {
  const services = input.integrationServices.pipe(
    Context.add(GatewayStoreService, input.store),
    Context.add(OAuthFlowSessions, input.oauth),
    Context.add(GatewayEvents, input.events)
  )
  return input.reviewer === undefined ? services : Context.add(services, ApprovalReviewer, input.reviewer)
}

export interface GatewayHandlerOptions extends GatewaySettings {
  readonly store: GatewayStore
  readonly integrationServices: Context.Context<IntegrationServices>
  readonly httpClient: Layer.Layer<HttpClient.HttpClient>
  readonly oauth: OAuthSessions
  /** Where the store's writes are announced; `/v1/events` streams them. */
  readonly events: EventBus
  /** Judges new calls that ask on `/v1/execute` and MCP before a human is notified. */
  readonly reviewer?: ApprovalReviewer["Service"]
  /** Who is calling. Defaults to the gateway's own keys, sessions, and local credential. */
  readonly authority?: Layer.Layer<Authority, never, GatewayStoreService>
  readonly sessions?: SignInPolicy
  readonly rateLimits?: RateLimits
  readonly maxBodyBytes?: number
  readonly maxUploadBytes?: number
  readonly webAssets?: WebAssets
  /** Gzips the JSON answers to reads. Leave it off behind an edge that compresses by itself. */
  readonly compressJson?: boolean
  /** The tracer, loggers, and log level every surface of this gateway reports through. */
  readonly telemetry?: Layer.Layer<never>
  readonly errorCapture?: ErrorSink
}

interface BodyLimits {
  readonly request: number
  readonly upload: number
}

// Blob uploads are the one route whose whole purpose is a large body.
const bodyLimitOf = (limits: BodyLimits, request: HttpServerRequest.HttpServerRequest): number =>
  new URL(request.url, "http://localhost").pathname === "/v1/blobs" ? limits.upload : limits.request

const bodyLimitLayer = (limits: BodyLimits) =>
  HttpRouter.use((router) =>
    router.addGlobalMiddleware((httpEffect) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
        const declared = Schema.decodeUnknownOption(NonNegativeIntFromString)(request.headers["content-length"])
        const limitBytes = bodyLimitOf(limits, request)
        return Option.getOrElse(declared, () => 0) > limitBytes
          ? Effect.succeed(errorResponse(new PayloadTooLarge({ limitBytes })))
          : Effect.provideService(httpEffect, HttpServerRequest.MaxBodySize, ByteSize.bytes(limitBytes))
      })
    )
  )

const gzipJson = gzipReads((contentType) => contentType.startsWith("application/json"))

const compressionLayer = HttpRouter.use((router) =>
  Effect.flatMap(HttpPlatform.HttpPlatform, (platform) =>
    router.addGlobalMiddleware((httpEffect) =>
      Effect.provideService(gzipJson(httpEffect), HttpPlatform.HttpPlatform, platform)
    )
  )
)

const requestPart = (kind: HttpApiSchemaError["kind"]): string => {
  switch (kind) {
    case "Params":
      return "path"
    case "Headers":
    case "ResponseHeaders":
      return "headers"
    case "Query":
      return "query"
    case "Body":
    case "Payload":
      return "body"
  }
}

const failureLayer = (limits: BodyLimits) =>
  HttpRouter.use((router) =>
    router.addGlobalMiddleware((httpEffect) =>
      Effect.catchCauseIf(
        httpEffect,
        (cause) => Cause.hasDies(cause) || Cause.hasFails(cause),
        (cause) => {
          const defect = Cause.findDefect(cause)
          const schemaError =
            Result.isSuccess(defect) && HttpApiSchemaError.is(defect.success) ? defect.success : undefined
          if (schemaError !== undefined) {
            return Effect.succeed(
              errorResponse(InvalidInput.fromSchemaError(requestPart(schemaError.kind), schemaError.cause))
            )
          }
          const unread =
            Result.isSuccess(defect) && defect.success instanceof HttpServerError.HttpServerError
              ? defect.success.reason
              : undefined
          if (unread?._tag === "RequestParseError" && unread.reason === "BodyTooLarge") {
            return Effect.succeed(
              errorResponse(new PayloadTooLarge({ limitBytes: bodyLimitOf(limits, unread.request) }))
            )
          }
          return Effect.map(undeclaredFailure(cause), errorResponse)
        }
      )
    )
  )

export const defaultMaxBodyBytes = 1024 * 1024

const settingsOf = (options: GatewayHandlerOptions): GatewaySettings => ({
  retentionDays: options.retentionDays,
  ...whenPresent("dashboardUrl", options.dashboardUrl),
  ...whenPresent("oauthCallbackUrl", options.oauthCallbackUrl),
  ...whenPresent("mcpUrl", options.mcpUrl),
  ...whenPresent("registryUrl", options.registryUrl),
  ...whenPresent("signInProfiles", options.signInProfiles)
})

export const gatewayAppLayer = (options: GatewayHandlerOptions) => {
  const errorCapture =
    options.errorCapture === undefined ? ErrorCapture.logging : Layer.succeed(ErrorCapture, options.errorCapture)

  const services = Layer.succeedContext(gatewayServicesContext(options))
  const dependencies = Layer.mergeAll(
    errorCapture,
    services,
    Layer.succeed(GatewayConfig, settingsOf(options)),
    options.sessions === undefined ? SessionPolicy.closed : Layer.succeed(SessionPolicy, options.sessions),
    ControlPlaneAssets.layerOf(options.webAssets)
  )

  const groups = Layer.mergeAll(
    SystemLayer,
    FallbackLayer,
    DelegatedLayer,
    ProvisioningLayer,
    AdministrativeLayer,
    AppsLayer,
    AuthLayer,
    OAuthLayer
  ).pipe(Layer.provide(dependencies))

  const platform = Layer.mergeAll(
    FileSystem.layerNoop({}),
    HttpPlatform.layer.pipe(Layer.provide(FileSystem.layerNoop({}))),
    HttpRouter.layer,
    Etag.layerWeak,
    Path.layer
  )
  const limits = {
    request: options.maxBodyBytes ?? defaultMaxBodyBytes,
    upload: options.maxUploadBytes ?? defaultMaxUploadBytes
  }
  const base = failureLayer(limits).pipe(
    Layer.provideMerge(bodyLimitLayer(limits)),
    Layer.provideMerge(options.compressJson === true ? compressionLayer : Layer.empty),
    Layer.provideMerge(platform),
    Layer.provideMerge(errorCapture)
  )
  const authority = (options.authority ?? authorityLayer(whenPresent("rateLimits", options.rateLimits))).pipe(
    Layer.provide(Layer.merge(services, Layer.succeed(GatewayConfig, settingsOf(options))))
  )
  return base.pipe(Layer.provideMerge(groups), Layer.provideMerge(authority))
}

/** Every path the gateway answers, as URL patterns; the rest belongs to the dashboard. */
export const gatewayRoutes: ReadonlyArray<string> = [
  "/v1/*",
  "/mcp",
  serverCardPath,
  aiCatalogPath,
  mcpOAuthPaths.protectedResource,
  `${mcpOAuthPaths.protectedResource}/*`,
  mcpOAuthPaths.authorizationServer,
  mcpOAuthPaths.register,
  mcpOAuthPaths.authorize,
  mcpOAuthPaths.deviceAuthorization,
  mcpOAuthPaths.token
]

export interface GatewayHandle {
  handle(request: Request, context?: GatewayRequestContext): Promise<Response>
  dispose(): Promise<void>
}

export const createGatewayHandler = (options: GatewayHandlerOptions): GatewayHandle => {
  const telemetry = options.telemetry ?? Layer.empty
  const background = Scope.makeUnsafe("parallel")
  const services = Context.add(gatewayServicesContext(options), BackgroundScope, background)
  const app = HttpApiBuilder.layer(GatewayApi).pipe(
    Layer.provideMerge(gatewayAppLayer(options)),
    HttpRouter.provideRequest(
      Layer.mergeAll(
        options.httpClient,
        webCryptoLayer,
        Layer.succeedContext(services),
        Layer.succeed(GatewayConfig, settingsOf(options)),
        options.errorCapture === undefined ? ErrorCapture.logging : Layer.succeed(ErrorCapture, options.errorCapture)
      )
    )
  )
  const web = HttpEffect.toWebHandlerLayerWith(
    app.pipe(
      Layer.provideMerge(
        Layer.merge(telemetry, HttpMiddleware.layerTracerDisabledForUrls(["/v1/health", "/v1/metadata", "/v1/events"]))
      )
    ),
    {
      toHandler: (context) => Effect.succeed(Context.getUnsafe(HttpRouter.HttpRouter)(context).asHttpEffect())
    }
  )
  const contextFor = (requestContext: GatewayRequestContext | undefined) =>
    requestContext === undefined
      ? undefined
      : Context.makeUnsafe(new Map([[String(CurrentRequestContext.key), requestContext]]))
  const oauth = createMcpOAuthHandler({
    store: options.store,
    settings: settingsOf(options),
    httpClient: options.httpClient,
    telemetry,
    ...whenPresent("registrationLimitPerMinute", options.rateLimits?.addressPerMinute)
  })
  const mcp = createMcpGatewayHandler({
    store: options.store,
    services,
    settings: settingsOf(options),
    httpClient: options.httpClient,
    telemetry,
    ...whenPresent("errorCapture", options.errorCapture),
    oauth
  })
  return {
    handle: async (request, requestContext) => {
      const oauthResponse = await oauth.handle(request, requestContext)
      if (oauthResponse !== undefined) return oauthResponse
      const discovery = serveDiscoveryDocument(request, settingsOf(options).mcpUrl?.())
      if (discovery !== undefined) return discovery
      return new URL(request.url).pathname === "/mcp"
        ? mcp.handle(request)
        : web.handler(request, contextFor(requestContext) ?? Context.empty())
    },
    dispose: async () => {
      await Effect.runPromise(Scope.close(background, Exit.void))
      await mcp.dispose()
      await oauth.dispose()
      await web.dispose()
    }
  }
}
