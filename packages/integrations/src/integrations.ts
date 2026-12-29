import { Context, Effect, Layer } from "effect"
import type { Duration, Option } from "effect"
import type { HttpClient } from "effect/http"
import type {
  Connection,
  ConnectionOwner,
  EventDeliveryMode,
  EventPoll,
  EventPollResult,
  EventSubscribe,
  EventSubscription,
  EventType,
  EventUnsubscribe,
  FilledPrompt,
  InputAnswer,
  Integration,
  IntegrationSlug,
  Json,
  PromptEntry,
  ResourceContents,
  ResourceEntry,
  ResourceTemplateEntry,
  SkillEntry,
  Tool,
  ToolAddress,
  ToolSummary
} from "@integragents/contracts"
import type { AuthTemplateSlug } from "./catalog/ids.ts"
import { CatalogStore } from "./catalog/store.ts"
import type { ConnectionReference, ToolFilter } from "./catalog/store.ts"
import type { StorageError } from "./errors.ts"
import type { NotFound, ToolGone } from "@integragents/contracts"
import type { HostIntegrationDefinition, ToolCallContext } from "./host-tools.ts"
import { BlobStore } from "./storage/blobs.ts"
import { McpClient } from "./mcp/client.ts"
import { OAuthFlows } from "./oauth/flows.ts"
import { CredentialStore } from "./storage/credentials.ts"
import { Database } from "./storage/database.ts"
import { connectionAccess } from "./integrations/access.ts"
import type { IntegrationFailure } from "./integrations/access.ts"
import { connectionMethods } from "./integrations/connection-methods.ts"
import type { CreateConnectionOptions } from "./integrations/connection-methods.ts"
import { integrationMethods } from "./integrations/integration-methods.ts"
import type { AddMcpOptions, AddOpenApiOptions } from "./integrations/integration-methods.ts"
import { toolLists } from "./integrations/tool-lists.ts"
import { toolMethods } from "./integrations/tool-methods.ts"
import { resourceMethods } from "./integrations/resource-methods.ts"
import { eventMethods } from "./integrations/event-methods.ts"
import type { EventReceipt } from "./integrations/event-inbox.ts"
import type { ToolExecution, ToolTarget } from "./integrations/tool-methods.ts"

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
    readonly removeConnection: (reference: ConnectionReference) => Effect.Effect<void, StorageError>
    /**
     * Asks the MCP servers behind those of these connections whose tool list went stale for it again, and waits up to
     * `patience`, not at all when absent. A server that takes longer, or fails, leaves the stored list in use.
     */
    readonly refreshStaleTools: (
      references: ReadonlyArray<ConnectionReference>,
      patience?: Duration.Input
    ) => Effect.Effect<void, StorageError>
    readonly refreshConnection: (
      reference: ConnectionReference
    ) => Effect.Effect<ReadonlyArray<Tool>, IntegrationFailure>
    /** The client id of the OAuth app a person registered for one auth method of the integration. */
    readonly savedOAuthClientId: (
      integration: IntegrationSlug,
      template: AuthTemplateSlug
    ) => Effect.Effect<Option.Option<string>, StorageError>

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
    readonly listResourceTemplates: (
      reference: ConnectionReference
    ) => Effect.Effect<ReadonlyArray<ResourceTemplateEntry>, IntegrationFailure>
    /** The prompts a connection's server offers; none for an integration that is not MCP. */
    readonly listPrompts: (
      reference: ConnectionReference
    ) => Effect.Effect<ReadonlyArray<PromptEntry>, IntegrationFailure>
    /** Fails with `InputAsked` when the server asks something first; `answer` continues the round that asked. */
    readonly getPrompt: (
      reference: ConnectionReference,
      name: string,
      input: Readonly<Record<string, string>>,
      answer?: InputAnswer
    ) => Effect.Effect<FilledPrompt, IntegrationFailure>
    readonly readResource: (
      reference: ConnectionReference,
      uri: string,
      answer?: InputAnswer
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
    /** Whether `pollEvents` can read an event type its server delivers in these ways. */
    readonly pollableEvents: (delivery: ReadonlyArray<EventDeliveryMode>) => boolean
    /**
     * Asks the server; or, for events it only delivers to a webhook, what has arrived in the gateway's inbox. `via`
     * decides for events it delivers either way, and a cursor is only good for the way it came.
     */
    readonly pollEvents: (
      reference: ConnectionReference,
      poll: EventPoll,
      via?: "poll" | "webhook"
    ) => Effect.Effect<EventPollResult, IntegrationFailure>
    readonly subscribeEvents: (
      reference: ConnectionReference,
      subscribe: EventSubscribe
    ) => Effect.Effect<EventSubscription, IntegrationFailure>
    readonly unsubscribeEvents: (
      reference: ConnectionReference,
      unsubscribe: EventUnsubscribe
    ) => Effect.Effect<void, IntegrationFailure>
    /** Takes in what a server POSTs to `<eventDeliveriesUrl>/<id>`; the sender is checked by its signature. */
    readonly receiveEvents: (id: string, request: Request) => Effect.Effect<EventReceipt, StorageError>
    /** Renews the inbox's webhook subscriptions, ends those nobody reads and drops old deliveries; run it every few minutes. */
    readonly sweepEvents: () => Effect.Effect<void, StorageError>
    readonly toolSummaries: (filter?: ToolFilter) => Effect.Effect<ReadonlyArray<ToolSummary>, StorageError>
    /** The organisation's tools, and one copy of each tool that several people's connections of one name hold. */
    readonly offeredToolSummaries: () => Effect.Effect<ReadonlyArray<ToolSummary>, StorageError>
    readonly listTools: (filter?: ToolFilter) => Effect.Effect<ReadonlyArray<Tool>, StorageError>
    readonly describeTool: (target: ToolAddress | ToolTarget) => Effect.Effect<Tool, StorageError | NotFound | ToolGone>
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
    CatalogStore | CredentialStore | Database | McpClient | OAuthFlows | BlobStore | HttpClient.HttpClient
  > = Layer.effect(
    Integrations,
    Effect.gen(function* () {
      const access = yield* connectionAccess
      const lists = yield* toolLists
      const events = yield* eventMethods(access)
      const connections = yield* connectionMethods(access, lists, events.closeConnection)
      const integrations = yield* integrationMethods(connections.removeConnection, lists)
      const tools = yield* toolMethods(access, connections.refreshStaleTools)
      const resources = yield* resourceMethods(access)
      return { ...integrations, ...connections, ...tools, ...resources, ...events.methods }
    })
  )
}
