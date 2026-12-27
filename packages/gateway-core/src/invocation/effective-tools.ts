import {
  connectionOwner,
  connectionRefOf,
  connectionResourceUri,
  declaredUi,
  isDelegationTemplate,
  whenPresent,
  whenPresentMap
} from "@integragents/contracts"
import type { Json, SubjectId, ToolAddress, ToolIcon, ToolMeta, ToolSummary, ToolUi } from "@integragents/contracts"
import { Effect, Option } from "effect"
import type { Integrations } from "@integragents/integrations"
import { aliasForConnection } from "../domain.ts"
import type {
  Alias,
  ConnectionName,
  ConnectionRef,
  IntegrationSlug,
  ProfileId,
  ToolDecision,
  ToolName
} from "../domain.ts"
import type { GatewayStoreError, ProfileStore } from "../store/index.ts"
import { boundToolAddress } from "./execute.ts"

export type EffectiveTool = {
  readonly alias: Alias
  readonly tool: ToolName
  readonly connection: ConnectionRef
  readonly decision: ToolDecision
  /** The tool runs on the calling user's own connection; invocations must name a subject. */
  readonly delegated: boolean
  /** What the tool's source says about it; absent when the catalog no longer holds the tool. */
  readonly readOnly?: boolean
  readonly destructive?: boolean
  readonly idempotent?: boolean
  readonly openWorld?: boolean
  readonly title?: string
  readonly description?: string
  readonly inputSchema?: Json
  readonly outputSchema?: Json
  readonly icons?: ReadonlyArray<ToolIcon>
  readonly meta?: ToolMeta
  /** The MCP App its results render in, its view addressed through the gateway. */
  readonly ui?: ToolUi
}

type ToolHints = Pick<EffectiveTool, "readOnly" | "destructive" | "idempotent" | "openWorld" | "title" | "description">

const hintsOf = (tool: ToolSummary): ToolHints => ({
  readOnly: tool.readOnly,
  destructive: tool.destructive,
  idempotent: tool.idempotent,
  openWorld: tool.openWorld,
  ...whenPresent("title", tool.title),
  description: tool.description
})

/** A template names no connection of its own, so any user's connection of that name speaks for its tools. */
const hintKey = (integration: string, owner: string, connection: string, tool: string): string =>
  [integration, owner, connection, tool].join("\u0000")

const hintKeyOf = (connection: ConnectionRef, tool: ToolName): string =>
  hintKey(
    connection.integration,
    isDelegationTemplate(connection) ? "user" : connectionOwner(connection),
    connection.name,
    tool
  )

/**
 * A profile's tools with their decisions. Given the integration host, each one
 * also carries what its source says about it, and its schemas when asked for.
 */
/** A delegated tool acts for the credential's own person, so a credential bound to nobody cannot reach one. */
export const reachableBy =
  (subject: SubjectId | undefined) =>
  ({ connection }: Pick<EffectiveTool, "connection">): boolean =>
    subject !== undefined || !isDelegationTemplate(connection)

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

  if (options.schemas !== true) {
    const summaries = yield* host
      .toolSummaries(whenPresent("integration", options.integration))
      .pipe(
        Effect.catch((failure) =>
          Effect.logWarning(`No tool hints: ${failure.message}`).pipe(Effect.as<ReadonlyArray<ToolSummary>>([]))
        )
      )
    const hints = new Map<string, ToolHints>()
    for (const summary of summaries) {
      const hinted = hintsOf(summary)
      hints.set(hintKey(summary.integration, summary.owner, summary.connection, summary.name), hinted)
      if (summary.owner !== "org")
        hints.set(hintKey(summary.integration, "user", summary.connection, summary.name), hinted)
    }
    return base.map((entry) => ({ ...entry, ...hints.get(hintKeyOf(entry.connection, entry.tool)) }))
  }

  /** A template names no connection of its own; a person's connection of that name describes the tool, or any of the integration. */
  const addressOf = (entry: { readonly connection: ConnectionRef; readonly tool: ToolName }) =>
    isDelegationTemplate(entry.connection)
      ? host.listConnections({ integration: entry.connection.integration }).pipe(
          Effect.map((held) => {
            const sample =
              held.findLast(({ owner, name }) => owner !== "org" && name === entry.connection.name) ?? held[0]
            return sample === undefined
              ? Option.none<ToolAddress>()
              : Option.some(
                  boundToolAddress(connectionRefOf(sample.owner, sample.integration, sample.name), entry.tool)
                )
          }),
          Effect.catch(() => Effect.succeed(Option.none<ToolAddress>()))
        )
      : Effect.succeed(Option.some(boundToolAddress(entry.connection, entry.tool)))
  const addressed = yield* Effect.forEach(
    base,
    (entry) => Effect.map(addressOf(entry), (address) => ({ entry, address: Option.getOrUndefined(address) })),
    { concurrency: "unbounded" }
  )
  const described = yield* host
    .describeTools(addressed.flatMap(({ address }) => address ?? []))
    .pipe(
      Effect.catch((failure) =>
        Effect.as(
          Effect.logWarning(`No tool schemas: ${failure.message}`).pipe(
            Effect.annotateLogs({ operation: "listEffectiveTools.describe" })
          ),
          []
        )
      )
    )
  const toolAt = new Map(described.map((tool) => [tool.address, tool]))
  return addressed.map(({ entry, address }) => {
    const found = address === undefined ? undefined : toolAt.get(address)
    if (found === undefined) return entry
    return {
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
  })
})
