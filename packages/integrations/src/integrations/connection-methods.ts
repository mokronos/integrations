import { Clock, Duration, Effect, Option } from "effect"
import { connectionAddress, InvalidInput, OAuthReconnectRequired, whenPresent } from "@integragents/contracts"
import type {
  ConnectionName,
  ConnectionOwner,
  EventType,
  EventTypeDescriptor,
  IntegrationSlug
} from "@integragents/contracts"
import { findAuthMethod } from "../catalog/auth-methods.ts"
import { captureMcpTools, captureOpenApiTools } from "../catalog/capture.ts"
import { AuthTemplateSlug, gatewayOAuthClientSlug } from "../catalog/ids.ts"
import { CatalogStore } from "../catalog/store.ts"
import type { ConnectionRecord, IntegrationRecord } from "../catalog/store.ts"
import type { Tool as IntegrationTool } from "../tool.ts"
import { fromOAuthError } from "../errors.ts"
import type { OAuthError, StorageError } from "../errors.ts"
import { McpClient } from "../mcp/client.ts"
import { OAuthFlows } from "../oauth/flows.ts"
import { SpecCache } from "../openapi/cache.ts"
import type { ResolvedCredential } from "../openapi/invoke.ts"
import { connectionCredentialKey, CredentialStore } from "../storage/credentials.ts"
import { mcpCredential, requireMcpServer } from "./access.ts"
import type { ConnectionAccess } from "./access.ts"
import { toConnection, toTool } from "./views.ts"

export interface CreateConnectionOptions {
  readonly owner: ConnectionOwner
  readonly integration: IntegrationSlug
  readonly name: ConnectionName
  readonly template: AuthTemplateSlug
  readonly value?: string
  readonly values?: Readonly<Record<string, string>>
}

/**
 * How long a server's tool list is kept before it is asked again: what the
 * server said, within bounds that neither hammer it nor let a change sit for
 * days. A 2025-era server says nothing and is asked a few times a day.
 */
const toolListFreshness = (ttlMs: Option.Option<number>): number =>
  Option.match(ttlMs, {
    onNone: () => Duration.toMillis(Duration.hours(6)),
    onSome: (said) =>
      Math.min(Math.max(said, Duration.toMillis(Duration.minutes(5))), Duration.toMillis(Duration.hours(24)))
  })

/** A server that could not be asked for its tools is asked again after this. */
const refreshRetry = Duration.hours(1)

/** What a connection's tools are, apart from when they were captured, comparable as one string. */
const toolListing = (tools: ReadonlyArray<IntegrationTool>): string =>
  JSON.stringify(
    [...tools].sort((left, right) => left.name.localeCompare(right.name)).map((tool) => ({ ...tool, capturedAt: 0 }))
  )

/** What a connection's server listed as event types, once per name, as the catalog keeps them. */
const catalogEventTypes = (
  reference: { readonly owner: ConnectionOwner; readonly integration: IntegrationSlug; readonly name: ConnectionName },
  listed: ReadonlyArray<EventTypeDescriptor>,
  capturedAt: number
): ReadonlyArray<EventType> => {
  const byName = new Map<string, EventType>()
  for (const descriptor of listed) {
    if (byName.has(descriptor.name)) continue
    byName.set(descriptor.name, {
      ...descriptor,
      owner: reference.owner,
      integration: reference.integration,
      connection: reference.name,
      capturedAt
    })
  }
  return [...byName.values()]
}

