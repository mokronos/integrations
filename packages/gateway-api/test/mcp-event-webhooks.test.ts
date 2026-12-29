import { describe, expect, it } from "@effect/vitest"
import { generateWebhookSecret, verifyWebhookRequest } from "@modelcontextprotocol/client/ext/events"
import { Effect, Layer, Schedule, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { eventsGateway } from "./event-fixtures.ts"
import type { Handle } from "./event-fixtures.ts"
import { testServices } from "./fixtures.ts"
import { defaultTenantId, deliverDueEvents, GatewayStoreService } from "./gateway.ts"

const callback = "https://chat.example/callbacks/1"

const Body = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))

/** The app's end of the webhook: it checks every signature, echoes challenges, and answers events as `answers` says. */
const receiver = (secret: string) => {
  const events: Array<{ readonly id: string; readonly body: typeof Body.Type }> = []
  const answers: Array<number> = []
  let verifications = 0
  let honest = true
  const receive = async (request: Request): Promise<Response> => {
    const body = Schema.decodeUnknownSync(Body)(await request.clone().text())
    const known = { forSubscription: () => [secret], pending: () => [secret] }
    const verified = await verifyWebhookRequest(request, known)
    if (verified.kind === "rejected") return verified.response
    if (verified.kind === "verification") {
      verifications += 1
      return honest ? verified.response : Response.json({ challenge: "something else" })
    }
    events.push({ id: request.headers.get("webhook-id") ?? "", body })
    return new Response(null, { status: answers.shift() ?? 204 })
  }
  return {
    events,
    answers,
    verifications: () => verifications,
    lie: () => {
      honest = false
    },
    layer: Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request, url) =>
        Effect.map(
          Effect.promise(() =>
            receive(
              new Request(url, {
                method: request.method,
                headers: request.headers,
                body: request.body._tag === "Uint8Array" ? new Uint8Array(request.body.body) : null
              })
            )
          ),
          (response) => HttpClientResponse.fromWeb(request, response)
        )
      )
    )
  }
}

const Answer = Schema.fromJsonString(
  Schema.Struct({
    result: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    error: Schema.optional(
      Schema.Struct({ code: Schema.Number, message: Schema.String, data: Schema.optional(Schema.Json) })
    )
  })
)

const eras = ["2025-03-26", "2026-07-28"] as const

const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "chat", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {}
}

/** A client that speaks to the endpoint the way ChatGPT's documentation describes, on either protocol version. */
const speaker =
  (secret: string, era: (typeof eras)[number]) =>
  (handle: Handle, method: string, params: Record<string, Schema.Json> = {}) =>
    Effect.promise(async () => {
      const headers = new Headers({
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": era
      })
      if (era === "2026-07-28") {
        headers.set("mcp-method", method)
        if ("name" in params) headers.set("mcp-name", String(params["name"]))
      }
      const response = await handle(
        new Request("http://gateway.test/mcp", {
          method: "POST",
          headers,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            params: era === "2026-07-28" ? { ...params, _meta: modernMeta } : params
          })
        })
      )
      const text = await response.text()
      return Schema.decodeUnknownSync(Answer)(/^data: (.*)$/m.exec(text)?.[1] ?? text)
    })

const introduce = (era: (typeof eras)[number]) =>
  era === "2026-07-28"
    ? { method: "server/discover", params: {} }
    : {
        method: "initialize",
        params: { protocolVersion: era, capabilities: {}, clientInfo: { name: "chat", version: "1" } }
      }

const chat = Effect.fnUntraced(function* (upstream: "poll" | "webhook", era: (typeof eras)[number] = "2025-03-26") {
  const secret = generateWebhookSecret()
  const app = receiver(secret)
  const gateway = yield* eventsGateway([upstream], "https://gateway.test", app.layer)
  const name = `mail-${upstream}__mail.received`
  const say = speaker(gateway.key.secret, era)
  const subscription = {
    name,
    arguments: { from: "ann@example.com" },
    delivery: { mode: "webhook", url: callback, secret },
    cursor: null
  }
  const sweep = deliverDueEvents().pipe(
    Effect.provideService(GatewayStoreService, gateway.store),
    Effect.provide(Layer.merge(app.layer, Layer.succeedContext(gateway.integrationServices)))
  )
  /** Sweeps as maintenance does, but without its minutes, until that many events came. */
  const received = (count: number) =>
    sweep.pipe(
      Effect.andThen(Effect.sync(() => app.events.length >= count)),
      Effect.repeat({ until: (enough) => enough, schedule: Schedule.spaced("50 millis") }),
      Effect.timeout("8 seconds")
    )
  const mail = gateway.mails[0]!
  return {
    ...gateway,
    app,
    name,
    subscription,
    sweep,
    received,
    mail: (from: string, subject: string) => Effect.promise(() => mail.receive(from, subject)),
    ask: (method: string, params?: Record<string, Schema.Json>, handle: Handle = gateway.handle) =>
      say(handle, method, params)
  }
})

