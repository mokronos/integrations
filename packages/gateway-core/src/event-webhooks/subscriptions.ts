import { createHash } from "node:crypto"
import { Clock, Duration, Effect } from "effect"
import type { HttpClient } from "effect/http"
import { canonicalJson, whenPresent } from "@integragents/contracts"
import type { EventSubscribe, EventSubscription, EventUnsubscribe, Json } from "@integragents/contracts"
import { EventsRefused, Integrations } from "@integragents/integrations"
import type { ConnectionReference, EventReceipt, IntegrationFailure, StorageError } from "@integragents/integrations"
import type { ProfileId, SubjectId } from "../domain.ts"
import { listProfileConnections } from "../profiles.ts"
import { GatewayStoreService } from "../store/index.ts"
import type { EventWebhook, EventWebhookPrincipal, GatewayStoreError } from "../store/index.ts"
import { sendEvent, sendNotice, verifyEndpoint } from "./post.ts"

const longestLife = Duration.toMillis(Duration.days(1))
const shortestLife = Duration.toMillis(Duration.minutes(1))
const rotationGrace = Duration.toMillis(Duration.minutes(5))
/** Longer than one event takes with its quick retries, or one read of the connection. */
const lease = Duration.toMillis(Duration.minutes(3))
const mostSubscriptions = 100
const longestUrl = 2_048
const longestArguments = 65_536
const eventsPerRead = 20
/** One webhook's turn; the rest of a long backlog waits for its next. */
const readsPerTurn = 10
const mostAttempts = 5
const retryBase = Duration.toMillis(Duration.minutes(1))

export interface EventSubscriber {
  readonly principal: EventWebhookPrincipal
  readonly profileId: ProfileId
  readonly subject: SubjectId | undefined
}

/** An event a subscriber reaches: the name it goes by there, and where it comes from. */
export interface OfferedEvent {
  readonly event: string
  readonly reference: ConnectionReference
  readonly upstreamEvent: string
  readonly delivery: ReadonlyArray<string>
}

const refusalCodes = { invalid_params: -32602, resource_exhausted: -32025, callback_endpoint: -32027 }

const refused = (refusal: keyof typeof refusalCodes, detail: string, data?: Json): EventsRefused =>
  new EventsRefused({
    endpoint: "gateway",
    method: "events/subscribe",
    refusal,
    code: refusalCodes[refusal],
    detail,
    ...whenPresent("data", data)
  })

const webhookId = (
  { kind, id }: EventWebhookPrincipal,
  { name, arguments: arguments_, url }: EventUnsubscribe
): string =>
  `sub_${createHash("sha256")
    .update(canonicalJson([kind, id, url, name, arguments_ ?? {}]))
    .digest("base64url")
    .slice(0, 22)}`

const checkedUrl = Effect.fnUntraced(function* (text: string) {
  const url = URL.parse(text)
  if (
    url === null ||
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.hash !== "" ||
    text.length > longestUrl
  ) {
    return yield* refused(
      "invalid_params",
      `delivery.url must be an https URL of at most ${longestUrl} characters, without credentials or a fragment`
    )
  }
})

/** Every event before this position was delivered or given up on. */
const settledCursor = ({ cursor, pending }: Pick<EventWebhook, "cursor" | "pending">) =>
  pending.events.length === 0 ? cursor : pending.after

/** A server that takes webhooks brings its events the moment they happen, if it can reach the gateway. */
const firstRead = Effect.fnUntraced(function* (offered: OfferedEvent, asked: EventSubscribe) {
  const integrations = yield* Integrations
  const read = (via: EventWebhook["via"]) =>
    Effect.map(
      integrations.pollEvents(
        offered.reference,
        {
          name: offered.upstreamEvent,
          arguments: asked.arguments ?? {},
          cursor: asked.cursor ?? null,
          maxEvents: eventsPerRead,
          ...whenPresent("maxAgeMs", asked.maxAgeMs)
        },
        via
      ),
      (result) => ({ via, result })
    )
  if (!offered.delivery.includes("webhook")) return yield* read("poll")
  return offered.delivery.includes("poll")
    ? yield* read("webhook").pipe(Effect.catchTag("EventsRefused", () => read("poll")))
    : yield* read("webhook")
})

/**
 * Has the gateway POST an event to the subscriber's webhook until the
 * subscription lapses; asked again, it lives on from where it is.
 */
