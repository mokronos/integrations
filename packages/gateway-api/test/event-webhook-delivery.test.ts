import { describe, expect, it } from "@effect/vitest"
import { generateWebhookSecret, verifyWebhookRequest } from "@modelcontextprotocol/client/ext/events"
import { Clock, Effect, Fiber, Layer, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import {
  EventOccurrence,
  IntegrationSlug,
  JsonObjectSchema,
  onlyAccount,
  WebhookSecret,
  whenPresent
} from "@integragents/contracts"
import { Integrations } from "@integragents/integrations"
import {
  defaultTenantId,
  deliverDueEvents,
  generateApiKey,
  GatewayStoreService,
  newProfileId,
  subscribeEventWebhook,
  ToolName
} from "./gateway.ts"
import type { EventSubscriber } from "./gateway.ts"
import { gatewayStore, testServices } from "./fixtures.ts"

const mail = { owner: "org", integration: IntegrationSlug.make("mail"), name: onlyAccount } as const
const offered = { event: "mail__received", reference: mail, upstreamEvent: "received", delivery: ["poll"] }
const url = "https://chat.example/callbacks/1"
const Body = Schema.fromJsonString(JsonObjectSchema)

const occurrence = (eventId: string): EventOccurrence => ({
  eventId,
  name: "received",
  timestamp: "2026-12-29T12:00:00.000Z",
  data: { subject: eventId }
})

/** A mail server whose events wait to be polled, and an app that answers each event as `answer` says. */
const setup = Effect.fnUntraced(function* (answer: (eventId: string) => number = () => 204) {
  const store = yield* gatewayStore("gateway-event-webhooks-")
  const profile = yield* store.createProfile({
    id: yield* newProfileId,
    tenantId: defaultTenantId,
    name: "chat",
    capabilities: [],
    tools: [{ connection: mail, tool: ToolName.make("read"), decision: "allow" }]
  })
  const key = yield* generateApiKey
  yield* store.addApiKey({ id: key.id, profileId: profile.id, name: "chat", hash: key.hash })

  const mailbox: Array<EventOccurrence> = []
  const integrations = Layer.mock(Integrations, {
    pollableEvents: () => true,
    listEventTypes: () =>
      Effect.succeed([
        { ...mail, connection: mail.name, name: "received", description: "", delivery: ["poll"], capturedAt: 0 }
      ]),
    pollEvents: (_reference, { cursor }) => {
      const from = cursor == null ? mailbox.length : Number(cursor)
      return Effect.succeed({
        events: mailbox.slice(from),
        cursor: String(mailbox.length),
        truncated: false,
        hasMore: false,
        nextPollMs: 1_000
      })
    }
  })
  const requests: Array<{ readonly body: typeof JsonObjectSchema.Type; readonly request: () => Request }> = []
  const app = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const text = request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : ""
        const body = Schema.decodeUnknownSync(Body)(text)
        requests.push({
          body,
          request: () => new Request(url, { method: "POST", headers: request.headers, body: text })
        })
        return HttpClientResponse.fromWeb(
          request,
          body["type"] === "verification"
            ? Response.json({ challenge: body["challenge"] })
            : new Response(null, { status: answer(String(body["eventId"])) })
        )
      })
    )
  )
  const services = Layer.mergeAll(integrations, app, Layer.succeed(GatewayStoreService, store))
  const subscriber: EventSubscriber = {
    principal: { kind: "key", id: key.id },
    profileId: profile.id,
    subject: undefined
  }
  const subscribe = (secret: string, ttlMs?: number) =>
    subscribeEventWebhook(subscriber, offered, {
      name: offered.event,
      url,
      secret: WebhookSecret.make(secret),
      ...whenPresent("ttlMs", ttlMs)
    }).pipe(Effect.provide(services))
  /** One look for due webhooks. The pauses between quick retries pass as it waits for them. */
  const sweep = Effect.gen(function* () {
    const running = yield* Effect.forkChild(deliverDueEvents().pipe(Effect.provide(services)))
    while (running.pollUnsafe() === undefined) {
      yield* TestClock.adjust("1 second")
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)))
    }
    yield* Fiber.join(running)
  })
  return {
    store,
    subscribe,
    sweep,
    arrive: (...ids: ReadonlyArray<string>) => Effect.sync(() => mailbox.push(...ids.map(occurrence))),
    requests,
    sent: () => requests.flatMap(({ body }) => (body["eventId"] === undefined ? [] : [body["eventId"]]))
  }
})

