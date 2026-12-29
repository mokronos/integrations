import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events"
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server"
import { EventsExtension } from "@modelcontextprotocol/server/ext/events"
import { eventDeliveriesPath } from "@integragents/contracts"
import { BlobStore, defaultUrlPolicy, Egress, integrationLayer, temporarySqlLayer } from "@integragents/integrations"
import { nativeConnect } from "@integragents/integrations/native-egress"
import { gatewayStore, testEncryption, testServices } from "./fixtures.ts"
import { createGatewayHandler, defaultTenantId, makeGatewayEvents } from "./gateway.ts"
import { profileWithKey } from "./http-support.ts"
import { idleOAuthSessions } from "./stubs.ts"

interface Mail {
  readonly from: string
  readonly subject: string
}

type Upstream = "poll" | "webhook"

type Handle = (request: Request) => Promise<Response>

/** An outside MCP server that delivers its one kind of event in one way. Its webhooks reach the gateway as `handle`. */
const mailServer = (delivery: Upstream, handle: () => Handle) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const events = new EventsExtension({
        defaultNextPollMs: 100,
        getPrincipal: () => "the connection's account",
        webhookTtlMs: 60_000,
        webhookSender: async ({ url, headers, body }) => {
          const answer = await handle()(new Request(url, { method: "POST", headers, body }))
          return { status: answer.status, body: await answer.text() }
        }
      })
      const received = events.registerEvent("mail.received", {
        emitOnly: true,
        description: "A message arrived",
        delivery: delivery === "poll" ? { push: false, webhook: false } : { push: false, poll: false },
        inputSchema: fromJsonSchema<{ readonly from?: string }>({
          type: "object",
          properties: { from: { type: "string" } }
        }),
        payloadSchema: fromJsonSchema<Mail>({
          type: "object",
          properties: { from: { type: "string" }, subject: { type: "string" } },
          required: ["from", "subject"]
        }),
        match: (_context, { data }, { from }) => from === undefined || data.from === from
      })
      const handler = createMcpHandler(() => {
        const server = new McpServer({ name: "Mail", version: "1" }, { extensions: [events] })
        server.registerTool("read", { inputSchema: fromJsonSchema({ type: "object" }) }, async () => ({ content: [] }))
        return server
      })
      const http = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        idleTimeout: 0,
        fetch: (request) => handler.fetch(request)
      })
      return { http, receive: (from: string, subject: string) => received.emit({ data: { from, subject } }) }
    }),
    ({ http }) => Effect.promise(() => http.stop(true))
  )

const Discovered = Schema.Struct({ integration: Schema.Struct({ slug: Schema.String }) })

const setup = Effect.fnUntraced(function* (
  upstreams: ReadonlyArray<Upstream> = ["poll"],
  publicOrigin = "https://gateway.test"
) {
  const mails = yield* Effect.forEach(upstreams, (delivery) => mailServer(delivery, () => handle))
  const store = yield* gatewayStore("gateway-mcp-events-")
  const integrationServices = yield* Layer.build(
    integrationLayer({
      encryption: testEncryption,
      blobs: BlobStore.sqlLayer,
      eventDeliveriesUrl: () => `${publicOrigin}${eventDeliveriesPath}`
    }).pipe(
      Layer.provideMerge(Egress.layer(defaultUrlPolicy, nativeConnect(defaultUrlPolicy))),
      Layer.provide(temporarySqlLayer)
    )
  )
  const { handle } = createGatewayHandler({
    events: yield* makeGatewayEvents,
    httpClient: FetchHttpClient.layer,
    store,
    integrationServices,
    retentionDays: 30,
    oauth: idleOAuthSessions
  })
  const connect = (secret: string) =>
    Effect.acquireRelease(
      Effect.promise(async () => {
        const events = new EventsClientExtension({ pollIntervalFloorMs: 50 })
        const client = new Client(
          { name: "gateway-test", version: "1.0.0" },
          { versionNegotiation: { mode: "auto" }, extensions: [events] }
        )
        await client.connect(
          new StreamableHTTPClientTransport(new URL("http://gateway.test/mcp"), {
            authProvider: { token: async () => secret },
            fetch: (input, init) => handle(new Request(input, init))
          })
        )
        return { client, events }
      }),
      ({ client }) => Effect.promise(() => client.close())
    )
  const { key } = yield* profileWithKey(store, "agent", [])
  yield* Effect.forEach(mails, ({ http }, index) =>
    Effect.promise(async () => {
      const response = await handle(
        new Request("http://gateway.test/v1/integrations/discover", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${key.secret}` },
          body: JSON.stringify({ url: `http://127.0.0.1:${http.port}/mcp`, slug: `mail-${upstreams[index]}` })
        })
      )
      Schema.decodeUnknownSync(Discovered)(await response.json())
    })
  )
  return { mails, store, key, connect, ...(yield* connect(key.secret)) }
})

