import type {
  CatalogStore,
  HostIntegrationDefinition,
  IntegrationFailure,
  Integrations,
  StorageError
} from "@integragents/integrations"
import type { Tool } from "@integragents/contracts"
import { Effect } from "effect"
import {
  connectionRefKey,
  onlyAccount,
  profileConnectionRef,
  sameConnectionRef,
  type ConnectionName,
  type ConnectionOwner,
  type IntegrationSlug,
  type ProfileId,
  type ProfileToolInput,
  type TenantId
} from "./domain.ts"
import type { IdentityStore, ProfileStore, GatewayStoreError } from "./store/index.ts"

type ProfileCatalog = Pick<Integrations["Service"], "toolSummaries">

/**
 * Every shared tool the gateway can reach, or those of one connection, decided
 * the way their source suggests: reads run, the rest ask. A person's own
 * connection gives the tools of their delegation template.
 */
export const catalogProfileTools = Effect.fn("Profiles.catalogTools")(function* (
  integrations: ProfileCatalog,
  scope: {
    readonly owner?: ConnectionOwner
    readonly integration?: IntegrationSlug
    readonly connection?: ConnectionName
  } = {}
) {
  const summaries = yield* integrations.toolSummaries({ owner: "org", ...scope })
  return summaries.map(({ owner, integration, connection, name, defaultDecision }): ProfileToolInput => ({
    connection: profileConnectionRef(owner, integration, connection),
    tool: name,
    decision: defaultDecision
  }))
})

/** Drops tools on org connections the catalog no longer holds. */
export const pruneProfileTools = Effect.fn("Profiles.prune")(function* (input: {
  readonly store: ProfileStore
  readonly catalog: Pick<CatalogStore["Service"], "listConnections">
  readonly tenantId: TenantId
}): Effect.fn.Return<void, GatewayStoreError | StorageError> {
  const { store, tenantId } = input
  const connections = yield* input.catalog.listConnections({ owner: "org" })
  const live = new Set(
    connections.map(({ integration, name }) => connectionRefKey({ owner: "org", integration, name }))
  )
  const held = yield* store.listProfileConnections(tenantId)
  yield* Effect.forEach(
    held.filter((connection) => connection.owner === "org" && !live.has(connectionRefKey(connection))),
    (connection) => store.removeProfileConnection(tenantId, connection),
    { discard: true }
  )
})

/**
 * A connection that just came up joins the profile it was made for and every
 * profile that asked for new tools, unless the profile has it already, as one
 * that others connected their own accounts for does. Tools a vendor adds later
 * do not: those wait for a human.
 */
export const includeConnectionTools = Effect.fn("Profiles.includeConnection")(function* (input: {
  readonly store: ProfileStore
  readonly integrations: ProfileCatalog
  readonly tenantId: TenantId
  readonly owner: ConnectionOwner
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
    owner: input.owner,
    integration: input.integration,
    connection: input.connection
  })
  const joining = profileConnectionRef(input.owner, input.integration, input.connection)
  yield* Effect.forEach(
    profiles,
    (profile) =>
      Effect.gen(function* () {
        const held = yield* store.listHeldConnections(profile.id)
        if (held.some((connection) => sameConnectionRef(connection, joining))) return
        yield* store.addProfileTools(profile.id, added)
      }),
    { discard: true }
  )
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
  const connection = definition.connection ?? onlyAccount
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
        owner: "org",
        integration: definition.slug,
        connection
      }),
    { discard: true }
  )
  return tools
})
