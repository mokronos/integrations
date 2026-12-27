import { Context, Effect, Layer } from "effect"
import type { Option } from "effect"
import type {
  Connection,
  ConnectionName,
  ConnectionOwner,
  EventPoll,
  EventPollResult,
  EventSubscribe,
  EventSubscription,
  EventType,
  EventUnsubscribe,
  InputAnswer,
  Integration,
  IntegrationSlug,
  Json,
  ResourceContents,
  ResourceEntry,
  SkillEntry,
  Tool,
  ToolAddress,
  ToolSummary
} from "@integragents/contracts"
import type { AuthTemplateSlug } from "./catalog/ids.ts"
import { CatalogStore } from "./catalog/store.ts"
import type { StorageError } from "./errors.ts"
import type { NotFound } from "@integragents/contracts"
import type { HostIntegrationDefinition, ToolCallContext } from "./host-tools.ts"
import { BlobStore } from "./storage/blobs.ts"
import { McpClient } from "./mcp/client.ts"
import { OAuthFlows } from "./oauth/flows.ts"
import { SpecCache } from "./openapi/cache.ts"
import { OpenApiInvoker } from "./openapi/invoke.ts"
import { CredentialStore } from "./storage/credentials.ts"
import { connectionAccess } from "./integrations/access.ts"
import type { IntegrationFailure } from "./integrations/access.ts"
import { connectionMethods } from "./integrations/connection-methods.ts"
import type { CreateConnectionOptions } from "./integrations/connection-methods.ts"
import { integrationMethods } from "./integrations/integration-methods.ts"
import type { AddMcpOptions, AddOpenApiOptions } from "./integrations/integration-methods.ts"
import { toolMethods } from "./integrations/tool-methods.ts"
import { resourceMethods } from "./integrations/resource-methods.ts"
import { eventMethods } from "./integrations/event-methods.ts"
import type { ConnectionReference } from "./integrations/resource-methods.ts"
import type { ToolExecution, ToolFilter, ToolTarget } from "./integrations/tool-methods.ts"

export type { IntegrationFailure } from "./integrations/access.ts"
export type { CreateConnectionOptions } from "./integrations/connection-methods.ts"
export type { AddMcpOptions, AddOpenApiOptions } from "./integrations/integration-methods.ts"
export type { ToolExecution, ToolFilter, ToolTarget } from "./integrations/tool-methods.ts"

