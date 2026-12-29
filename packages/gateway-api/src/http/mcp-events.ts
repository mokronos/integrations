import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server"
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events"
import type {
  CheckContext,
  CheckEventDefinition,
  EventHandle,
  EventResult,
  EventsErrorKind
} from "@modelcontextprotocol/server/ext/events"
import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server"
import { Effect } from "effect"
import { describeError, isJsonObject, objectEntries, whenPresent } from "@integragents/contracts"
import type { GatewayError, Json, ProfileEventType } from "@integragents/contracts"
import { EventsRefused, Integrations } from "@integragents/integrations"
import { listProfileEventTypes } from "./event-types.ts"
import { checkedByGateway } from "./mcp-schemas.ts"
import { asCallerFailure } from "./operations.ts"
import type { GatewayOperationServices } from "./operations.ts"
import { profileConnections } from "./resources.ts"
import type { Reach } from "./resources.ts"

/** Runs what no request waits for: a push stream asks upstream long after the request that opened it was read. */
export type EventRun = <A, E>(effect: Effect.Effect<A, E, GatewayOperationServices>, signal?: AbortSignal) => Promise<A>

type Definition = CheckEventDefinition<
  StandardSchemaWithJSON<Record<string, Json>>,
  StandardSchemaWithJSON<Record<string, Json>>
>

/** How often a push stream looks whether its upstream is due; the upstream says when that is. */
const checkIntervalMs = 1_000
const unstatedPollMs = 30_000

const errorKinds = {
  invalid_params: "invalidParams",
  not_found: "notFound",
  forbidden: "forbidden",
  resource_exhausted: "resourceExhausted",
  unsupported: "unsupported",
  callback_endpoint: "callbackEndpointError"
} satisfies Record<EventsRefused["refusal"], EventsErrorKind>

const notOffered = (name: string) =>
  new EventsError("notFound", `No connection of this profile offers the event ${name}`, { kind: "event" })

const wireError = (failure: GatewayError | EventsRefused | EventsError): ProtocolError => {
  if (failure instanceof EventsError) return failure
  if (failure._tag !== "EventsRefused")
    return new ProtocolError(ProtocolErrorCode.InternalError, describeError(failure))
  const data = failure.data !== undefined && isJsonObject(failure.data) ? objectEntries(failure.data) : undefined
  return new EventsError(errorKinds[failure.refusal], failure.detail, data)
}

/** Event schemas describe objects; one that says something else is advertised as any object. */
const objectSchema = (schema: Json | undefined) =>
  checkedByGateway(
    schema !== undefined && isJsonObject(schema) && schema["type"] === "object"
      ? objectEntries(schema)
      : { type: "object" }
  )

const described = (type: ProfileEventType) => ({
  description: type.description,
  inputSchema: objectSchema(type.inputSchema),
  payloadSchema: objectSchema(type.payloadSchema),
  ...whenPresent("_meta", type.meta)
})

/** Those the gateway can read, however their server delivers them; the client has them by poll or push as it likes. */
const pollableTypes = Effect.fnUntraced(function* (reach: Reach) {
  const integrations = yield* Integrations
  const types = yield* listProfileEventTypes(yield* profileConnections(reach))
  return types.filter(({ delivery }) => integrations.pollableEvents(delivery))
})

export interface CallerEvents {
  readonly extension: EventsExtension
  /** Offers what the caller's connections list now, and ends subscriptions to what they no longer do. */
  readonly refresh: () => Promise<void>
}

/**
 * MCP Events for one credential: the event types of every connection it
 * reaches, named like their tools. The SDK keeps the subscriptions, so this
 * outlives the requests of its caller.
 */
export const callerEvents = (
  run: EventRun,
  reach: Reach,
  /** Whether the credential still stands, asked before each upstream poll. */
  isLive: Effect.Effect<boolean, GatewayError, GatewayOperationServices>
): CallerEvents => {
  const extension = new EventsExtension({
    checkIntervalMs,
    onerror: (error) => void run(Effect.logWarning("MCP Events", error))
  })
  const offered = new Map<string, { readonly handle: EventHandle; readonly listed: string }>()
  const dueAt = new Map<string, number>()

  const poll = Effect.fn("McpEvents.poll")(function* (
    name: string,
    type: ProfileEventType,
    context: CheckContext,
    arguments_: Record<string, Json>,
    cursor: string | null
  ) {
    yield* Effect.annotateCurrentSpan({ "mcp.event.name": name, "profile.id": reach.profile.id })
    if (!(yield* isLive)) return yield* Effect.fail(new EventsError("forbidden", "Access was revoked"))
    const connection = (yield* profileConnections(reach)).find(({ alias }) => alias === type.alias)
    if (connection === undefined) return yield* Effect.fail(notOffered(name))
    const integrations = yield* Integrations
    return yield* integrations
      .pollEvents(connection.reference, {
        name: type.name,
        arguments: arguments_,
        cursor,
        ...whenPresent("maxEvents", context.maxEvents),
        ...whenPresent("maxAgeMs", context.maxAgeMs)
      })
      .pipe(
        Effect.catchIf(
          (failure) => failure._tag !== "EventsRefused",
          (failure) => asCallerFailure(Effect.fail(failure), connection.reference.integration)
        )
      )
  })

  const definitionOf = (name: string, type: ProfileEventType): Definition => ({
    ...described(type),
    onUnsubscribe: ({ subscriptionId }) => {
      dueAt.delete(subscriptionId)
    },
    check: async (context, arguments_, cursor): Promise<EventResult<Record<string, Json>>> => {
      if (context.mode === "push" && Date.now() < (dueAt.get(context.subscriptionId) ?? 0)) {
        return { events: [], cursor }
      }
      const polled = await run(
        poll(name, type, context, arguments_, cursor).pipe(Effect.mapError(wireError), Effect.result),
        context.signal
      )
      if (polled._tag === "Failure") throw polled.failure
      const { events, nextPollMs, ...position } = polled.success
      if (context.mode === "push") dueAt.set(context.subscriptionId, Date.now() + (nextPollMs ?? unstatedPollMs))
      return {
        ...position,
        ...whenPresent("nextPollMs", nextPollMs),
        events: events.map(({ eventId, timestamp, data, meta }) => ({
          eventId,
          timestamp,
          data,
          ...whenPresent("_meta", meta)
        }))
      }
    }
  })

  return {
    extension,
    refresh: async () => {
      const types = new Map<string, ProfileEventType>(
        (await run(pollableTypes(reach))).map((type) => [`${type.alias}__${type.name}`, type])
      )
      for (const [name, { handle }] of offered) {
        if (types.has(name)) continue
        handle.remove()
        offered.delete(name)
      }
      for (const [name, type] of types) {
        const known = offered.get(name)
        const listed = JSON.stringify(type)
        if (known?.listed === listed) continue
        known?.handle.update(described(type))
        offered.set(name, { listed, handle: known?.handle ?? extension.registerEvent(name, definitionOf(name, type)) })
      }
    }
  }
}
