import { Clock, Duration, Effect, Fiber, FiberMap, Option } from "effect"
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
import type { ConnectionRecord, ConnectionReference, IntegrationRecord } from "../catalog/store.ts"
import { fromOAuthError } from "../errors.ts"
import type { OAuthError, StorageError } from "../errors.ts"
import { McpClient } from "../mcp/client.ts"
import { OAuthFlows } from "../oauth/flows.ts"
import { SpecCache } from "../openapi/cache.ts"
import type { ResolvedCredential } from "../openapi/invoke.ts"
import { connectionCredentialKey, CredentialStore } from "../storage/credentials.ts"
import { mcpCredential, requireMcpServer } from "./access.ts"
import type { ConnectionAccess } from "./access.ts"
import type { ToolLists } from "./tool-lists.ts"
import { toConnection, toTool } from "./views.ts"

export interface CreateConnectionOptions {
  readonly owner: ConnectionOwner
  readonly integration: IntegrationSlug
  readonly name: ConnectionName
  readonly template: AuthTemplateSlug
  readonly value?: string
  readonly values?: Readonly<Record<string, string>>
}

/** How long a tool list is used before the next use asks for it again, when its server does not say. */
const unstatedFreshness = Duration.minutes(10)

/** What the server said, within bounds: many agents may list in the same minute, and no list is trusted for days. */
const toolListFreshness = (ttlMs: Option.Option<number>): number =>
  Duration.toMillis(
    Duration.clamp(Option.match(ttlMs, { onNone: () => unstatedFreshness, onSome: (said) => Duration.millis(said) }), {
      minimum: Duration.minutes(1),
      maximum: Duration.hours(24)
    })
  )

/** A server that could not be asked for its tools is left alone for this long. */
const refreshRetry = Duration.minutes(5)

/** What a connection's server listed as event types, once per name, as the catalog keeps them. */
const catalogEventTypes = (
  reference: ConnectionReference,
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

export const connectionMethods = (access: ConnectionAccess, toolLists: ToolLists) =>
  Effect.gen(function* () {
    const store = yield* CatalogStore
    const credentials = yield* CredentialStore
    const mcp = yield* McpClient
    const oauth = yield* OAuthFlows
    const specs = yield* SpecCache
    const refreshes = yield* FiberMap.make<string, void>()
    const { requireIntegration, requireConnection, resolveCredential } = access

    const listMcpTools = Effect.fn("Integrations.listMcpTools")(function* (
      integration: IntegrationRecord,
      credential: Option.Option<ResolvedCredential>
    ) {
      const listing = yield* mcp.listTools(yield* requireMcpServer(integration), mcpCredential(credential))
      if (integration.mcpEra !== listing.era || integration.description !== listing.instructions) {
        yield* store.describeServer(integration.slug, listing)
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
        return { tools, store: toolLists.replace(reference, tools) }
      }
      const listing = yield* listMcpTools(integration, credential)
      const tools = yield* captureMcpTools(target, listing.tools, capturedAt)
      return {
        tools,
        store: Effect.gen(function* () {
          yield* toolLists.replace(reference, tools)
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
                  (captured) => toolLists.replace(connection, captured)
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
      return toConnection(record)
    })

    const refreshConnection = Effect.fn("Integrations.refreshConnection")(function* (reference: ConnectionReference) {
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

    const refreshStale = Effect.fn("Integrations.refreshStaleConnection")(
      function* (reference: ConnectionReference) {
        yield* refreshConnection(reference)
      },
      (refreshed, reference) =>
        Effect.catch(refreshed, (failure) =>
          Effect.gen(function* () {
            yield* Effect.logWarning("A connection's tool list could not be refreshed", failure).pipe(
              Effect.annotateLogs({ integration: reference.integration, connection: reference.name })
            )
            const now = yield* Clock.currentTimeMillis
            yield* store.scheduleToolRefresh(reference, now + Duration.toMillis(refreshRetry))
          }).pipe(Effect.catch((unsaved) => Effect.logWarning("A tool list's retry could not be scheduled", unsaved)))
        )
    )

    const refreshStaleTools = Effect.fn("Integrations.refreshStaleTools")(function* (
      references: ReadonlyArray<ConnectionReference>,
      patience: Duration.Input = Duration.zero
    ) {
      const stale = yield* store.connectionsDueForRefresh(references, yield* Clock.currentTimeMillis)
      const running = yield* Effect.forEach(stale, (reference) => {
        const key = connectionAddress({ ...reference, connection: reference.name })
        return Effect.andThen(
          FiberMap.run(refreshes, key, refreshStale(reference), { onlyIfMissing: true }),
          FiberMap.get(refreshes, key)
        )
      })
      yield* Fiber.awaitAll(running.flatMap(Option.toArray)).pipe(Effect.timeoutOption(patience))
    })

    const removeConnection = Effect.fn("Integrations.removeConnection")(function* (reference: ConnectionReference) {
      const address = connectionAddress({
        owner: reference.owner,
        integration: reference.integration,
        connection: reference.name
      })
      yield* toolLists.removeConnection(reference)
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
            if (record.provider !== "oauth") return Effect.succeed(toConnection(record))
            const lapsed = new OAuthReconnectRequired({ integration: record.integration, connection: record.name })
            if (record.oauthClient === undefined || record.oauthClientOwner === undefined) {
              return Effect.succeed(reauthorize(record, lapsed))
            }
            return oauth.standing(record).pipe(
              Effect.map(
                Option.match({
                  onNone: () => reauthorize(record, lapsed),
                  onSome: (access) =>
                    toConnection(record, {
                      status: "connected",
                      ...whenPresent("expiresAt", access.expiresAt)
                    })
                })
              ),
              Effect.catch((cause) => Effect.succeed(reauthorize(record, cause)))
            )
          },
          { concurrency: "unbounded" }
        )
      }),
      removeConnection,
      refreshConnection,
      refreshStaleTools,
      recompileOpenApiTools
    }
  })
