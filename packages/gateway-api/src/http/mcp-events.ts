import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server"
import { EventsError, EventsExtension } from "@modelcontextprotocol/server/ext/events"
import type {
  CheckContext,
  CheckEventDefinition,
  EventHandle,
  EventResult,
  EventsErrorKind
} from "@modelcontextprotocol/server/ext/events"
import type { McpServer, ServerContext, StandardSchemaWithJSON } from "@modelcontextprotocol/server"
import { Effect, Option, Schema } from "effect"
import {
  asJson,
  describeError,
  EventSubscribe,
  EventUnsubscribe,
  isJsonObject,
  objectEntries,
  whenPresent
} from "@integragents/contracts"
import { deliverEvents, subscribeEventWebhook, unsubscribeEventWebhook } from "@integragents/gateway-core"
import type { EventWebhookPrincipal } from "@integragents/gateway-core"
import type { GatewayError, Json, ProfileEventType } from "@integragents/contracts"
import { EventsRefused, Integrations } from "@integragents/integrations"
import { listProfileEventTypes } from "./event-types.ts"
import { checkedByGateway } from "./mcp-schemas.ts"
import { isModern } from "./mcp-rounds.ts"
import { capture, undeclaredFailure } from "./observability.ts"
import { asCallerFailure } from "./operations.ts"
import type { GatewayOperationServices } from "./operations.ts"
import { profileConnections } from "./resources.ts"
import type { Reach } from "./resources.ts"
import { BackgroundScope } from "./services.ts"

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

const nameOf = ({ alias, name }: ProfileEventType): string => `${alias}__${name}`

/** Event schemas describe objects; one that says something else is advertised as any object. */
const objectSchema = (schema: Json | undefined): Record<string, Json> =>
  schema !== undefined && isJsonObject(schema) && schema["type"] === "object"
    ? objectEntries(schema)
    : { type: "object" }

const described = (type: ProfileEventType) => ({
  description: type.description,
  inputSchema: checkedByGateway(objectSchema(type.inputSchema)),
  payloadSchema: checkedByGateway(objectSchema(type.payloadSchema)),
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
        (await run(pollableTypes(reach))).map((type) => [nameOf(type), type])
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

const { url, secret, ...subscription } = EventSubscribe.fields
const decodeSubscribe = Schema.decodeUnknownOption(
  Schema.Struct({ ...subscription, delivery: Schema.Struct({ mode: Schema.String, url, secret }) })
)
const decodeUnsubscribe = Schema.decodeUnknownOption(
  Schema.Struct({
    name: EventUnsubscribe.fields.name,
    arguments: EventUnsubscribe.fields.arguments,
    delivery: Schema.Struct({ url })
  })
)

const malformed = (problem: string) => Effect.fail(new EventsError("invalidParams", problem))

/** The caller's connections, and the credential its subscriptions belong to. */
export interface EventSubscriberReach {
  readonly reach: Reach
  readonly principal: EventWebhookPrincipal
}

const subscribe = Effect.fn("McpEvents.subscribe")(function* (
  { reach, principal }: EventSubscriberReach,
  params: Json
) {
  const decoded = decodeSubscribe(params)
  if (Option.isNone(decoded)) {
    return yield* malformed(
      "Expected name and delivery with mode webhook, an https url, and a secret of whsec_ and the base64 of 24 to 64 bytes"
    )
  }
  const { delivery, ...asked } = decoded.value
  yield* Effect.annotateCurrentSpan({ "mcp.event.name": asked.name, "profile.id": reach.profile.id })
  if (delivery.mode !== "webhook") {
    return yield* Effect.fail(
      new EventsError("unsupported", "events/subscribe only delivers to a webhook", {
        feature: "deliveryMode",
        value: delivery.mode
      })
    )
  }
  const type = (yield* pollableTypes(reach)).find((candidate) => nameOf(candidate) === asked.name)
  const connection =
    type === undefined ? undefined : (yield* profileConnections(reach)).find(({ alias }) => alias === type.alias)
  if (type === undefined || connection === undefined) return yield* Effect.fail(notOffered(asked.name))
  const granted = yield* subscribeEventWebhook(
    { principal, profileId: reach.profile.id, subject: reach.subject },
    { event: asked.name, reference: connection.reference, upstreamEvent: type.name, delivery: type.delivery },
    { ...asked, url: delivery.url, secret: delivery.secret }
  ).pipe(
    Effect.catchIf(
      (failure) => failure._tag !== "EventsRefused",
      (failure) => asCallerFailure(Effect.fail(failure), connection.reference.integration)
    )
  )
  yield* capture(deliverEvents([granted.id])).pipe(
    Effect.catchCause(undeclaredFailure),
    Effect.forkIn(yield* BackgroundScope)
  )
  return { ...granted }
})

const unsubscribe = Effect.fn("McpEvents.unsubscribe")(function* ({ principal }: EventSubscriberReach, params: Json) {
  const decoded = decodeUnsubscribe(params)
  if (Option.isNone(decoded)) return yield* malformed("Expected name and delivery with the url subscribed with")
  const { delivery, ...asked } = decoded.value
  yield* capture(unsubscribeEventWebhook(principal, { ...asked, url: delivery.url }))
  return {}
})

const list = Effect.fn("McpEvents.list")(function* ({ reach }: EventSubscriberReach, delivery: ReadonlyArray<string>) {
  const types = yield* pollableTypes(reach)
  return {
    events: types.map((type) => ({
      name: nameOf(type),
      description: type.description,
      delivery,
      inputSchema: objectSchema(type.inputSchema),
      payloadSchema: objectSchema(type.payloadSchema),
      ...whenPresent("_meta", type.meta)
    }))
  }
})

/**
 * Events POSTed to the client's webhook, which is the only way ChatGPT takes
 * them. Subscriptions live in the database and deliveries need no request to
 * stay open, neither of which the SDK's own offer; and ChatGPT may ask over
 * protocol versions the SDK serves no events on. Poll and push stay with the SDK.
 */
export const serveEventWebhooks = (
  server: McpServer,
  run: <A, E>(effect: Effect.Effect<A, E, GatewayOperationServices>, context: ServerContext) => Promise<A>,
  subscriber: EventSubscriberReach
): void => {
  const answer = async <A>(
    effect: Effect.Effect<A, GatewayError | EventsRefused | EventsError, GatewayOperationServices>,
    context: ServerContext
  ): Promise<A> => {
    const result = await run(effect.pipe(Effect.mapError(wireError), Effect.result), context)
    if (result._tag === "Failure") throw result.failure
    return result.success
  }
  server.server.use("events/list", (_request, context) =>
    answer(list(subscriber, isModern(context) ? ["poll", "push", "webhook"] : ["webhook"]), context)
  )
  server.server.use("events/subscribe", ({ params }, context) => answer(subscribe(subscriber, asJson(params)), context))
  server.server.use("events/unsubscribe", ({ params }, context) =>
    answer(unsubscribe(subscriber, asJson(params)), context)
  )
}
