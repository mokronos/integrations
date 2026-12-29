import { createHmac } from "node:crypto"
import { describe, expect, it } from "@effect/vitest"
import { ConnectionName, IntegrationSlug, whenPresent } from "@integragents/contracts"
import type { EventSubscribe, EventUnsubscribe, Json } from "@integragents/contracts"
import { Duration, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { AuthTemplateSlug } from "../src/catalog/ids.ts"
import { CatalogStore } from "../src/catalog/store.ts"
import { EventsRefused, McpError } from "../src/errors.ts"
import { Integrations } from "../src/integrations.ts"
import { EventDeliveriesUrl } from "../src/integrations/event-inbox.ts"
import { McpClient } from "../src/mcp/client.ts"
import { stubbedLayer } from "../src/runtime.ts"

const alerts = IntegrationSlug.make("alerts")
const account = { owner: "org", integration: alerts, name: ConnectionName.make("default") } as const
const endpoint = "https://alerts.example.com/mcp"

interface Answering {
  refusal?: EventsRefused | McpError
}

/** A server that takes webhook subscriptions, each granted for a day unless it `refuses`. */
const alertServer = () => {
  const subscribed: Array<EventSubscribe> = []
  const unsubscribed: Array<EventUnsubscribe> = []
  const state: Answering = {}
  const layer = Layer.mock(McpClient, {
    subscribeEvents: (_server, _credential, subscribe) =>
      Effect.gen(function* () {
        subscribed.push(subscribe)
        if (state.refusal !== undefined) return yield* Effect.fail(state.refusal)
        const now = yield* Effect.clockWith((clock) => clock.currentTimeMillis)
        return {
          id: "upstream",
          refreshBefore: new Date(now + Duration.toMillis("1 day")).toISOString(),
          cursor: subscribe.cursor ?? "start",
          truncated: false
        }
      }),
    unsubscribeEvents: (_server, _credential, unsubscribe) => Effect.sync(() => void unsubscribed.push(unsubscribe))
  })
  return { subscribed, unsubscribed, state, layer }
}

type AlertServer = ReturnType<typeof alertServer>

/** Runs `use` against a connection to the server, at the time deliveries are signed with. */
const withAlerts = <A, E>(
  server: AlertServer,
  use: (host: Integrations["Service"]) => Effect.Effect<A, E, Integrations | CatalogStore>
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.now())
    const store = yield* CatalogStore
    yield* store.putIntegration({
      slug: alerts,
      name: "Alerts",
      description: "",
      kind: "mcp",
      endpoint,
      authMethods: [{ id: "none", label: "None", kind: "none", template: "none" }],
      createdAt: 0
    })
    yield* store.putConnection({ ...account, template: AuthTemplateSlug.make("none"), provider: "local", createdAt: 0 })
    yield* store.replaceEventTypes(account, [
      {
        owner: account.owner,
        integration: alerts,
        connection: account.name,
        name: "alert",
        description: "",
        delivery: ["webhook"],
        capturedAt: 0
      }
    ])
    return yield* use(yield* Integrations)
  }).pipe(
    Effect.provide(
      stubbedLayer(server.layer).pipe(
        Layer.provide(Layer.succeed(EventDeliveriesUrl, () => "https://gateway.example.com/hooks"))
      )
    )
  )

const signed = (secret: string, webhookId: string, body: Json) => {
  const text = JSON.stringify(body)
  const seconds = Math.floor(Date.now() / 1000)
  const key = Buffer.from(secret.slice("whsec_".length), "base64")
  const signature = createHmac("sha256", key).update(`${webhookId}.${seconds}.${text}`).digest("base64")
  return new Request("https://gateway.example.com/hooks", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": webhookId,
      "webhook-timestamp": String(seconds),
      "webhook-signature": `v1,${signature}`,
      "x-mcp-subscription-id": "upstream"
    },
    body: text
  })
}

const occurrence = (eventId: string, cursor: string) => ({
  eventId,
  name: "alert",
  timestamp: "2026-12-29T10:00:00Z",
  data: { eventId },
  cursor
})

/** What the server does with the subscription it was given: POST to its URL, signed with its secret. */
const deliver = (host: Integrations["Service"], server: AlertServer, webhookId: string, body: Json, secret?: string) =>
  Effect.gen(function* () {
    const subscription = server.subscribed.at(-1)
    if (subscription === undefined) return yield* Effect.die(new Error("nothing was subscribed"))
    const id = subscription.url.split("/").at(-1) ?? ""
    const { response } = yield* host.receiveEvents(id, signed(secret ?? subscription.secret, webhookId, body))
    return response.status
  })

const poll = (host: Integrations["Service"], cursor: string | null, maxEvents?: number) =>
  host.pollEvents(account, { name: "alert", cursor, ...whenPresent("maxEvents", maxEvents) })

const refused = (refusal: EventsRefused["refusal"]) =>
  new EventsRefused({ endpoint, method: "events/subscribe", refusal, code: 0, detail: refusal })