describe.concurrent("MCP Events sent to a client's webhook", () => {
  for (const era of eras) {
    it.live(`brings an event to an app that only takes webhooks and speaks ${era}`, () =>
      Effect.gen(function* () {
        const { app, ask, mail, name, subscription } = yield* chat("webhook", era)
        const { method, params } = introduce(era)

        const introduced = yield* ask(method, params)
        const listed = yield* ask("events/list")
        const subscribed = yield* ask("events/subscribe", subscription)
        yield* mail("bob@example.com", "Not for this subscription")
        yield* mail("ann@example.com", "Lunch")
        yield* Effect.sync(() => app.events.length).pipe(
          Effect.repeat({ until: (count) => count > 0, schedule: Schedule.spaced("20 millis") }),
          Effect.timeout("5 seconds")
        )

        expect(introduced.result?.["capabilities"]).toMatchObject({ tools: {}, events: {} })
        expect(listed.result?.["events"]).toMatchObject([
          {
            name,
            description: "A message arrived",
            inputSchema: { type: "object", properties: { from: { type: "string" } } },
            payloadSchema: { type: "object", required: ["from", "subject"] }
          }
        ])
        expect(subscribed.result).toMatchObject({
          id: expect.stringMatching(/^sub_/),
          refreshBefore: expect.any(String),
          truncated: false
        })
        expect(app.verifications()).toBe(1)
        expect(app.events).toHaveLength(1)
        expect(app.events[0]?.body).toMatchObject({
          eventId: app.events[0]?.id,
          name,
          timestamp: expect.any(String),
          data: { from: "ann@example.com", subject: "Lunch" }
        })
        expect(app.events[0]?.body).not.toHaveProperty("type")
      }).pipe(Effect.provide(testServices))
    )
  }

  it.live("tells a client that connects over an older protocol version of webhooks alone", () =>
    Effect.gen(function* () {
      const { ask } = yield* chat("poll")

      const listed = yield* ask("events/list")

      expect(listed.result?.["events"]).toMatchObject([{ delivery: ["webhook"] }])
    }).pipe(Effect.provide(testServices))
  )

  it.live("brings the events of a server that can only be polled, also after a restart", () =>
    Effect.gen(function* () {
      const { app, ask, mail, received, start, subscription } = yield* chat("poll")
      const first = yield* ask("events/subscribe", subscription)
      yield* mail("ann@example.com", "Before")
      yield* received(1)

      const refreshed = yield* ask(
        "events/subscribe",
        { ...subscription, cursor: app.events[0]!.body["cursor"]! },
        start()
      )
      yield* mail("ann@example.com", "After")
      yield* received(2)

      expect(refreshed.result).toMatchObject({ id: first.result?.["id"], truncated: false })
      expect(app.verifications()).toBe(1)
      expect(app.events.map(({ body }) => body["data"])).toMatchObject([{ subject: "Before" }, { subject: "After" }])
    }).pipe(Effect.provide(testServices))
  )

  it.live("sends an event the app failed to take again under the same id", () =>
    Effect.gen(function* () {
      const { app, ask, mail, received, subscription } = yield* chat("webhook")
      yield* ask("events/subscribe", subscription)
      app.answers.push(503)

      yield* mail("ann@example.com", "Lunch")
      yield* received(2)

      expect(app.events[1]?.id).toBe(app.events[0]?.id)
    }).pipe(Effect.provide(testServices))
  )

  it.live("sends nothing to an address that does not echo the challenge", () =>
    Effect.gen(function* () {
      const { app, ask, mail, subscription, sweep } = yield* chat("webhook")
      app.lie()

      const refused = yield* ask("events/subscribe", subscription)
      yield* mail("ann@example.com", "Lunch")
      yield* sweep

      expect(refused.error).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } })
      expect(app.events).toEqual([])
    }).pipe(Effect.provide(testServices))
  )

  it.live("refuses what it cannot deliver, in the protocol's own errors", () =>
    Effect.gen(function* () {
      const { app, ask, subscription } = yield* chat("webhook")
      const { delivery } = subscription

      const plain = yield* ask("events/subscribe", {
        ...subscription,
        delivery: { ...delivery, url: "http://chat.example/callbacks/1" }
      })
      const weak = yield* ask("events/subscribe", {
        ...subscription,
        delivery: { ...delivery, secret: "whsec_c2hvcnQ=" }
      })
      const unknown = yield* ask("events/subscribe", { ...subscription, name: "mail-webhook__mail.sent" })
      const streamed = yield* ask("events/subscribe", { ...subscription, delivery: { ...delivery, mode: "push" } })

      expect([plain, weak, unknown, streamed].map(({ error }) => error?.code)).toEqual([-32602, -32602, -32023, -32026])
      expect(app.verifications()).toBe(0)
    }).pipe(Effect.provide(testServices))
  )

  it.live("stops when the app unsubscribes, however often it does", () =>
    Effect.gen(function* () {
      const { app, ask, mail, subscription, sweep } = yield* chat("webhook")
      yield* ask("events/subscribe", subscription)
      const { name, arguments: arguments_ } = subscription
      const target = { name, arguments: arguments_, delivery: { mode: "webhook", url: callback } }

      const ended = yield* ask("events/unsubscribe", target)
      const again = yield* ask("events/unsubscribe", target)
      yield* mail("ann@example.com", "Lunch")
      yield* sweep

      expect([ended.error, again.error]).toEqual([undefined, undefined])
      expect(app.events).toEqual([])
    }).pipe(Effect.provide(testServices))
  )

  it.live("stops once the key the app connected with is revoked", () =>
    Effect.gen(function* () {
      const { app, ask, key, mail, store, subscription, sweep } = yield* chat("webhook")
      yield* ask("events/subscribe", subscription)

      yield* store.revokeApiKey(defaultTenantId, key.id)
      yield* mail("ann@example.com", "Lunch")
      yield* sweep

      expect(app.events.filter(({ body }) => body["type"] === undefined)).toEqual([])
    }).pipe(Effect.provide(testServices))
  )
})
