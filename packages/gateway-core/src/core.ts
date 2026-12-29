import { Context, Effect, Layer } from "effect"
import { HttpClient } from "effect/http"
import { SqlClient } from "effect/sql"
import { webCryptoLayer, whenPresent } from "@integragents/contracts"
import { BlobStore, CatalogStore, integrationLayer, Integrations } from "@integragents/integrations"
import type { Egress, IntegrationServices, StorageError } from "@integragents/integrations"
import { deliverDueApprovalNotifications } from "./approvals/webhooks.ts"
import { applyToolsChange, includeConnectionTools, pruneProfileTools } from "./profiles.ts"
import { ConnectionName, IntegrationSlug, userOwner } from "./domain.ts"
import type { Encryption } from "./crypto.ts"
import { maintenanceLoop } from "./maintenance.ts"
import { createOAuthSessions, OAuthSessionError, sqlOAuthSessionStore } from "./connection-oauth/sessions.ts"
import type { OAuthSessions } from "./connection-oauth/sessions.ts"
import type { LocalAuthorizer, OAuthOperations } from "./connection-oauth/flows.ts"
import { GatewayEvents, publishingIntegrations, publishingStore } from "./events.ts"
import { notifyingDecisions } from "./approvals/decided.ts"
import { GatewayStoreError, GatewayStoreService } from "./store/index.ts"

export class OAuthFlowSessions extends Context.Service<OAuthFlowSessions, OAuthSessions>()(
  "@integragents/gateway-core/OAuthFlowSessions"
) {}

export type GatewayCoreServices = GatewayStoreService | IntegrationServices | OAuthFlowSessions | GatewayEvents

export interface GatewayCoreOptions {
  readonly encryption: Encryption
  /** Where uploaded blobs live; the only thing the core keeps outside the database. */
  readonly blobs: Layer.Layer<BlobStore, never, SqlClient.SqlClient>
  /** Where OAuth callbacks and approval links resolve to, read when needed. */
  readonly publicUrlOf?: () => string | undefined
  /**
   * Whether authorization servers can fetch the client metadata document at the public URL, which they only do from
   * public addresses. Off, the gateway registers with servers that would accept the document. On when absent.
   */
  readonly clientMetadataDocument?: boolean
  /** Completes OAuth on a host-owned loopback listener when there is no public URL. */
  readonly authorizeLocally?: LocalAuthorizer
  /** Sweep expired approvals and deliver notifications on a timer. Off when the host schedules it. */
  readonly maintenance?: boolean
  /**
   * Names this build of the host, different for every build whose code differs. OpenAPI tools it compiled are kept
   * until another build starts; without it every start compiles them again.
   */
  readonly build?: string
}

const oauthSessionsLayer = (
  options: Pick<GatewayCoreOptions, "publicUrlOf" | "clientMetadataDocument" | "authorizeLocally">
): Layer.Layer<OAuthFlowSessions, never, SqlClient.SqlClient | GatewayStoreService | GatewayEvents | OAuthOperations> =>
  Layer.effect(
    OAuthFlowSessions,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const store = yield* GatewayStoreService
      const events = yield* GatewayEvents
      const host = yield* Effect.context<OAuthOperations>()
      const sessionStore = sqlOAuthSessionStore(sql)
      return yield* Effect.acquireRelease(
        Effect.sync(() =>
          createOAuthSessions(host, {
            store: {
              ...sessionStore,
              put: (session) =>
                Effect.tap(sessionStore.put(session), () =>
                  events.publish({ tenantId: session.request.bindingTenant, resource: "integrations" })
                )
            },
            ...whenPresent("publicUrlOf", options.publicUrlOf),
            ...whenPresent("clientMetadataDocument", options.clientMetadataDocument),
            ...whenPresent("authorizeLocally", options.authorizeLocally),
            onConnected: (session) =>
              session.request.bindingTenant === undefined ||
              session.state.status !== "connected" ||
              session.request.newConnection !== true
                ? Effect.void
                : includeConnectionTools({
                    store,
                    integrations: Context.get(host, Integrations),
                    tenantId: session.request.bindingTenant,
                    owner: session.request.subject === undefined ? "org" : userOwner(session.request.subject),
                    integration: IntegrationSlug.make(session.integration),
                    connection: ConnectionName.make(session.connection),
                    requestedBy: session.request.requestedBy
                  }).pipe(
                    Effect.asVoid,
                    Effect.mapError((cause) => new OAuthSessionError({ operation: "bindConnectedTools", cause }))
                  )
          })
        ),
        (sessions) => sessions.stop()
      )
    })
  )

