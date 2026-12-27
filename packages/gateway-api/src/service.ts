import {
  defaultArgumentRetentionDays,
  defaultGatewayPort,
  defaultTenantId,
  gatewayCoreLayer,
  GatewayStoreError,
  GatewayStoreService,
  generateApiKey,
  libsqlLayer,
  newProfileId,
  GatewayEvents,
  OAuthFlowSessions,
  catalogProfileTools,
  resolveEncryption,
  writeGatewayConfig,
  writeOperatorGatewayConfig
} from "@integragents/gateway-core"
import type { Encryption, GatewayCoreServices, GatewayStore } from "@integragents/gateway-core"
import type { GoogleIdentityOAuth } from "@integragents/gateway-core"
import { whenPresent, type CryptoServices } from "@integragents/contracts"
import { gatewayOrigin } from "@integragents/contracts/gateway-config"
import { webCryptoLayer } from "@integragents/contracts"
import { BlobStore, Egress, Integrations } from "@integragents/integrations"
import type { Connect, StorageError, UrlPolicy } from "@integragents/integrations"
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem"
import { Context, Effect, Exit, Layer, ManagedRuntime, Option, Scope } from "effect"
import type { HttpClient } from "effect/http"
import { SqlClient } from "effect/sql"
import { isLoopbackAddress, mayBorrowLocalCredential } from "./http/loopback.ts"
import { createGatewayHandler } from "./http/handler.ts"
import type { GatewayHandle, GatewayHandlerOptions, GatewayRequestContext } from "./http/handler.ts"
import type { RateLimits } from "./http/authority.ts"
import { authorizeInBrowser } from "./connection-oauth-browser.ts"
import { integrationsHome, traceFilePath } from "./paths.ts"
import { createWebAssets } from "./web-assets.ts"
import { defaultRateLimitPerMinute, gatewayEnvironment } from "./config.ts"
import { makeTelemetry } from "@integragents/observability"
import type { Telemetry } from "@integragents/observability"
import { gatewayVersion } from "@integragents/contracts"

export const localProfileName = "local"
export const localAgentProfileName = "local-agent"
const localKeyName = "This machine"

export interface GatewayService {
  readonly home: string
  readonly store: GatewayStore
  readonly blobs: BlobStore["Service"]
  readonly handle: (request: Request, context?: GatewayRequestContext) => Promise<Response>
  /** The gateway's tracer and loggers, for work a host runs outside a request. */
  readonly telemetry: Layer.Layer<never>
  /** Outbound HTTP under the gateway's URL policy, for work a host runs outside a request. */
  readonly egress: Layer.Layer<Egress | HttpClient.HttpClient>
  /** Writes out buffered spans and logs; a host that may be frozen between requests awaits it. */
  flushTelemetry(): Promise<void>
  close(): Promise<void>
}

export interface GatewayServiceOptions {
  /** How this platform opens outbound connections under the gateway's URL policy. */
  readonly connect: (policy: UrlPolicy) => Connect
  /** The database. Defaults to the SQLite file under `home`. */
  readonly sqlClient?: Layer.Layer<SqlClient.SqlClient>
  /** The master key. Defaults to the environment's, then the key file under `home`. */
  readonly encryption?: Encryption
  /** Whether a missing `INTEGRATIONS_MASTER_KEY` may fall back to the key file. Defaults to true. */
  readonly masterKeyFile?: boolean
  /** Where uploaded and oversized response bodies live. Defaults to files under `home`. */
  readonly blobs?: Layer.Layer<BlobStore, never, SqlClient.SqlClient>
  readonly home?: string
  readonly migrate?: boolean
  readonly maintenance?: boolean
  readonly retentionDays?: number
  readonly registryUrl?: string
  readonly publicUrl?: string
  readonly googleIdentity?: Pick<GoogleIdentityOAuth, "clientId" | "clientSecret">
  readonly localCallbackOrigin?: string
  readonly secureCookies?: boolean
  readonly allowSignup?: boolean
  readonly rateLimitPerMinute?: number
  readonly maxBodyBytes?: number
  /** Where finished spans are appended. Without one they only leave over OTLP, when configured. */
  readonly traceFile?: string
  /** Names this build of the host, so a start by the same build keeps the OpenAPI tools it compiled before. */
  readonly build?: string
}

interface GatewayCore {
  readonly home: string
  readonly services: Context.Context<GatewayCoreServices>
  readonly store: GatewayStore
  readonly handlerOptions: GatewayHandlerOptions
  readonly telemetry: Telemetry
  readonly egress: Layer.Layer<Egress | HttpClient.HttpClient>
  readonly disposeCore: () => Promise<void>
}

const signupOpen = (store: GatewayStore, explicitlyAllowed: boolean): Effect.Effect<boolean, GatewayStoreError> =>
  explicitlyAllowed ? Effect.succeed(true) : store.countLogins().pipe(Effect.map((count) => count === 0))