export const connectionMethods = (access: ConnectionAccess) =>
  Effect.gen(function* () {
    const store = yield* CatalogStore
    const credentials = yield* CredentialStore
    const mcp = yield* McpClient
    const oauth = yield* OAuthFlows
    const specs = yield* SpecCache
    const { requireIntegration, requireConnection, resolveCredential } = access

    const listMcpTools = Effect.fn("Integrations.listMcpTools")(function* (
      integration: IntegrationRecord,
      credential: Option.Option<ResolvedCredential>
    ) {
      const listing = yield* mcp.listTools(yield* requireMcpServer(integration), mcpCredential(credential))
      if (integration.mcpEra !== listing.era) {
        yield* store.putIntegration({ ...integration, mcpEra: listing.era })
      }
      return listing
    })

    /** What the connection reaches with `credential`; nothing is stored until `store` runs. */
    const captureConnection = Effect.fn("Integrations.captureConnection")(function* (
      integration: IntegrationRecord,
      connection: ConnectionRecord,
      credential: Option.Option<ResolvedCredential>
    ) {
      const capturedAt = yield* Clock.currentTimeMillis
      const target = {
        owner: connection.owner,
        integration: integration.slug,
        connection: connection.name
      }

      const reference = { owner: connection.owner, integration: integration.slug, name: connection.name }
      if (integration.kind !== "mcp") {
        const tools = yield* captureOpenApiTools(target, yield* specs.load(integration), capturedAt)
        return { tools, store: store.replaceTools(reference, tools) }
      }
      const listing = yield* listMcpTools(integration, credential)
      const tools = yield* captureMcpTools(target, listing.tools, capturedAt)
      return {
        tools,
        store: Effect.gen(function* () {
          yield* store.replaceTools(reference, tools)
          if (Option.isSome(listing.eventTypes)) {
            yield* store.replaceEventTypes(
              reference,
              catalogEventTypes(reference, listing.eventTypes.value, capturedAt)
            )
          }
          yield* store.scheduleToolRefresh(reference, capturedAt + toolListFreshness(listing.ttlMs))
        })
      }
    })

    const recompileOpenApiTools = Effect.fn("Integrations.recompileOpenApiTools")(function* () {
      const stale = Map.groupBy(yield* store.connectionsFromOtherBuilds(), (connection) => connection.integration)
      yield* Effect.forEach(
        (yield* store.listIntegrations()).filter((integration) => stale.has(integration.slug)),
        (integration) =>
          Effect.gen(function* () {
            const spec = yield* specs.load(integration)
            const capturedAt = yield* Clock.currentTimeMillis
            yield* Effect.forEach(
              stale.get(integration.slug) ?? [],
              (connection) =>
                Effect.flatMap(
                  captureOpenApiTools(
                    { owner: connection.owner, integration: integration.slug, connection: connection.name },
                    spec,
                    capturedAt
                  ),
                  (captured) => store.replaceTools(connection, captured)
                ),
              { discard: true }
            )
          }).pipe(
            Effect.catch((failure) =>
              Effect.logWarning(`Kept the stored tools for ${integration.slug}: ${failure.message}`)
            )
          ),
        { discard: true }
      )
    })

    const createConnection = Effect.fn("Integrations.createConnection")(function* (options: CreateConnectionOptions) {
      const integration = yield* requireIntegration(options.integration)
      if (integration.kind === "host") {
        return yield* new InvalidInput({
          field: "integration",
          problem: `${integration.slug} is run by its host, which registers its connection itself`
        })
      }
      const method = findAuthMethod(integration.authMethods, options.template)
      if (Option.isNone(method)) {
        return yield* new InvalidInput({
          field: "template",
          problem: `${options.integration} does not offer ${options.template}`
        })
      }

      const address = connectionAddress({
        owner: options.owner,
        integration: options.integration,
        connection: options.name
      })

      const secret = options.values === undefined ? (options.value ?? "") : JSON.stringify(options.values)
      const now = yield* Clock.currentTimeMillis
      const record: ConnectionRecord = {
        owner: options.owner,
        integration: options.integration,
        name: options.name,
        template: options.template,
        provider: "local",
        createdAt: now
      }
      const credential =
        secret.length > 0 && method.value.kind !== "none"
          ? Option.some({ value: secret, placements: method.value.placements ?? [] })
          : yield* resolveCredential(integration, record)
      const captured = yield* captureConnection(integration, record, credential)
      if (secret.length > 0) yield* credentials.set(connectionCredentialKey(address), secret)
      yield* store.putConnection(record)
      yield* captured.store
      return yield* toConnection(record)
    })

    const refreshConnection = Effect.fn("Integrations.refreshConnection")(function* (reference: {
      readonly owner: ConnectionOwner
      readonly integration: IntegrationSlug
      readonly name: ConnectionName
    }) {
      const integration = yield* requireIntegration(reference.integration)
      const connection = yield* requireConnection(reference)
      // A host integration's tools come from its registration, not from a server to ask.
      if (integration.kind === "host") {
        const registered = yield* store.listTools({
          integration: reference.integration,
          owner: reference.owner,
          connection: reference.name
        })
        return registered.map(toTool)
      }
      const captured = yield* captureConnection(
        integration,
        connection,
        yield* resolveCredential(integration, connection)
      )
      yield* captured.store
      return captured.tools.map(toTool)
    })

    /**
     * Asks every MCP connection whose tool list is due for it again, and
     * answers the ones whose tools changed. A server that cannot be reached
     * is tried again later; the catalog keeps what it last said.
     */
    const refreshDueConnections = Effect.fn("Integrations.refreshDueConnections")(function* () {
      const now = yield* Clock.currentTimeMillis
      // Asked every minute, so the look itself is no span.
      const due = yield* store.connectionsDueForRefresh(now).pipe(Effect.withTracerEnabled(false))
      const outcomes = yield* Effect.forEach(
        due,
        (reference) =>
          Effect.gen(function* () {
            const filter = { integration: reference.integration, owner: reference.owner, connection: reference.name }
            const before = toolListing(yield* store.listTools(filter))
            const refreshed = yield* Effect.result(refreshConnection(reference))
            if (refreshed._tag === "Success") {
              return toolListing(yield* store.listTools(filter)) === before ? [] : [reference]
            }
            yield* Effect.logWarning("A connection's tool list could not be refreshed", refreshed.failure).pipe(
              Effect.annotateLogs({ integration: reference.integration, connection: reference.name })
            )
            yield* store.scheduleToolRefresh(reference, now + Duration.toMillis(refreshRetry))
            return []
          }),
        { concurrency: 4 }
      )
      return outcomes.flat()
    })

    const removeConnection = Effect.fn("Integrations.removeConnection")(function* (reference: {
      readonly owner: ConnectionOwner
      readonly integration: IntegrationSlug
      readonly name: ConnectionName
    }) {
      const address = connectionAddress({
        owner: reference.owner,
        integration: reference.integration,
        connection: reference.name
      })
      yield* store.removeConnection(reference)
      yield* credentials.remove(connectionCredentialKey(address))
    })

    return {
      createConnection,
      savedOAuthClientId: Effect.fn("Integrations.savedOAuthClientId")(function* (
        integration: IntegrationSlug,
        template: AuthTemplateSlug
      ) {
        const client = yield* store.findOAuthClient({
          owner: "org",
          slug: gatewayOAuthClientSlug(integration, template)
        })
        return Option.map(client, (found) => found.clientId)
      }),
      listConnections: Effect.fn("Integrations.listConnections")(function* (
        filter: {
          readonly integration?: IntegrationSlug
          readonly owner?: ConnectionOwner
        } = {}
      ) {
        const records = yield* store.listConnections(filter)
        const reauthorize = (record: ConnectionRecord, failure: OAuthReconnectRequired | OAuthError | StorageError) => {
          const presented = failure._tag === "OAuthError" ? fromOAuthError(failure, record.integration) : failure
          return toConnection(record, {
            status: "reauthorization_required",
            error: presented.message,
            // A storage failure is the gateway's own, not one the caller can act on.
            ...whenPresent("failure", presented._tag === "StorageError" ? undefined : presented)
          })
        }
        return yield* Effect.forEach(
          records,
          (record) => {
            if (record.provider !== "oauth") return toConnection(record)
            const lapsed = new OAuthReconnectRequired({ integration: record.integration, connection: record.name })
            if (record.oauthClient === undefined || record.oauthClientOwner === undefined) {
              return reauthorize(record, lapsed)
            }
            return oauth.standing(record).pipe(
              Effect.flatMap(
                Option.match({
                  onNone: () => reauthorize(record, lapsed),
                  onSome: (access) =>
                    toConnection(record, {
                      status: "connected",
                      ...whenPresent("expiresAt", access.expiresAt)
                    })
                })
              ),
              Effect.catch((cause) => reauthorize(record, cause))
            )
          },
          { concurrency: "unbounded" }
        )
      }),
      removeConnection,
      refreshConnection,
      refreshDueConnections,
      recompileOpenApiTools
    }
  })
