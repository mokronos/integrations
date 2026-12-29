import { randomBytes } from "node:crypto"
import { generateWebhookSecret, verifyWebhookRequest } from "@modelcontextprotocol/client/ext/events"
import { Clock, Context, Duration, Effect, Option, Schema } from "effect"
import {
  canonicalJson,
  ConnectionName,
  ConnectionOwner,
  EventCursor,
  EventOccurrence,
  IntegrationSlug,
  JsonObjectSchema,
  WebhookSecret
} from "@integragents/contracts"
import type {
  EventPoll,
  EventPollResult,
  EventSubscribe,
  EventSubscription,
  EventUnsubscribe
} from "@integragents/contracts"
import type { ConnectionReference } from "../catalog/store.ts"
import { EventsRefused, StorageError } from "../errors.ts"
import { WireOccurrence } from "../mcp/events.ts"
import { CredentialStore, eventSubscriptionCredentialKey } from "../storage/credentials.ts"
import { Database } from "../storage/database.ts"
import type { SqlRow, SqlStatement } from "../storage/database.ts"
import type { IntegrationFailure } from "./access.ts"

/**
 * The public `https` URL under which the host hands deliveries to `receiveEvents`, read when needed. Without one,
 * no server can reach the gateway, and events only a webhook brings stay out of reach.
 */
export const EventDeliveriesUrl = Context.Reference<() => string | undefined>(
  "@integragents/integrations/EventDeliveriesUrl",
  { defaultValue: () => () => undefined }
)

const lifetimeAsked = Duration.toMillis(Duration.days(1))
const shortestRefresh = Duration.toMillis(Duration.minutes(1))
/** How long deliveries wait to be read, and how long a subscription nobody reads is kept. */
const retention = Duration.toMillis(Duration.days(7))
const usedAtPrecision = Duration.toMillis(Duration.hours(1))
const nextPollMs = Duration.toMillis(Duration.seconds(5))
const defaultMaxEvents = 100

const Subscription = Schema.Struct({
  id: Schema.String,
  integration: IntegrationSlug,
  owner: ConnectionOwner,
  connection: ConnectionName,
  name: Schema.String,
  arguments: Schema.fromJsonString(JsonObjectSchema),
  cursor: EventCursor,
  since: Schema.Number,
  refresh_at: Schema.Number,
  expires_at: Schema.NullOr(Schema.Number),
  used_at: Schema.Number
})
type Subscription = typeof Subscription.Type
const decodeSubscriptions = Schema.decodeUnknownEffect(Schema.Array(Subscription))

const Delivery = Schema.Struct({
  seq: Schema.Number,
  event: Schema.NullOr(Schema.fromJsonString(EventOccurrence)),
  received_at: Schema.Number
})
const decodeDeliveries = Schema.decodeUnknownEffect(Schema.Array(Delivery))
const encodeOccurrence = Schema.encodeSync(Schema.fromJsonString(EventOccurrence))
const decodeOccurrence = Schema.decodeUnknownOption(WireOccurrence)

const unreadable = (cause: Schema.SchemaError) =>
  new StorageError({ message: "Malformed event subscription or delivery", cause })

const connectionOf = ({ owner, integration, connection }: Subscription): ConnectionReference => ({
  owner,
  integration,
  name: connection
})

/** A reader's position names the subscription, since one that ended and began again starts another history. */
const cursorAt = (subscription: Subscription, seq: number) => `${subscription.id}.${seq}`

const seqAt = (subscription: Subscription, cursor: string): number | undefined => {
  const [id, seq] = cursor.split(".")
  return id === subscription.id && seq !== undefined && /^\d+$/.test(seq) ? Number(seq) : undefined
}

/** Whether asking again later can still succeed, so what the server already granted is worth keeping. */
const passing = (failure: IntegrationFailure): boolean =>
  failure._tag === "EventsRefused"
    ? failure.refusal === "resource_exhausted" || failure.refusal === "callback_endpoint"
    : failure._tag !== "NotFound"

/** The answer to a delivery, and which event of which connection it brought. */
export interface EventReceipt {
  readonly response: Response
  readonly arrived: { readonly reference: ConnectionReference; readonly name: string } | undefined
}