/** The integration host, telling profiles and listening apps when a connection's tools change. */
const integrationsLayer = (options: Pick<GatewayCoreOptions, "encryption" | "blobs" | "build">) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const events = yield* GatewayEvents
      const store = publishingStore(yield* GatewayStoreService, events)
      return integrationLayer({
        encryption: options.encryption,
        blobs: options.blobs,
        ...whenPresent("build", options.build),
        onToolsChanged: (change) =>
          applyToolsChange(store, change).pipe(
            Effect.catch((failure) => Effect.logWarning("Profiles did not follow a connection's new tools", failure)),
            Effect.andThen(events.publish({ tenantId: undefined, resource: "integrations" }))
          )
      })
    })
  )

/**
 * Every write the store and the integration host commit is announced on the
 * gateway's event bus. Every decided call sends its `approval.decided`
 * notifications right away, rather than at the next maintenance sweep.
 */
const publishing = (options: Pick<GatewayCoreOptions, "publicUrlOf">) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const events = yield* GatewayEvents
      const raw = yield* Effect.context<GatewayStoreService | IntegrationServices | HttpClient.HttpClient>()
      const scope = yield* Effect.scope
      const published = publishingStore(Context.get(raw, GatewayStoreService), events)
      const deliver = Effect.suspend(() =>
        deliverDueApprovalNotifications({
          store: published,
          ...whenPresent("dashboardUrl", options.publicUrlOf?.())
        })
      ).pipe(
        Effect.provideService(HttpClient.HttpClient, Context.get(raw, HttpClient.HttpClient)),
        Effect.catchCause((cause) => Effect.logWarning("approval.decided delivery failed", cause))
      )
      const store = notifyingDecisions(published, Effect.asVoid(Effect.forkIn(deliver, scope)))
      return raw.pipe(
        Context.add(GatewayStoreService, store),
        Context.add(Integrations, publishingIntegrations(Context.get(raw, Integrations), events)),
        Context.add(GatewayEvents, events)
      )
    })
  )

const reconcileOnStart: Layer.Layer<
  never,
  GatewayStoreError | StorageError,
  GatewayStoreService | Integrations | CatalogStore
> = Layer.effectDiscard(
  Effect.gen(function* () {
    const store = yield* GatewayStoreService
    const catalog = yield* CatalogStore
    const integrations = yield* Integrations
    yield* integrations.recompileOpenApiTools()
    const tenants = yield* store.listTenants()
    yield* Effect.forEach(tenants, (tenant) => pruneProfileTools({ store, catalog, tenantId: tenant.id }), {
      discard: true
    })
  })
)

const maintenanceLayer = (
  options: Pick<GatewayCoreOptions, "publicUrlOf">
): Layer.Layer<never, never, GatewayStoreService | BlobStore | HttpClient.HttpClient> =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* GatewayStoreService
      const blobs = yield* BlobStore
      const publicUrlOf = options.publicUrlOf
      yield* Effect.forkScoped(
        maintenanceLoop(
          store,
          blobs,
          Effect.suspend(() =>
            deliverDueApprovalNotifications({ store, ...whenPresent("dashboardUrl", publicUrlOf?.()) })
          )
        ).pipe(Effect.provide(webCryptoLayer))
      )
    })
  )

/**
 * Everything the gateway is, short of a transport: the store, the integration
 * host, and OAuth sessions on one `SqlClient`. A host that owns the process
 * provides this once and calls the core functions or mounts the API on top.
 */
export const gatewayCoreLayer = (
  options: GatewayCoreOptions
): Layer.Layer<
  GatewayCoreServices,
  GatewayStoreError | StorageError,
  SqlClient.SqlClient | HttpClient.HttpClient | Egress
> => {
  const base = publishing(options).pipe(
    Layer.provide(
      integrationsLayer(options).pipe(
        Layer.provideMerge(
          Layer.mergeAll(GatewayStoreService.layer({ encryption: options.encryption }), GatewayEvents.layer)
        )
      )
    )
  )
  return Layer.mergeAll(
    oauthSessionsLayer(options),
    reconcileOnStart,
    options.maintenance === false ? Layer.empty : maintenanceLayer(options)
  ).pipe(Layer.provideMerge(base))
}
