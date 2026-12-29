import {
  connectionFor,
  connectionOwner,
  connectionRefKey,
  connectionRefOf,
  connectionResourceUri,
  declaredUi,
  isDelegationTemplate,
  userOwner,
  whenPresent,
  whenPresentMap
} from "@integragents/contracts"
import type { Connection, EffectiveTool, SubjectId, ToolSummary } from "@integragents/contracts"
import { Effect } from "effect"
import type { Duration } from "effect"
import type { Integrations, StorageError } from "@integragents/integrations"
import { aliasForConnection } from "../domain.ts"
import type { Alias, ConnectionName, ConnectionRef, IntegrationSlug, ProfileId, ToolName } from "../domain.ts"
import type { GatewayStoreError, ProfileStore } from "../store/index.ts"
import { boundToolAddress } from "./execute.ts"

type ToolHints = Pick<EffectiveTool, "readOnly" | "destructive" | "idempotent" | "openWorld" | "title" | "description">

const hintsOf = (tool: ToolSummary): ToolHints => ({
  readOnly: tool.readOnly,
  destructive: tool.destructive,
  idempotent: tool.idempotent,
  openWorld: tool.openWorld,
  ...whenPresent("title", tool.title),
  description: tool.description
})

/**
 * A template names no connection of its own. The caller's own connection
 * describes its tools, else another person's of that name, or any of the
 * integration.
 */
const describingConnection = (
  template: ConnectionRef,
  held: ReadonlyArray<Connection>,
  subject: SubjectId | undefined
): ConnectionRef | undefined => {
  const offered = held.filter(({ integration }) => integration === template.integration)
  const named = offered.filter(({ owner, name }) => owner !== "org" && name === template.name)
  const own = named.find(({ owner }) => subject !== undefined && owner === userOwner(subject))
  const sample = own ?? named.at(-1) ?? offered[0]
  return sample === undefined ? undefined : connectionRefOf(sample.owner, sample.integration, sample.name)
}

/** A delegated tool acts for the credential's own person, so a credential bound to nobody cannot reach one. */
export const reachableBy =
  (subject: SubjectId | undefined) =>
  ({ connection }: Pick<EffectiveTool, "connection">): boolean =>
    subject !== undefined || !isDelegationTemplate(connection)

/** How long a tool list waits for servers that are asked again; slower ones announce their changes later. */
export const toolListPatience: Duration.Input = "3 seconds"

/** Asks the servers behind the connections a profile reaches for their tools again, where the lists went stale. */
export const refreshProfileTools = Effect.fn("Invocation.refreshProfileTools")(function* (
  store: ProfileStore,
  integrations: Pick<Integrations["Service"], "refreshStaleTools">,
  profileId: ProfileId,
  options: { readonly subject: SubjectId | undefined; readonly patience?: Duration.Input }
): Effect.fn.Return<void, GatewayStoreError | StorageError> {
  const held = yield* store.listHeldConnections(profileId)
  const reached = held.flatMap((entry) => connectionFor(entry, options.subject) ?? [])
  yield* integrations.refreshStaleTools(
    reached.map((connection) => ({
      owner: connectionOwner(connection),
      integration: connection.integration,
      name: connection.name
    })),
    options.patience
  )
})

/**
 * A profile's tools with their decisions. Given the integration host, each one
 * also carries what its source says about it, and its schemas when asked for;
 * a tool its connection no longer offers is left out, though the profile keeps
 * its decision.
 */