export const subscribeEventWebhook = Effect.fn("EventWebhooks.subscribe")(function* (
  subscriber: EventSubscriber,
  offered: OfferedEvent,
  asked: EventSubscribe
): Effect.fn.Return<
  EventSubscription,
  IntegrationFailure | GatewayStoreError,
  GatewayStoreService | Integrations | HttpClient.HttpClient
> {
  const store = yield* GatewayStoreService
  const { principal } = subscriber
  yield* checkedUrl(asked.url)
  const arguments_ = asked.arguments ?? {}
  if (canonicalJson(arguments_).length > longestArguments) {
    return yield* refused("invalid_params", `arguments must be at most ${longestArguments} characters as JSON`)
  }
  const id = webhookId(principal, { ...asked, name: offered.event })
  const now = yield* Clock.currentTimeMillis
  const expiresAt = now + Math.min(longestLife, Math.max(shortestLife, asked.ttlMs ?? longestLife))
  const refreshBefore = new Date(expiresAt).toISOString()

  const known = yield* store.findEventWebhook(id)
  if (known !== undefined && known.expiresAt > now) {
    const { current, previous } = known.secrets
    const secrets =
      current === asked.secret
        ? { current, ...whenPresent("previous", previous) }
        : { current: asked.secret, previous: { secret: current, until: now + rotationGrace } }
    yield* store.refreshEventWebhook(id, { secrets, expiresAt }, now)
    return { id, refreshBefore, cursor: settledCursor(known), truncated: false }
  }

  const urls = yield* store.listEventWebhookUrls(principal, now)
  if (urls.length >= mostSubscriptions) {
    return yield* refused("resource_exhausted", `At most ${mostSubscriptions} webhook subscriptions at a time`, {
      limit: "subscriptions",
      max: mostSubscriptions
    })
  }
  const secrets = { current: asked.secret }
  if (!urls.includes(asked.url)) {
    yield* verifyEndpoint({ id, url: asked.url, secrets }).pipe(
      Effect.mapError(({ reason }) =>
        refused("callback_endpoint", `The webhook endpoint failed verification: ${reason}`, { reason })
      )
    )
  }
  const { via, result } = yield* firstRead(offered, asked)
  const webhook = {
    id,
    profileId: subscriber.profileId,
    subjectId: subscriber.subject ?? null,
    event: offered.event,
    owner: offered.reference.owner,
    integration: offered.reference.integration,
    connection: offered.reference.name,
    upstreamEvent: offered.upstreamEvent,
    via,
    arguments: arguments_,
    url: asked.url,
    secrets,
    cursor: result.cursor,
    pending: { after: asked.cursor ?? null, events: result.events },
    expiresAt
  }
  yield* store.putEventWebhook(webhook, principal, now)
  return { id, refreshBefore, cursor: settledCursor(webhook), truncated: result.truncated }
})

/** Ends a subscription, or finds it ended already. */
export const unsubscribeEventWebhook = Effect.fn("EventWebhooks.unsubscribe")(function* (
  principal: EventWebhookPrincipal,
  asked: EventUnsubscribe
) {
  const store = yield* GatewayStoreService
  yield* store.deleteEventWebhook(webhookId(principal, asked))
})

type Failure = GatewayStoreError | StorageError

const end = Effect.fnUntraced(function* (webhook: EventWebhook, message: string) {
  const store = yield* GatewayStoreService
  yield* store.deleteEventWebhook(webhook.id)
  yield* sendNotice(webhook, { type: "terminated", error: { code: -32024, message } })
})

/** Whether the subscriber may still have the event: it stands, reaches the connection, and that still offers it. */
const isEntitled = Effect.fnUntraced(function* (webhook: EventWebhook) {
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  if (!(yield* store.eventWebhookStands(webhook.id))) return false
  const { owner, integration, connection, profileId } = webhook
  const reached = yield* listProfileConnections({
    store,
    integrations,
    profileId,
    subject: webhook.subjectId ?? undefined
  })
  if (
    !reached.some(
      ({ reference }) =>
        reference.owner === owner && reference.integration === integration && reference.name === connection
    )
  ) {
    return false
  }
  const listed = yield* integrations.listEventTypes({ owner, integration, connection })
  return listed.some(({ name }) => name === webhook.upstreamEvent)
})

const final = (failure: IntegrationFailure): boolean =>
  failure._tag === "NotFound" ||
  (failure._tag === "EventsRefused" && ["forbidden", "not_found", "invalid_params"].includes(failure.refusal))