const startTelemetry = async (traceFile: string | undefined) => {
  const scope = await Effect.runPromise(Scope.make())
  const telemetry = await Effect.runPromise(
    makeTelemetry({
      serviceName: "integrations-gateway",
      serviceVersion: gatewayVersion,
      console: "leveled",
      traceFile
    }).pipe(Scope.provide(scope), Effect.provide(BunFileSystem.layer))
  )
  return { telemetry, stop: () => Effect.runPromise(Scope.close(scope, Exit.void)) }
}

const buildCore = async (options: GatewayServiceOptions): Promise<GatewayCore> => {
  const { telemetry, stop } = await startTelemetry(options.traceFile)
  try {
    const core = await buildCoreWith(options, telemetry)
    return {
      ...core,
      disposeCore: async () => {
        await core.disposeCore()
        await stop()
      }
    }
  } catch (error) {
    await stop()
    throw error
  }
}

const buildCoreWith = async (options: GatewayServiceOptions, telemetry: Telemetry): Promise<GatewayCore> => {
  const environment = await Effect.runPromise(gatewayEnvironment)
  const home = options.home ?? integrationsHome()
  const encryption =
    options.encryption ??
    (await resolveEncryption({
      ...whenPresent("envValue", Option.getOrUndefined(environment.masterKey)),
      ...whenPresent("keyFile", options.masterKeyFile === false ? undefined : `${home}/gateway.key`)
    }))
  const resolvePublicUrl = (): string | undefined =>
    options.publicUrl ?? Option.getOrUndefined(environment.publicUrl) ?? options.localCallbackOrigin
  const egress = Egress.layer(environment.urlPolicy, options.connect(environment.urlPolicy))

  const runtime = ManagedRuntime.make(
    gatewayCoreLayer({
      encryption,
      blobs: options.blobs ?? BlobStore.fileLayer(home),
      publicUrlOf: resolvePublicUrl,
      authorizeLocally: authorizeInBrowser,
      ...whenPresent("migrate", options.migrate),
      ...whenPresent("maintenance", options.maintenance),
      ...whenPresent("build", options.build)
    }).pipe(
      Layer.provide(Layer.mergeAll(options.sqlClient ?? libsqlLayer(`${home}/gateway.sqlite`), egress, telemetry.layer))
    )
  )
  let services: Context.Context<GatewayCoreServices>
  try {
    services = await runtime.runPromise(Effect.context<GatewayCoreServices>())
  } catch (error) {
    await runtime.dispose()
    throw error
  }
  const store = Context.get(services, GatewayStoreService)

  const googleClientId = options.googleIdentity?.clientId ?? Option.getOrUndefined(environment.googleClientId)
  const googleClientSecret =
    options.googleIdentity?.clientSecret ?? Option.getOrUndefined(environment.googleClientSecret)
  const googleIdentity: GoogleIdentityOAuth | undefined =
    googleClientId === undefined || googleClientSecret === undefined
      ? undefined
      : { clientId: googleClientId, clientSecret: googleClientSecret, publicUrlOf: resolvePublicUrl }

  const perMinute =
    options.rateLimitPerMinute ?? Option.getOrElse(environment.rateLimitPerMinute, () => defaultRateLimitPerMinute)
  const rateLimits: RateLimits = {
    principalPerMinute: perMinute,
    addressPerMinute: Math.max(20, Math.floor(perMinute / 5))
  }
  const withOrigin = (suffix: string) => (): string | undefined => {
    const origin = resolvePublicUrl()
    return origin === undefined ? undefined : `${origin.replace(/\/+$/, "")}${suffix}`
  }

  return {
    home,
    services,
    store,
    telemetry,
    egress,
    disposeCore: () => runtime.dispose(),
    handlerOptions: {
      store,
      integrationServices: services,
      oauth: Context.get(services, OAuthFlowSessions),
      events: Context.get(services, GatewayEvents),
      httpClient: egress,
      retentionDays: options.retentionDays ?? defaultArgumentRetentionDays,
      oauthCallbackUrl: withOrigin("/v1/oauth/callback"),
      mcpUrl: withOrigin("/mcp"),
      dashboardUrl: resolvePublicUrl,
      rateLimits,
      telemetry: telemetry.layer,
      ...whenPresent("maxBodyBytes", options.maxBodyBytes),
      sessions: {
        signupOpen: () => signupOpen(store, options.allowSignup ?? environment.allowSignup),
        secureCookies: options.secureCookies ?? false,
        ...whenPresent("google", googleIdentity)
      },
      ...whenPresent("registryUrl", options.registryUrl ?? Option.getOrUndefined(environment.registryUrl))
    }
  }
}

export const createGatewayService = async (options: GatewayServiceOptions): Promise<GatewayService> => {
  const core = await buildCore(options)
  const handle = createGatewayHandler(core.handlerOptions)

  let closed = false
  return {
    home: core.home,
    store: core.store,
    blobs: Context.get(core.services, BlobStore),
    handle: (request, context) => handle.handle(request, context),
    telemetry: core.telemetry.layer,
    egress: core.egress,
    flushTelemetry: () => Effect.runPromise(core.telemetry.flush),
    close: async () => {
      if (closed) return
      closed = true
      await handle.dispose()
      await core.disposeCore()
    }
  }
}

