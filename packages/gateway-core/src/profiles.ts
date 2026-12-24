import type {
  HostIntegrationDefinition,
  IntegrationFailure,
  Integrations,
  StorageError
} from "@integragents/integrations"
import type { Tool } from "@integragents/contracts"
import { Effect } from "effect"
import {
  ConnectionName,
  connectionRefKey,
  type ConnectionRef,
  type IntegrationSlug,
  type ProfileId,
  type ProfileToolInput,
  type TenantId
} from "./domain.ts"
import type { IdentityStore, ProfileStore, GatewayStoreError } from "./store/index.ts"

type ProfileCatalog = Pick<Integrations["Service"], "toolSummaries">

const routeKey = (connection: ConnectionRef, tool: string): string => `${connectionRefKey(connection)}\u0000${tool}`

/** Every org tool the gateway can reach, decided the way its source suggests: reads run, the rest ask. */
export const catalogProfileTools = Effect.fn("Profiles.catalogTools")(function* (
  integrations: ProfileCatalog,
  scope: { readonly integration?: IntegrationSlug; readonly connection?: ConnectionName } = {}
) {
  const summaries = yield* integrations.toolSummaries(scope)
  const tools = new Map<string, ProfileToolInput>()
  for (const summary of summaries) {
    if (summary.owner !== "org") continue
    const connection = { owner: "org", integration: summary.integration, name: summary.connection } as const
    const key = routeKey(connection, summary.name)
    tools.set(key, {
      connection,
      tool: summary.name,
      decision:
        tools.get(key)?.decision === "require_approval" || summary.defaultDecision === "require_approval"
          ? "require_approval"
          : "allow"
    })
  }
  return [...tools.values()]
})

/** Drops tools on org connections the integration host no longer holds. */
export const pruneProfileTools = Effect.fn("Profiles.prune")(function* (input: {
  readonly store: ProfileStore
  readonly integrations: ProfileCatalog
  readonly tenantId: TenantId
}): Effect.fn.Return<void, GatewayStoreError | StorageError> {
  const { store, tenantId } = input
  const catalog = yield* catalogProfileTools(input.integrations)
  const live = new Set(catalog.map((entry) => connectionRefKey(entry.connection)))
  const held = yield* store.listProfileConnections(tenantId)
  yield* Effect.forEach(
    held.filter((connection) => connection.owner === "org" && !live.has(connectionRefKey(connection))),
    (connection) => store.removeProfileConnection(tenantId, connection),
    { discard: true }
  )
})

/**
 * A connection that just came up joins the profile it was made for and every
 * profile that asked for new tools. Tools a vendor adds later do not: those
 * wait for a human.
 */
export const includeConnectionTools = Effect.fn("Profiles.includeConnection")(function* (input: {
  readonly store: ProfileStore
  readonly integrations: ProfileCatalog
  readonly tenantId: TenantId
  readonly integration: IntegrationSlug
  readonly connection: ConnectionName
  /** The profile whose app asked for the connection. */
  readonly requestedBy?: ProfileId | undefined
}): Effect.fn.Return<void, GatewayStoreError | StorageError> {
  const { store } = input
  const profiles = (yield* store.listProfiles(input.tenantId)).filter(
    (profile) => (profile.includeNewTools || profile.id === input.requestedBy) && profile.revokedAt === null
  )
  if (profiles.length === 0) return
  const added = yield* catalogProfileTools(input.integrations, {
    integration: input.integration,
    connection: input.connection
  })
  yield* Effect.forEach(
    profiles,
    (profile) =>
      Effect.gen(function* () {
        const tools = yield* store.listProfileTools(profile.id)
        const held = new Set(tools.map((tool) => routeKey(tool.connection, tool.tool)))
        const missing = added.filter((tool) => !held.has(routeKey(tool.connection, tool.tool)))
        if (missing.length > 0) yield* store.replaceProfileTools(profile.id, [...tools, ...missing])
      }),
    { discard: true }
  )
})

/** Drops the tools that named exactly this connection. A user's connection leaving keeps the template. */
export const forgetConnection = Effect.fn("Profiles.forgetConnection")(function* (input: {
  readonly store: ProfileStore
  readonly tenantId: TenantId
  readonly connection: ConnectionRef
}): Effect.fn.Return<void, GatewayStoreError> {
  yield* input.store.removeProfileConnection(input.tenantId, input.connection)
})

/**
 * Catalogs a host integration, as a host does on every start. The first time
 * its connection appears, its tools join every profile that takes new tools,
 * with the decision their hints suggest; later registrations leave profiles
 * as their administrators left them.
 */
export const registerHostIntegration = Effect.fn("Profiles.registerHostIntegration")(function* (input: {
  readonly store: IdentityStore & ProfileStore
  readonly integrations: Pick<Integrations["Service"], "registerHostIntegration" | "listConnections" | "toolSummaries">
  readonly definition: HostIntegrationDefinition
}): Effect.fn.Return<ReadonlyArray<Tool>, GatewayStoreError | IntegrationFailure> {
  const { store, integrations, definition } = input
  const connection = definition.connection ?? ConnectionName.make("default")
  const held = yield* integrations.listConnections({ integration: definition.slug, owner: "org" })
  const tools = yield* integrations.registerHostIntegration(definition)
  if (held.some((entry) => entry.name === connection)) return tools
  const tenants = yield* store.listTenants()
  yield* Effect.forEach(
    tenants,
    (tenant) =>
      includeConnectionTools({
        store,
        integrations,
        tenantId: tenant.id,
        integration: definition.slug,
        connection
      }),
    { discard: true }
  )
  return tools
})