describe("events that only come by webhook", () => {
  it.effect("are kept for every reader, once each, in pages", () => {
    const server = alertServer()
    return withAlerts(server, (host) =>
      Effect.gen(function* () {
        const start = yield* poll(host, null)
        const other = yield* poll(host, null)
        const statuses = [
          yield* deliver(host, server, "msg_1", occurrence("a", "c1")),
          yield* deliver(host, server, "msg_1", occurrence("a", "c1")),
          yield* deliver(host, server, "msg_2", occurrence("b", "c2"))
        ]
        const first = yield* poll(host, start.cursor, 1)
        const rest = yield* poll(host, first.cursor, 1)
        const all = yield* poll(host, other.cursor)

        expect(statuses).toEqual([204, 204, 204])
        expect(first).toMatchObject({ events: [{ eventId: "a" }], hasMore: true, truncated: false })
        expect(rest).toMatchObject({ events: [{ eventId: "b" }], hasMore: false })
        expect(all.events.map(({ eventId }) => eventId)).toEqual(["a", "b"])
        expect(server.subscribed).toHaveLength(1)
      })
    )
  })

  it.effect("are taken only from the server that holds the subscription's secret", () => {
    const server = alertServer()
    return withAlerts(server, (host) =>
      Effect.gen(function* () {
        const start = yield* poll(host, null)
        const forged = yield* deliver(
          host,
          server,
          "msg_1",
          occurrence("a", "c1"),
          `whsec_${Buffer.alloc(32).toString("base64")}`
        )
        const unknown = yield* host.receiveEvents("no-such-subscription", signed("whsec_", "msg_1", {}))

        expect(forged).toBe(401)
        expect(unknown.response.status).toBe(404)
        expect((yield* poll(host, start.cursor)).events).toEqual([])
      })
    )
  })

  it.effect("say where the server skipped some, and go on after it ends the subscription", () => {
    const server = alertServer()
    return withAlerts(server, (host) =>
      Effect.gen(function* () {
        const start = yield* poll(host, null)
        yield* deliver(host, server, "msg_gap", { type: "gap", cursor: "c5" })
        const skipped = yield* poll(host, start.cursor)
        yield* deliver(host, server, "msg_end", { type: "terminated", error: { code: -32024, message: "Signed out" } })
        const resumed = yield* poll(host, skipped.cursor)

        expect(skipped).toMatchObject({ events: [], truncated: true })
        expect(resumed).toMatchObject({ events: [], truncated: false })
        expect(server.subscribed.map(({ cursor }) => cursor)).toEqual([null, "c5"])

        server.state.refusal = refused("forbidden")
        yield* deliver(host, server, "msg_end_2", {
          type: "terminated",
          error: { code: -32024, message: "Signed out" }
        })
        expect(yield* Effect.flip(poll(host, resumed.cursor))).toMatchObject({ refusal: "forbidden" })
      })
    )
  })

  it.effect("keep coming while somebody reads them: renewed from the last position, through an outage", () => {
    const server = alertServer()
    return withAlerts(server, (host) =>
      Effect.gen(function* () {
        const start = yield* poll(host, null)
        yield* deliver(host, server, "msg_1", occurrence("a", "c1"))
        yield* TestClock.adjust("11 hours")
        yield* host.sweepEvents()
        expect(server.subscribed).toHaveLength(1)

        server.state.refusal = new McpError({ endpoint, reason: "network", detail: "down" })
        yield* TestClock.adjust("1 hour")
        yield* host.sweepEvents()
        delete server.state.refusal
        yield* TestClock.adjust("1 minute")
        yield* host.sweepEvents()

        expect(server.subscribed.map(({ cursor }) => cursor)).toEqual([null, "c1", "c1"])
        expect(new Set(server.subscribed.map(({ url, secret }) => `${url} ${secret}`)).size).toBe(1)
        expect((yield* poll(host, start.cursor)).events).toMatchObject([{ eventId: "a" }])
      })
    )
  })

  it.effect("end a week after they were last read; a reader who returns starts from now and is told so", () => {
    const server = alertServer()
    return withAlerts(server, (host) =>
      Effect.gen(function* () {
        const start = yield* poll(host, null)
        yield* deliver(host, server, "msg_1", occurrence("a", "c1"))
        yield* TestClock.adjust("8 days")
        yield* host.sweepEvents()
        const back = yield* poll(host, start.cursor)

        expect(server.unsubscribed.map(({ url }) => url)).toEqual([server.subscribed[0]?.url])
        expect(back).toMatchObject({ events: [], truncated: true })
        expect(server.subscribed).toHaveLength(2)
      })
    )
  })

  it.effect("tell a slow reader that deliveries older than a week are gone", () => {
    const server = alertServer()
    return withAlerts(server, (host) =>
      Effect.gen(function* () {
        const slow = yield* poll(host, null)
        yield* deliver(host, server, "msg_1", occurrence("a", "c1"))
        yield* TestClock.adjust("4 days")
        yield* poll(host, null)
        yield* deliver(host, server, "msg_2", occurrence("b", "c2"))
        yield* TestClock.adjust("4 days")
        yield* host.sweepEvents()

        expect(yield* poll(host, slow.cursor)).toMatchObject({ events: [{ eventId: "b" }], truncated: true })
      })
    )
  })

  it.effect("end with their connection", () => {
    const server = alertServer()
    return withAlerts(server, (host) =>
      Effect.gen(function* () {
        yield* poll(host, null)
        yield* host.removeConnection(account)

        expect(server.unsubscribed).toHaveLength(1)
        expect(yield* deliver(host, server, "msg_1", occurrence("a", "c1"))).toBe(404)
      })
    )
  })

  it.effect("leave nothing behind when the server refuses the subscription", () => {
    const server = alertServer()
    server.state.refusal = refused("invalid_params")
    return withAlerts(server, (host) =>
      Effect.gen(function* () {
        expect(yield* Effect.flip(poll(host, null))).toMatchObject({ refusal: "invalid_params" })
        yield* host.sweepEvents()
        expect(server.subscribed).toHaveLength(1)
      })
    )
  })
})
