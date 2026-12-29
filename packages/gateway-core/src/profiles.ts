import type {
  CatalogStore,
  ConnectionReference,
  HostIntegrationDefinition,
  IntegrationFailure,
  Integrations,
  StorageError,
  ToolsChange
} from "@integragents/integrations"
import type { Tool, ToolSummary } from "@integragents/contracts"
import { Effect } from "effect"
import {
  aliasForConnection,
  connectionFor,
  connectionOwner,
  connectionRefKey,
  isDelegationTemplate,
  onlyAccount,
  profileConnectionRef,
  sameConnectionRef,
  userOwner,
  type Alias,
  type ConnectionName,
  type ConnectionOwner,
  type IntegrationSlug,
  type ProfileId,
  type ProfileToolInput,
  type SubjectId,
  type TenantId
} from "./domain.ts"
import type { IdentityStore, ProfileStore, GatewayStoreError } from "./store/index.ts"

type ProfileCatalog = Pick<Integrations["Service"], "toolSummaries">

/** The tool as profiles name it, decided the way its source suggests: reads run, the rest ask. */
const asProfileTool = ({ owner, integration, connection, name, defaultDecision }: ToolSummary): ProfileToolInput => ({
  connection: profileConnectionRef(owner, integration, connection),
  tool: name,
  decision: defaultDecision
})

/**
 * Every shared tool the gateway can reach, or those of one connection, with
 * the decision their source suggests. A person's own connection gives the
 * tools of their delegation template.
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
  return summaries.map(asProfileTool)
})

/** A connection the profile reaches, and the alias its tools and resources go by. */
export interface ProfileConnection {
  readonly alias: Alias
  readonly reference: ConnectionReference
}

/** The connections a profile has a tool on, but for those of a person who has not connected them. */
export const listProfileConnections = Effect.fnUntraced(function* (input: {
  readonly store: Pick<ProfileStore, "listHeldConnections">
  readonly integrations: Pick<Integrations["Service"], "listConnections">
  readonly profileId: ProfileId
  /** The person whose own connections it reaches; only shared ones when it acts for nobody. */
  readonly subject: SubjectId | undefined
}): Effect.fn.Return<ReadonlyArray<ProfileConnection>, GatewayStoreError | StorageError> {
  const { integrations, subject } = input
  const held = yield* input.store.listHeldConnections(input.profileId)
  const own =
    held.some(isDelegationTemplate) && subject !== undefined
      ? yield* integrations.listConnections({ owner: userOwner(subject) })
      : []
  return held.flatMap((entry): ReadonlyArray<ProfileConnection> => {
    const connection = connectionFor(entry, subject)
    if (connection === undefined) return []
    const { integration, name } = connection
    const connected =
      !isDelegationTemplate(entry) || own.some((mine) => mine.integration === integration && mine.name === name)
    return connected
      ? [{ alias: aliasForConnection(entry), reference: { owner: connectionOwner(connection), integration, name } }]
      : []
  })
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
 * A connection's server lists other tools than it did. Profiles that hold the
 * connection and take new tools get those that appeared. What was there before
 * and a profile does not hold was left out of it, and stays out.
 */
export const applyToolsChange = Effect.fn("Profiles.applyToolsChange")(function* (
  store: IdentityStore & ProfileStore,
  { connection, before, after }: ToolsChange
): Effect.fn.Return<void, GatewayStoreError> {
  // Its first tools: whoever connected it brings it into profiles.
  if (before.length === 0) return
  const ref = profileConnectionRef(connection.owner, connection.integration, connection.name)
  const tenants = yield* store.listTenants()
  const profiles = (yield* Effect.forEach(tenants, (tenant) => store.listProfiles(tenant.id))).flat()
  yield* Effect.forEach(
    profiles.filter((profile) => profile.revokedAt === null),
    (profile) =>
      Effect.gen(function* () {
        const held = yield* store.listHeldConnections(profile.id)
        if (!held.some((candidate) => sameConnectionRef(candidate, ref))) return
        yield* store.declineProfileTools(
          profile.id,
          before.map((tool) => ({ connection: ref, tool }))
        )
        if (profile.includeNewTools) yield* store.addProfileTools(profile.id, after.map(asProfileTool))
      }),
    { discard: true }
  )
})

/**
 * A connection that just came up joins the profile it was made for and every
 * profile that asked for new tools. A profile that has it already, because
 * others connected their own accounts or this one was connected before, gets
 * only what it has not decided about.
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
  const elsewhere = (yield* input.integrations.toolSummaries({ integration: input.integration })).filter(
    ({ owner, connection }) => owner !== input.owner || connection !== input.connection
  )
  yield* Effect.forEach(
    profiles,
    (profile) =>
      Effect.gen(function* () {
        const held = yield* store.listHeldConnections(profile.id)
        if (held.some((connection) => sameConnectionRef(connection, joining))) {
          if (!profile.includeNewTools) return
          yield* store.declineProfileTools(
            profile.id,
            elsewhere.map(({ name }) => ({ connection: joining, tool: name }))
          )
        }
        yield* store.addProfileTools(profile.id, added)
      }),
    { discard: true }
  )
})

/**
 * Catalogs a host integration, as a host does on every start. The first time
 * its connection appears, its tools join every profile that takes new tools,
 * with the decision their hints suggest; tools a later registration adds join
 * those of them that hold the connection.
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