describe("event webhooks", () => {
  it.effect("tries a failing event ever more rarely, then gives it up and goes on with the next", () =>
    Effect.gen(function* () {
      const { arrive, requests, sent, subscribe, sweep } = yield* setup((id) => (id === "bad" ? 500 : 204))
      yield* subscribe(generateWebhookSecret())
      yield* arrive("bad", "good")
      const start = yield* Clock.currentTimeMillis

      yield* TestClock.adjust("2 seconds")
      yield* sweep
      const atOnce = sent()
      yield* sweep
      expect(sent()).toEqual(atOnce)
      while (!sent().includes("good")) {
        yield* TestClock.adjust("1 minute")
        yield* sweep
      }

      expect(atOnce).toEqual(["bad", "bad", "bad"])
      expect(sent()).toEqual([...Array(15).fill("bad"), "good"])
      expect((yield* Clock.currentTimeMillis) - start).toBeGreaterThan(30 * 60_000)
      expect(requests.at(-1)?.body["cursor"]).toBe("2")
      expect(requests.find(({ body }) => body["eventId"] === "bad")?.body["cursor"]).toBe("0")
    }).pipe(Effect.provide(testServices))
  )

  it.effect("skips an event the app finds too large, and ends where the app says it is gone", () =>
    Effect.gen(function* () {
      const { arrive, sent, subscribe, sweep } = yield* setup((id) =>
        id === "large" ? 413 : id === "last" ? 410 : 204
      )
      yield* subscribe(generateWebhookSecret())

      yield* arrive("large", "small", "last", "after")
      yield* TestClock.adjust("2 seconds")
      yield* sweep
      yield* TestClock.adjust("1 hour")
      yield* sweep

      expect(sent()).toEqual(["large", "small", "last"])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("signs with the old secret as well for a while after the app changed it", () =>
    Effect.gen(function* () {
      const { arrive, requests, subscribe, sweep } = yield* setup()
      // The verifier goes by the real time, and takes five minutes either side of it.
      yield* TestClock.setTime(Date.now() - 3 * 60_000)
      const [old, renewed] = [generateWebhookSecret(), generateWebhookSecret()]
      const verifiedBy = (secret: string) =>
        Effect.promise(async () => {
          const verified = await verifyWebhookRequest(requests.at(-1)!.request(), {
            forSubscription: () => [secret],
            pending: () => []
          })
          return verified.kind
        })
      yield* subscribe(old)
      yield* subscribe(renewed)

      yield* arrive("soon")
      yield* TestClock.adjust("2 seconds")
      yield* sweep
      expect([yield* verifiedBy(old), yield* verifiedBy(renewed)]).toEqual(["event", "event"])

      yield* arrive("later")
      yield* TestClock.adjust("6 minutes")
      yield* sweep
      expect([yield* verifiedBy(old), yield* verifiedBy(renewed)]).toEqual(["rejected", "event"])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("takes over what a gateway that died was sending", () =>
    Effect.gen(function* () {
      const { arrive, sent, store, subscribe, sweep } = yield* setup()
      const { id } = yield* subscribe(generateWebhookSecret())
      const now = yield* Clock.currentTimeMillis
      yield* store.claimEventWebhook(id, now, now + 60_000)
      yield* arrive("mail")

      yield* TestClock.adjust("2 seconds")
      yield* sweep
      expect(sent()).toEqual([])
      yield* TestClock.adjust("1 minute")
      yield* sweep

      expect(sent()).toEqual(["mail"])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("sends nothing after the subscription ran out", () =>
    Effect.gen(function* () {
      const { arrive, sent, subscribe, sweep } = yield* setup()
      yield* subscribe(generateWebhookSecret(), 120_000)

      yield* TestClock.adjust("3 minutes")
      yield* arrive("late")
      yield* sweep

      expect(sent()).toEqual([])
    }).pipe(Effect.provide(testServices))
  )
})