export class Integrations extends Context.Service<
  Integrations,
  {
    readonly listIntegrations: () => Effect.Effect<ReadonlyArray<Integration>, StorageError>
    readonly findIntegration: (slug: IntegrationSlug) => Effect.Effect<Option.Option<Integration>, StorageError>
    readonly addMcp: (options: AddMcpOptions) => Effect.Effect<IntegrationSlug, IntegrationFailure>
    readonly addOpenApi: (options: AddOpenApiOptions) => Effect.Effect<IntegrationSlug, IntegrationFailure>
    readonly renameIntegration: (slug: IntegrationSlug, name: string) => Effect.Effect<void, StorageError>
    readonly removeIntegration: (slug: IntegrationSlug) => Effect.Effect<void, StorageError>

    readonly createConnection: (options: CreateConnectionOptions) => Effect.Effect<Connection, IntegrationFailure>
    readonly listConnections: (filter?: {
      readonly integration?: IntegrationSlug
      readonly owner?: ConnectionOwner
    }) => Effect.Effect<ReadonlyArray<Connection>, StorageError>
    readonly removeConnection: (reference: {
      readonly owner: ConnectionOwner
      readonly integration: IntegrationSlug
      readonly name: ConnectionName
    }) => Effect.Effect<void, StorageError>
    /** Asks every MCP connection whose tool list is due for it again; answers those whose tools changed. */
    readonly refreshDueConnections: () => Effect.Effect<ReadonlyArray<ConnectionReference>, StorageError>
    readonly refreshConnection: (reference: {
      readonly owner: ConnectionOwner
      readonly integration: IntegrationSlug
      readonly name: ConnectionName
    }) => Effect.Effect<ReadonlyArray<Tool>, IntegrationFailure>
    /** The client id of the OAuth app a person registered for one auth method of the integration. */
    readonly savedOAuthClientId: (
      integration: IntegrationSlug,
      template: AuthTemplateSlug
    ) => Effect.Effect<Option.Option<string>, StorageError>
    /** Rebuilds every OpenAPI connection's stored tools from its specification with the current compiler. */
    readonly recompileOpenApiTools: () => Effect.Effect<void, StorageError>

    /**
     * Catalogs, or re-catalogs, an integration whose tools the embedding host
     * executes through `HostTools`. Hosts call it on every start; tools no
     * longer in the definition leave the catalog.
     */
    readonly registerHostIntegration: (
      definition: HostIntegrationDefinition
    ) => Effect.Effect<ReadonlyArray<Tool>, IntegrationFailure>

    /** A connection's resources as its server lists them; none for an integration that is not MCP. */
    readonly listResources: (
      reference: ConnectionReference
    ) => Effect.Effect<ReadonlyArray<ResourceEntry>, IntegrationFailure>
    readonly readResource: (
      reference: ConnectionReference,
      uri: string
    ) => Effect.Effect<ReadonlyArray<ResourceContents>, IntegrationFailure>
    /** The skills a connection's server publishes; none for an integration that is not MCP. */
    readonly listSkills: (
      reference: ConnectionReference
    ) => Effect.Effect<ReadonlyArray<SkillEntry>, IntegrationFailure>
    readonly getSkill: (
      reference: ConnectionReference,
      uri: string
    ) => Effect.Effect<Option.Option<SkillEntry>, IntegrationFailure>
    /**
     * The event types (MCP Events) connections' servers listed, from the
     * catalog: captured with each connection's tools and refreshed with them.
     */
    readonly listEventTypes: (filter?: ToolFilter) => Effect.Effect<ReadonlyArray<EventType>, StorageError>
    /** One `events/poll` on a connection, with its credential: what happened since `cursor`, and the next cursor. */
    readonly pollEvents: (
      reference: ConnectionReference,
      poll: EventPoll
    ) => Effect.Effect<EventPollResult, IntegrationFailure>
    /**
     * One `events/subscribe` on a connection: a webhook subscription to `url`,
     * signed with `secret`, made or refreshed. Subscribe again before
     * `refreshBefore`; the server keeps nothing the client does not renew.
     */
    readonly subscribeEvents: (
      reference: ConnectionReference,
      subscribe: EventSubscribe
    ) => Effect.Effect<EventSubscription, IntegrationFailure>
    readonly unsubscribeEvents: (
      reference: ConnectionReference,
      unsubscribe: EventUnsubscribe
    ) => Effect.Effect<void, IntegrationFailure>
    readonly toolSummaries: (filter?: ToolFilter) => Effect.Effect<ReadonlyArray<ToolSummary>, StorageError>
    readonly listTools: (filter?: ToolFilter) => Effect.Effect<ReadonlyArray<Tool>, StorageError>
    readonly describeTool: (target: ToolAddress | ToolTarget) => Effect.Effect<Tool, StorageError | NotFound>
    /** Those of these tools the catalog holds. */
    readonly describeTools: (addresses: ReadonlyArray<ToolAddress>) => Effect.Effect<ReadonlyArray<Tool>, StorageError>
    /**
     * One round of a call; `answer` continues a round an earlier call ended
     * with. `context` says who the call is made for, which host tools receive.
     */
    readonly execute: (
      address: ToolAddress,
      input: Json,
      answer?: InputAnswer,
      context?: ToolCallContext
    ) => Effect.Effect<ToolExecution, IntegrationFailure>
  }
>()("@integragents/integrations/Integrations") {
  static readonly layer: Layer.Layer<
    Integrations,
    never,
    CatalogStore | CredentialStore | McpClient | OAuthFlows | OpenApiInvoker | SpecCache | BlobStore
  > = Layer.effect(
    Integrations,
    Effect.gen(function* () {
      const access = yield* connectionAccess
      const connections = yield* connectionMethods(access)
      const integrations = yield* integrationMethods(connections.removeConnection)
      const tools = yield* toolMethods(access)
      const resources = yield* resourceMethods(access)
      const events = yield* eventMethods(access)
      return { ...integrations, ...connections, ...tools, ...resources, ...events }
    })
  )
}
