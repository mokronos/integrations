import { Effect } from "effect"
import type { Option } from "effect"
import { InvalidInput } from "@integragents/contracts"
import type {
  EventDeliveryMode,
  EventPoll,
  EventPollResult,
  EventSubscribe,
  EventSubscription,
  EventType,
  EventUnsubscribe
} from "@integragents/contracts"
import { CatalogStore } from "../catalog/store.ts"
import type { ConnectionReference, ToolFilter } from "../catalog/store.ts"
import type { StorageError } from "../errors.ts"
import { McpClient } from "../mcp/client.ts"
import type { McpCredential, McpServer } from "../mcp/client.ts"
import type { ConnectionAccess, IntegrationFailure } from "./access.ts"
import { eventInbox } from "./event-inbox.ts"

/**
 * MCP Events on a connection: the event types its server listed, kept in the
 * catalog beside its tools, and polling and webhook subscriptions made with
 * the connection's own credential, through the same egress and OAuth refresh
 * as its tool calls. Polling also reads the events a server only delivers to
 * a webhook, from the inbox the gateway keeps for them.
 */
export const eventMethods = (access: ConnectionAccess) =>
  Effect.gen(function* () {
    const store = yield* CatalogStore
    const mcp = yield* McpClient
    const { requireIntegration, withMcpServer } = access

    const onConnection = <A>(
      reference: ConnectionReference,
      use: (server: McpServer, credential: Option.Option<McpCredential>) => Effect.Effect<A, IntegrationFailure>
    ): Effect.Effect<A, IntegrationFailure> =>
      Effect.gen(function* () {
        const integration = yield* requireIntegration(reference.integration)
        if (integration.kind !== "mcp") {
          return yield* new InvalidInput({
            field: "integration",
            problem: `${integration.slug} is not an MCP server, so it has no events`
          })
        }
        return yield* withMcpServer(integration, reference, use)
      })

    const listEventTypes = Effect.fn("Integrations.listEventTypes")(function* (
      filter: ToolFilter = {}
    ): Effect.fn.Return<ReadonlyArray<EventType>, StorageError> {
      return yield* store.listEventTypes(filter)
    })

    const subscribeEvents = Effect.fn("Integrations.subscribeEvents")(function* (
      reference: ConnectionReference,
      subscribe: EventSubscribe
    ): Effect.fn.Return<EventSubscription, IntegrationFailure> {
      yield* Effect.annotateCurrentSpan({ "mcp.event.name": subscribe.name })
      return yield* onConnection(reference, (server, credential) => mcp.subscribeEvents(server, credential, subscribe))
    })

    const unsubscribeEvents = Effect.fn("Integrations.unsubscribeEvents")(function* (
      reference: ConnectionReference,
      unsubscribe: EventUnsubscribe
    ): Effect.fn.Return<void, IntegrationFailure> {
      yield* Effect.annotateCurrentSpan({ "mcp.event.name": unsubscribe.name })
      return yield* onConnection(reference, (server, credential) =>
        mcp.unsubscribeEvents(server, credential, unsubscribe)
      )
    })

    const inbox = yield* eventInbox({ subscribe: subscribeEvents, unsubscribe: unsubscribeEvents })

    const pollableEvents = (delivery: ReadonlyArray<EventDeliveryMode>): boolean =>
      delivery.includes("poll") || (delivery.includes("webhook") && inbox.deliverable())

    const pollEvents = Effect.fn("Integrations.pollEvents")(function* (
      reference: ConnectionReference,
      poll: EventPoll,
      via?: "poll" | "webhook"
    ): Effect.fn.Return<EventPollResult, IntegrationFailure> {
      yield* Effect.annotateCurrentSpan({ "mcp.event.name": poll.name })
      const listed = yield* store.listEventTypes({
        integration: reference.integration,
        owner: reference.owner,
        connection: reference.name
      })
      const delivery = listed.find(({ name }) => name === poll.name)?.delivery
      return delivery?.includes("webhook") === true && (via === "webhook" || !delivery.includes("poll"))
        ? yield* inbox.poll(reference, poll)
        : yield* onConnection(reference, (server, credential) => mcp.pollEvents(server, credential, poll))
    })

    return {
      methods: {
        listEventTypes,
        pollableEvents,
        pollEvents,
        subscribeEvents,
        unsubscribeEvents,
        receiveEvents: inbox.receive,
        sweepEvents: inbox.sweep
      },
      closeConnection: inbox.closeConnection
    }
  })