/** Delivers what is pending, one event after the other; nothing once the subscription is gone or has to wait. */
const deliverPending = Effect.fnUntraced(function* (held: EventWebhook) {
  const store = yield* GatewayStoreService
  let webhook = held
  while (webhook.pending.events.length > 0) {
    const [event, ...rest] = webhook.pending.events
    if (event === undefined) break
    const now = yield* Clock.currentTimeMillis
    if (webhook.expiresAt <= now) {
      yield* store.deleteEventWebhook(webhook.id)
      return undefined
    }
    const outcome = yield* sendEvent(
      webhook,
      webhook.event,
      event,
      rest.length === 0 ? webhook.cursor : webhook.pending.after
    )
    if (outcome === "gone") {
      yield* store.deleteEventWebhook(webhook.id)
      return undefined
    }
    const attempts = outcome === "failed" ? webhook.attempts + 1 : 0
    const abandoned = attempts >= mostAttempts
    if (abandoned) yield* Effect.logWarning("An event webhook kept failing, and an event was given up on")
    const settled = outcome !== "failed" || abandoned
    const at = yield* Clock.currentTimeMillis
    const saved = yield* store.saveEventWebhook(
      webhook,
      {
        cursor: webhook.cursor,
        pending: settled ? { ...webhook.pending, events: rest } : webhook.pending,
        attempts: abandoned ? 0 : attempts
      },
      at + lease
    )
    if (saved === undefined) return undefined
    if (outcome === "failed") {
      yield* store.releaseEventWebhook(saved, at + retryBase * 2 ** (attempts - 1))
      return undefined
    }
    webhook = saved
  }
  return webhook
})

const deliverTurn = Effect.fn("EventWebhooks.deliver")(function* (claimed: EventWebhook) {
  const store = yield* GatewayStoreService
  const integrations = yield* Integrations
  yield* Effect.annotateCurrentSpan({ "mcp.event.name": claimed.event, "profile.id": claimed.profileId })
  if (!(yield* isEntitled(claimed))) return yield* end(claimed, "Access to this event was revoked")

  let webhook = yield* deliverPending(claimed)
  for (let read = 0; webhook !== undefined; read++) {
    const reading: EventWebhook = webhook
    const { owner, integration, connection: name, upstreamEvent, cursor, via } = reading
    const polled = yield* Effect.result(
      integrations.pollEvents(
        { owner, integration, name },
        { name: upstreamEvent, arguments: reading.arguments, cursor, maxEvents: eventsPerRead },
        via
      )
    )
    const now = yield* Clock.currentTimeMillis
    if (polled._tag === "Failure") {
      yield* Effect.logWarning("Events for a webhook could not be read", polled.failure)
      return yield* final(polled.failure)
        ? end(reading, "The event is no longer offered")
        : store.releaseEventWebhook(reading, now + retryBase)
    }
    const { events, truncated, hasMore, nextPollMs } = polled.success
    const saved: EventWebhook | undefined = yield* store.saveEventWebhook(
      reading,
      { cursor: polled.success.cursor, pending: { after: cursor, events }, attempts: 0 },
      now + lease
    )
    if (saved === undefined) return
    if (truncated) yield* sendNotice(saved, { type: "gap", cursor: settledCursor(saved) })
    webhook = yield* deliverPending(saved)
    if (webhook !== undefined && (!hasMore || read + 1 >= readsPerTurn)) {
      const at = yield* Clock.currentTimeMillis
      return yield* store.releaseEventWebhook(webhook, at + (hasMore ? 1_000 : (nextPollMs ?? retryBase)))
    }
  }
})

/** Whatever arrives while somebody holds the lease makes the webhook due again, and is seen here once it is released. */
const deliverTo = Effect.fnUntraced(function* (id: string) {
  const store = yield* GatewayStoreService
  while (true) {
    const now = yield* Clock.currentTimeMillis
    const claimed = yield* store.claimEventWebhook(id, now, now + lease)
    if (claimed === undefined) return
    yield* deliverTurn(claimed)
  }
})

/** Sends these webhooks what they are owed, unless they are waiting to be tried again. */
export const deliverEvents = (
  ids: ReadonlyArray<string>
): Effect.Effect<void, never, GatewayStoreService | Integrations | HttpClient.HttpClient> =>
  Effect.forEach(
    ids,
    (id) =>
      deliverTo(id).pipe(
        Effect.catch((failure: Failure) => Effect.logWarning("A webhook's events were not delivered", failure))
      ),
    { concurrency: 5, discard: true }
  )

/** Sends every webhook what it is owed, and drops those that lapsed; run it every few minutes. */
export const deliverDueEvents = Effect.fnUntraced(function* () {
  const store = yield* GatewayStoreService
  const now = yield* Clock.currentTimeMillis
  const due = yield* Effect.withTracerEnabled(
    Effect.andThen(store.deleteExpiredEventWebhooks(now), store.listDueEventWebhooks(now)),
    false
  )
  yield* deliverEvents(due)
})

/** Passes on what a connection's server just delivered. */
export const deliverArrivedEvents = Effect.fnUntraced(function* ({
  reference,
  name
}: NonNullable<EventReceipt["arrived"]>) {
  const store = yield* GatewayStoreService
  const { owner, integration, name: connection } = reference
  yield* deliverEvents(
    yield* store.hastenEventWebhooks(
      { owner, integration, connection, upstreamEvent: name },
      yield* Clock.currentTimeMillis
    )
  )
})