describe.concurrent("MCP Events through the gateway", () => {
  it.live("lists a connection's event types under its alias, only to profiles that reach it", () =>
    Effect.gen(function* () {
      const { events, connect, store } = yield* setup()
      const stranger = yield* profileWithKey(store, "stranger", [])
      const other = yield* connect(stranger.key.secret)

      const listed = yield* Effect.promise(() => events.list())
      const elsewhere = yield* Effect.promise(() => other.events.list())

      expect(listed.events).toMatchObject([
        {
          name: "mail-poll__mail.received",
          description: "A message arrived",
          delivery: ["poll", "push"],
          inputSchema: { properties: { from: { type: "string" } } }
        }
      ])
      expect(elsewhere.events).toEqual([])
      yield* Effect.promise(() =>
        expect(other.events.subscribe({ name: "mail-poll__mail.received" })).rejects.toMatchObject({ kind: "notFound" })
      )
    }).pipe(Effect.provide(testServices))
  )

  for (const upstream of ["poll", "webhook"] as const) {
    for (const delivery of ["poll", "push"] as const) {
      it.live(`brings what a server delivers by ${upstream} to a client that asks for it by ${delivery}`, () =>
        Effect.gen(function* () {
          const { events, mails } = yield* setup([upstream])
          const subscription = yield* Effect.promise(() =>
            events.subscribe({
              name: `mail-${upstream}__mail.received`,
              arguments: { from: "ann@example.com" },
              delivery
            })
          )
          const next = subscription[Symbol.asyncIterator]()

          yield* Effect.promise(() => mails[0]!.receive("bob@example.com", "Not for this subscription"))
          yield* Effect.promise(() => mails[0]!.receive("ann@example.com", "Lunch"))
          const event = yield* Effect.promise(() => next.next())

          expect(event.value).toMatchObject({
            name: `mail-${upstream}__mail.received`,
            data: { from: "ann@example.com", subject: "Lunch" }
          })
          yield* Effect.promise(() => subscription.cancel())
        }).pipe(Effect.provide(testServices))
      )
    }
  }

  it.live("offers the events of all its servers together", () =>
    Effect.gen(function* () {
      const { events, mails } = yield* setup(["poll", "webhook"])
      const names = ["mail-poll__mail.received", "mail-webhook__mail.received"]

      const listed = yield* Effect.promise(() => events.list())
      const subscriptions = yield* Effect.promise(() => Promise.all(names.map((name) => events.subscribe({ name }))))
      yield* Effect.promise(() => Promise.all(mails.map(({ receive }) => receive("ann@example.com", "Lunch"))))
      const received = yield* Effect.promise(() =>
        Promise.all(subscriptions.map((subscription) => subscription[Symbol.asyncIterator]().next()))
      )

      expect(listed.events.map(({ name }) => name).toSorted()).toEqual(names)
      expect(received.map(({ value }) => value?.name)).toEqual(names)
      yield* Effect.promise(() => Promise.all(subscriptions.map((subscription) => subscription.cancel())))
    }).pipe(Effect.provide(testServices))
  )

  it.live("leaves out what only a webhook brings while no server can reach the gateway", () =>
    Effect.gen(function* () {
      const { events } = yield* setup(["poll", "webhook"], "http://127.0.0.1:4788")

      const listed = yield* Effect.promise(() => events.list())

      expect(listed.events.map(({ name }) => name)).toEqual(["mail-poll__mail.received"])
    }).pipe(Effect.provide(testServices))
  )

  it.live("ends an open stream once the key it was opened with is revoked", () =>
    Effect.gen(function* () {
      const { events, store, key } = yield* setup()
      const subscription = yield* Effect.promise(() =>
        events.subscribe({ name: "mail-poll__mail.received", delivery: "push" })
      )
      const next = subscription[Symbol.asyncIterator]().next()

      yield* store.revokeApiKey(defaultTenantId, key.id)

      yield* Effect.promise(() => expect(next).rejects.toMatchObject({ kind: "forbidden" }))
    }).pipe(Effect.provide(testServices))
  )
})