export const listEffectiveTools = Effect.fn("Invocation.listEffectiveTools")(function* (
  store: ProfileStore,
  profileId: ProfileId,
  options: {
    readonly schemas?: boolean
    readonly integrations?: Pick<Integrations["Service"], "toolSummaries" | "listConnections" | "describeTools">
    readonly integration?: IntegrationSlug
    readonly connection?: ConnectionName
    readonly alias?: Alias
    readonly tool?: ToolName
    /** Whose connections describe the delegated tools, before anyone else's. */
    readonly subject?: SubjectId | undefined
    /** Lists tools their connection no longer offers too, so that a call to one can be answered. */
    readonly gone?: boolean
  } = {}
): Effect.fn.Return<ReadonlyArray<EffectiveTool>, GatewayStoreError> {
  const enabled = (yield* store.listProfileTools(profileId, options.tool)).filter(
    (profileTool) =>
      (options.integration === undefined || profileTool.connection.integration === options.integration) &&
      (options.connection === undefined || profileTool.connection.name === options.connection) &&
      (options.alias === undefined || aliasForConnection(profileTool.connection) === options.alias)
  )
  const base = enabled.map((profileTool): EffectiveTool => ({
    alias: aliasForConnection(profileTool.connection),
    tool: profileTool.tool,
    connection: profileTool.connection,
    decision: profileTool.decision,
    delegated: isDelegationTemplate(profileTool.connection)
  }))
  const host = options.integrations
  if (host === undefined) return base

  const connections = new Map(base.map(({ connection }) => [connectionRefKey(connection), connection]))
  const delegated = new Set(
    [...connections.values()].filter(isDelegationTemplate).map(({ integration }) => integration)
  )
  const held = (yield* Effect.forEach(delegated, (integration) =>
    host.listConnections({ integration }).pipe(Effect.orElseSucceed(() => []))
  )).flat()
  const describing = new Map(
    [...connections].map(([key, connection]) => [
      key,
      isDelegationTemplate(connection) ? describingConnection(connection, held, options.subject) : connection
    ])
  )
  const addressed = base.map((entry) => {
    const connection = describing.get(connectionRefKey(entry.connection))
    return { entry, address: connection === undefined ? undefined : boundToolAddress(connection, entry.tool) }
  })

  /** Nothing tells what an account nobody connected offers, so its tools stay listed. */
  const offered = <A>(address: string | undefined, found: A | undefined): boolean =>
    options.gone === true || address === undefined || found !== undefined

  if (options.schemas !== true) {
    const people = [...describing.values()].filter(
      (connection) => connection !== undefined && connection.owner !== "org"
    )
    const summaries = yield* Effect.forEach(
      [
        { ...whenPresent("integration", options.integration), owner: "org" as const },
        ...people.map((connection) => ({
          integration: connection.integration,
          owner: connectionOwner(connection),
          connection: connection.name
        }))
      ],
      host.toolSummaries
    ).pipe(Effect.catch((failure) => Effect.as(Effect.logWarning(`No tool hints: ${failure.message}`), undefined)))
    if (summaries === undefined) return base
    const hints = new Map(summaries.flat().map((summary) => [summary.address, hintsOf(summary)]))
    return addressed.flatMap(({ entry, address }) => {
      const said = address === undefined ? undefined : hints.get(address)
      return offered(address, said) ? [{ ...entry, ...said }] : []
    })
  }

  const described = yield* host
    .describeTools(addressed.flatMap(({ address }) => address ?? []))
    .pipe(
      Effect.catch((failure) =>
        Effect.as(
          Effect.logWarning(`No tool schemas: ${failure.message}`).pipe(
            Effect.annotateLogs({ operation: "listEffectiveTools.describe" })
          ),
          undefined
        )
      )
    )
  if (described === undefined) return base
  const toolAt = new Map(described.map((tool) => [tool.address, tool]))
  return addressed.flatMap(({ entry, address }): ReadonlyArray<EffectiveTool> => {
    const found = address === undefined ? undefined : toolAt.get(address)
    if (!offered(address, found)) return []
    if (found === undefined) return [entry]
    return [
      {
        ...entry,
        ...hintsOf(found),
        ...whenPresent("inputSchema", found.inputSchema),
        ...whenPresent("outputSchema", found.outputSchema),
        ...whenPresent("icons", found.icons),
        ...whenPresent("meta", found.meta),
        ...whenPresentMap("ui", declaredUi(found.meta), (ui) => ({
          ...ui,
          resourceUri: connectionResourceUri(entry.alias, ui.resourceUri)
        }))
      }
    ]
  })
})