const answered = (response: Response): EventReceipt => ({ response, arrived: undefined })

export interface EventUpstream {
  readonly subscribe: (
    reference: ConnectionReference,
    subscribe: EventSubscribe
  ) => Effect.Effect<EventSubscription, IntegrationFailure>
  readonly unsubscribe: (
    reference: ConnectionReference,
    unsubscribe: EventUnsubscribe
  ) => Effect.Effect<void, IntegrationFailure>
}

/**
 * Events a server only POSTs to a webhook, made readable by poll: the gateway
 * subscribes at the first poll, keeps what arrives, and renews the
 * subscription for as long as somebody reads it.
 */
export const eventInbox = (upstream: EventUpstream) =>
  Effect.gen(function* () {
    const database = yield* Database
    const credentials = yield* CredentialStore
    const deliveriesUrl = yield* EventDeliveriesUrl

    const deliverable = (): boolean => URL.parse(deliveriesUrl() ?? "")?.protocol === "https:"
    const urlOf = (id: string) => `${deliveriesUrl() ?? ""}/${id}`

    const subscriptions = (statement: SqlStatement) =>
      database
        .query(statement)
        .pipe(Effect.flatMap((rows) => decodeSubscriptions(rows).pipe(Effect.mapError(unreadable))))

    const find = (reference: ConnectionReference, name: string, arguments_: string) =>
      Effect.map(
        subscriptions({
          sql: `SELECT * FROM event_subscription
                WHERE integration = ? AND owner = ? AND connection = ? AND name = ? AND arguments = ?`,
          params: [reference.integration, reference.owner, reference.name, name, arguments_]
        }),
        ([found]) => Option.fromNullishOr(found)
      )

    const forget = Effect.fnUntraced(function* ({ id }: Subscription) {
      yield* database.batch([
        { sql: "DELETE FROM event_delivery WHERE subscription = ?", params: [id] },
        { sql: "DELETE FROM event_subscription WHERE id = ?", params: [id] }
      ])
      yield* credentials.remove(eventSubscriptionCredentialKey(id))
    })

    /** Kept before the server is asked, which checks the endpoint while it answers. */
    const open = Effect.fnUntraced(function* (
      reference: ConnectionReference,
      name: string,
      arguments_: string,
      now: number
    ) {
      const id = randomBytes(16).toString("hex")
      yield* credentials.set(eventSubscriptionCredentialKey(id), generateWebhookSecret())
      yield* database.query({
        sql: `INSERT INTO event_subscription (id, integration, owner, connection, name, arguments, used_at)
              VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        params: [id, reference.integration, reference.owner, reference.name, name, arguments_, now]
      })
      const kept = yield* find(reference, name, arguments_)
      if (Option.isNone(kept) || kept.value.id !== id) yield* credentials.remove(eventSubscriptionCredentialKey(id))
      return yield* Option.match(kept, {
        onNone: () => Effect.fail(new StorageError({ message: "An event subscription ended as it was made" })),
        onSome: Effect.succeed
      })
    })

    const secretOf = (id: string) =>
      Effect.map(
        credentials.get(eventSubscriptionCredentialKey(id)),
        Option.flatMap(Schema.decodeUnknownOption(WebhookSecret))
      )

    const gapIn = (id: string, message: string, now: number): SqlStatement => ({
      sql: `INSERT INTO event_delivery (subscription, message, received_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING`,
      params: [id, `gap:${message}`, now]
    })

    const subscribe = Effect.fnUntraced(function* (subscription: Subscription, now: number) {
      const secret = yield* secretOf(subscription.id)
      if (Option.isNone(secret)) {
        return yield* new StorageError({ message: `Event subscription ${subscription.id} has lost its secret` })
      }
      const granted = yield* upstream.subscribe(connectionOf(subscription), {
        name: subscription.name,
        arguments: subscription.arguments,
        url: urlOf(subscription.id),
        secret: secret.value,
        cursor: subscription.cursor,
        ttlMs: lifetimeAsked
      })
      const until = granted.refreshBefore === null ? NaN : Date.parse(granted.refreshBefore)
      const expiresAt = Number.isNaN(until) ? now + lifetimeAsked : until
      const lapsed = subscription.expires_at !== null && subscription.expires_at <= now
      yield* database.batch([
        {
          sql: `UPDATE event_subscription
                SET expires_at = ?, refresh_at = ?, cursor = coalesce(?, cursor) WHERE id = ?`,
          params: [
            expiresAt,
            now + Math.max(shortestRefresh, Math.floor((expiresAt - now) / 2)),
            granted.cursor,
            subscription.id
          ]
        },
        ...(granted.truncated || (lapsed && subscription.cursor === null)
          ? [gapIn(subscription.id, randomBytes(8).toString("hex"), now)]
          : [])
      ])
    })

    const renew = (subscription: Subscription, now: number): Effect.Effect<void, IntegrationFailure> =>
      subscribe(subscription, now).pipe(
        Effect.catch((failure) =>
          Effect.gen(function* () {
            if (subscription.expires_at === null || !passing(failure)) {
              yield* forget(subscription)
              return yield* Effect.fail(failure)
            }
            if (subscription.expires_at <= now) return yield* Effect.fail(failure)
            yield* Effect.logWarning("An event subscription could not be renewed yet", failure)
            yield* database.query({
              sql: "UPDATE event_subscription SET refresh_at = ? WHERE id = ?",
              params: [now + shortestRefresh, subscription.id]
            })
          })
        )
      )

    const deliveriesAfter = (subscription: Subscription, seq: number, limit: number) =>
      database
        .query({
          sql: "SELECT seq, event, received_at FROM event_delivery WHERE subscription = ? AND seq > ? ORDER BY seq LIMIT ?",
          params: [subscription.id, seq, limit]
        })
        .pipe(Effect.flatMap((rows) => decodeDeliveries(rows).pipe(Effect.mapError(unreadable))))

    const latest = (subscription: Subscription) =>
      Effect.map(
        database.query({
          sql: "SELECT max(seq) AS seq FROM event_delivery WHERE subscription = ?",
          params: [subscription.id]
        }),
        ([row]: ReadonlyArray<SqlRow>) => Number(row?.["seq"] ?? subscription.since)
      )

    const poll = Effect.fn("EventInbox.poll")(function* (
      reference: ConnectionReference,
      asked: EventPoll
    ): Effect.fn.Return<EventPollResult, IntegrationFailure> {
      if (!deliverable()) {
        return yield* new EventsRefused({
          endpoint: reference.integration,
          method: "events/subscribe",
          refusal: "unsupported",
          code: -32026,
          detail: "this event only comes by webhook, which needs a gateway with a public https address"
        })
      }
      const now = yield* Clock.currentTimeMillis
      const arguments_ = canonicalJson(asked.arguments ?? {})
      const found = yield* find(reference, asked.name, arguments_)
      const subscription = Option.isSome(found) ? found.value : yield* open(reference, asked.name, arguments_, now)
      if (now - subscription.used_at > usedAtPrecision) {
        yield* database.query({
          sql: "UPDATE event_subscription SET used_at = ? WHERE id = ?",
          params: [now, subscription.id]
        })
      }

      const seq = asked.cursor == null ? undefined : seqAt(subscription, asked.cursor)
      const maxEvents = asked.maxEvents ?? defaultMaxEvents
      const waiting = seq === undefined ? [] : yield* deliveriesAfter(subscription, seq, maxEvents + 1)
      // What already arrived is handed over first: renewing may end the subscription, and its deliveries with it.
      if (waiting.length === 0 && subscription.refresh_at <= now) yield* renew(subscription, now)
      if (seq === undefined) {
        return {
          events: [],
          cursor: cursorAt(subscription, yield* latest(subscription)),
          truncated: asked.cursor != null,
          hasMore: false,
          nextPollMs
        }
      }
      const batch = waiting.slice(0, maxEvents)
      const oldest = now - (asked.maxAgeMs ?? Infinity)
      const recent = batch.filter(({ received_at }) => received_at >= oldest)
      return {
        events: recent.flatMap(({ event }) => event ?? []),
        cursor: cursorAt(subscription, batch.at(-1)?.seq ?? seq),
        truncated:
          seq < subscription.since || recent.length < batch.length || recent.some(({ event }) => event === null),
        hasMore: waiting.length > batch.length,
        nextPollMs
      }
    })

    const receive = Effect.fn("EventInbox.receive")(function* (
      id: string,
      request: Request
    ): Effect.fn.Return<EventReceipt, StorageError> {
      const secret = yield* secretOf(id)
      if (Option.isNone(secret)) return answered(new Response(null, { status: 404 }))
      const verified = yield* Effect.promise(() =>
        verifyWebhookRequest(request, { forSubscription: () => [secret.value], pending: () => [] })
      )
      if (verified.kind === "rejected" || verified.kind === "verification") return answered(verified.response)
      const now = yield* Clock.currentTimeMillis
      const advance = (cursor: string | null | undefined): SqlStatement => ({
        sql: "UPDATE event_subscription SET cursor = coalesce(?, cursor) WHERE id = ?",
        params: [cursor ?? null, id]
      })
      switch (verified.kind) {
        case "event": {
          const decoded = decodeOccurrence(verified.event)
          if (Option.isNone(decoded)) return answered(new Response(null, { status: 400 }))
          const { cursor, ...occurrence } = decoded.value
          yield* database.batch([
            {
              sql: `INSERT INTO event_delivery (subscription, message, event, received_at) VALUES (?, ?, ?, ?)
                    ON CONFLICT DO NOTHING`,
              params: [id, `event:${occurrence.eventId}`, encodeOccurrence(occurrence), now]
            },
            advance(cursor)
          ])
          break
        }
        case "gap":
          yield* database.batch([gapIn(id, verified.webhookId, now), advance(verified.cursor)])
          break
        case "terminated":
          yield* Effect.logWarning("An MCP server ended an event subscription", verified.error)
          yield* database.query({
            sql: "UPDATE event_subscription SET expires_at = 0, refresh_at = 0 WHERE id = ?",
            params: [id]
          })
      }
      const [subscription] = yield* subscriptions({
        sql: "SELECT * FROM event_subscription WHERE id = ?",
        params: [id]
      })
      return {
        response: new Response(null, { status: 204 }),
        arrived:
          subscription === undefined ? undefined : { reference: connectionOf(subscription), name: subscription.name }
      }
    })

    /** The server is told as a courtesy: left alone, it ends the subscription by itself. */
    const close = (subscription: Subscription) =>
      upstream
        .unsubscribe(connectionOf(subscription), {
          name: subscription.name,
          arguments: subscription.arguments,
          url: urlOf(subscription.id)
        })
        .pipe(Effect.timeoutOption("5 seconds"), Effect.ignore, Effect.andThen(forget(subscription)))

    const closeConnection = Effect.fn("EventInbox.closeConnection")(function* (reference: ConnectionReference) {
      const held = yield* subscriptions({
        sql: "SELECT * FROM event_subscription WHERE integration = ? AND owner = ? AND connection = ?",
        params: [reference.integration, reference.owner, reference.name]
      })
      yield* Effect.forEach(held, close, { concurrency: 5, discard: true })
    })

    const sweep = Effect.fn("EventInbox.sweep")(function* (): Effect.fn.Return<void, StorageError> {
      const now = yield* Clock.currentTimeMillis
      const kept = now - retention
      const due = yield* subscriptions({
        sql: "SELECT * FROM event_subscription WHERE used_at < ? OR refresh_at <= ?",
        params: [kept, now]
      })
      yield* Effect.forEach(
        due,
        (subscription) =>
          subscription.used_at < kept
            ? close(subscription)
            : renew(subscription, now).pipe(
                Effect.catch((failure) => Effect.logWarning("An event subscription was not renewed", failure))
              ),
        { concurrency: 5, discard: true }
      )
      yield* database.batch([
        {
          sql: `UPDATE event_subscription SET since = expired.seq
                FROM (SELECT subscription, max(seq) AS seq FROM event_delivery WHERE received_at < ?
                      GROUP BY subscription) AS expired
                WHERE event_subscription.id = expired.subscription`,
          params: [kept]
        },
        { sql: "DELETE FROM event_delivery WHERE received_at < ?", params: [kept] }
      ])
    })

    return { deliverable, poll, receive, closeConnection, sweep }
  })