export interface ServeOptions {
  readonly connect: (policy: UrlPolicy) => Connect
  readonly encryption?: Encryption
  readonly port?: number
  readonly hostname?: string
  readonly home?: string
  readonly registryUrl?: string
  readonly publicUrl?: string
  readonly web?: boolean
  readonly webDirectory?: string
  readonly build?: string
}

export interface RunningGateway {
  readonly port: number
  readonly url: string
  readonly service: GatewayService
  readonly web: string | undefined
  stop(): Promise<void>
}

export const serveGateway = async (options: ServeOptions): Promise<RunningGateway> => {
  const hostname = options.hostname ?? "127.0.0.1"
  const boundToLoopback = isLoopbackAddress(hostname)
  const requestedPort = options.port ?? defaultGatewayPort
  const core = await buildCore({
    ...options,
    traceFile: traceFilePath(options.home ?? integrationsHome(), "gateway"),
    secureCookies: !boundToLoopback,
    masterKeyFile: boundToLoopback,
    ...whenPresent(
      "localCallbackOrigin",
      boundToLoopback && requestedPort !== 0 ? gatewayOrigin(hostname, requestedPort) : undefined
    )
  })

  try {
    const web =
      options.web === false
        ? undefined
        : await Effect.runPromise(
            createWebAssets({
              ...whenPresent("directories", options.webDirectory === undefined ? undefined : [options.webDirectory])
            })
          )

    let localSecret: string | undefined

    const handle: GatewayHandle = createGatewayHandler({
      ...core.handlerOptions,
      compressJson: true,
      signInProfiles: [localProfileName, localAgentProfileName],
      ...whenPresent("webAssets", web)
    })

    let server: ReturnType<typeof Bun.serve> | undefined
    let stopped = false

    const service: GatewayService = {
      home: core.home,
      store: core.store,
      blobs: Context.get(core.services, BlobStore),
      handle: (request, context) => handle.handle(request, context),
      telemetry: core.telemetry.layer,
      egress: core.egress,
      flushTelemetry: () => Effect.runPromise(core.telemetry.flush),
      close: async () => {
        if (stopped) return
        stopped = true
        server?.stop(true)
        await handle.dispose()
        await core.disposeCore()
      }
    }

    server = Bun.serve({
      hostname,
      port: requestedPort,
      fetch: async (request, running) => {
        running.timeout(request, 0)
        const remoteAddress = running.requestIP(request)?.address
        const borrow =
          localSecret !== undefined &&
          mayBorrowLocalCredential(request, {
            boundToLoopback,
            port: Number(running.port),
            remoteAddress
          })
        const requestContext: GatewayRequestContext = {
          ...whenPresent("remoteAddress", remoteAddress),
          ...whenPresent("localSecret", borrow && localSecret !== undefined ? localSecret : undefined)
        }
        return await service.handle(request, requestContext)
      }
    })

    const boundPort = Number(server.port)
    const url = gatewayOrigin(hostname, boundPort)
    localSecret = await Effect.runPromise(
      Effect.provide(
        ensureLocalCredential(core.store, Context.get(core.services, Integrations), core.home, {
          port: boundPort,
          url
        }),
        webCryptoLayer
      )
    )

    return {
      port: boundPort,
      url,
      service,
      web: web?.directory,
      stop: () => service.close()
    }
  } catch (error) {
    await core.disposeCore()
    throw error
  }
}

export const ensureLocalCredential = Effect.fn("Gateway.ensureLocalCredential")(function* (
  store: GatewayStore,
  integrations: Integrations["Service"],
  home: string,
  address: { readonly port: number; readonly url: string }
): Effect.fn.Return<string, GatewayStoreError | StorageError, CryptoServices> {
  const credentialFor = (name: string, capabilities: ReadonlyArray<"provision_connections" | "administer_gateway">) =>
    Effect.gen(function* () {
      const existing = yield* store.findProfileByName(defaultTenantId, name)
      const profile =
        existing === undefined
          ? yield* store.createProfile({
              id: yield* newProfileId,
              tenantId: defaultTenantId,
              name,
              capabilities,
              includeNewTools: true,
              tools: yield* catalogProfileTools(integrations)
            })
          : yield* store.updateProfileSettings(defaultTenantId, existing.id, { ...existing, capabilities })
      for (const key of yield* store.listApiKeys(profile.id)) {
        if (key.revokedAt === null) yield* store.revokeApiKey(defaultTenantId, key.id)
      }
      const key = yield* generateApiKey
      yield* store.addApiKey({ id: key.id, profileId: profile.id, name: localKeyName, hash: key.hash })
      return key.secret
    })
  const operatorSecret = yield* credentialFor(localProfileName, ["provision_connections", "administer_gateway"])
  const agentSecret = yield* credentialFor(localAgentProfileName, ["provision_connections"])
  yield* Effect.promise(() =>
    writeGatewayConfig(home, {
      ...address,
      apiKey: agentSecret,
      pid: process.pid
    })
  )
  yield* Effect.promise(() =>
    writeOperatorGatewayConfig(home, {
      ...address,
      apiKey: operatorSecret,
      pid: process.pid
    })
  )
  return operatorSecret
})
