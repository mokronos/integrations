import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events"
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server"
import { EventsExtension } from "@modelcontextprotocol/server/ext/events"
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

/** An outside MCP server that offers one kind of event, by poll alone. */
const mailServer = Effect.acquireRelease(
  Effect.sync(() => {
    const events = new EventsExtension({ defaultNextPollMs: 100 })
    const received = events.registerEvent("mail.received", {
      emitOnly: true,
      description: "A message arrived",
      delivery: { push: false },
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

const Discovered = Schema.Struct({ integration: Schema.Struct({ slug: Schema.Literal("mail") }) })

const setup = Effect.gen(function* () {
  const mail = yield* mailServer
  const store = yield* gatewayStore("gateway-mcp-events-")
  const integrationServices = yield* Layer.build(
    integrationLayer({ encryption: testEncryption, blobs: BlobStore.sqlLayer }).pipe(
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
  const discovered = yield* Effect.promise(async () => {
    const response = await handle(
      new Request("http://gateway.test/v1/integrations/discover", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key.secret}` },
        body: JSON.stringify({ url: `http://127.0.0.1:${mail.http.port}/mcp`, slug: "mail" })
      })
    )
    return response.json()
  })
  Schema.decodeUnknownSync(Discovered)(discovered)
  return { mail, store, key, connect, ...(yield* connect(key.secret)) }
})

describe("MCP Events through the gateway", () => {
  it.live("lists a connection's event types under its alias, only to profiles that reach it", () =>
    Effect.gen(function* () {
      const { events, connect, store } = yield* setup
      const stranger = yield* profileWithKey(store, "stranger", [])
      const other = yield* connect(stranger.key.secret)

      const listed = yield* Effect.promise(() => events.list())
      const elsewhere = yield* Effect.promise(() => other.events.list())

      expect(listed.events).toMatchObject([
        {
          name: "mail__mail.received",
          description: "A message arrived",
          delivery: ["poll", "push"],
          inputSchema: { properties: { from: { type: "string" } } }
        }
      ])
      expect(elsewhere.events).toEqual([])
      yield* Effect.promise(() =>
        expect(other.events.subscribe({ name: "mail__mail.received" })).rejects.toMatchObject({ kind: "notFound" })
      )
    }).pipe(Effect.provide(testServices))
  )

  for (const delivery of ["poll", "push"] as const) {
    it.live(`brings what happens upstream to a client that asks for it by ${delivery}`, () =>
      Effect.gen(function* () {
        const { events, mail } = yield* setup
        const subscription = yield* Effect.promise(() =>
          events.subscribe({ name: "mail__mail.received", arguments: { from: "ann@example.com" }, delivery })
        )
        const next = subscription[Symbol.asyncIterator]()

        yield* Effect.promise(() => mail.receive("bob@example.com", "Not for this subscription"))
        yield* Effect.promise(() => mail.receive("ann@example.com", "Lunch"))
        const event = yield* Effect.promise(() => next.next())

        expect(event.value).toMatchObject({
          name: "mail__mail.received",
          data: { from: "ann@example.com", subject: "Lunch" }
        })
        yield* Effect.promise(() => subscription.cancel())
      }).pipe(Effect.provide(testServices))
    )
  }

  it.live("ends an open stream once the key it was opened with is revoked", () =>
    Effect.gen(function* () {
      const { events, store, key } = yield* setup
      const subscription = yield* Effect.promise(() =>
        events.subscribe({ name: "mail__mail.received", delivery: "push" })
      )
      const next = subscription[Symbol.asyncIterator]().next()

      yield* store.revokeApiKey(defaultTenantId, key.id)

      yield* Effect.promise(() => expect(next).rejects.toMatchObject({ kind: "forbidden" }))
    }).pipe(Effect.provide(testServices))
  )
})
