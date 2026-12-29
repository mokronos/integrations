import { Context, Effect, Layer, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import type { HttpClient } from "effect/http"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { EventsClientExtension } from "@modelcontextprotocol/client/ext/events"
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server"
import { EventsExtension } from "@modelcontextprotocol/server/ext/events"
import { eventDeliveriesPath } from "@integragents/contracts"
import { BlobStore, defaultUrlPolicy, Egress, integrationLayer, temporarySqlLayer } from "@integragents/integrations"
import { nativeConnect } from "@integragents/integrations/native-egress"
import { gatewayStore, testEncryption } from "./fixtures.ts"
import { createGatewayHandler, GatewayEvents } from "./gateway.ts"
import { profileWithKey } from "./http-support.ts"
import { idleOAuthSessions } from "./stubs.ts"

interface Mail {
  readonly from: string
  readonly subject: string
}

export type Upstream = "poll" | "webhook"

export type Handle = (request: Request) => Promise<Response>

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

export const eventsGateway = Effect.fnUntraced(function* (
  upstreams: ReadonlyArray<Upstream> = ["poll"],
  publicOrigin = "https://gateway.test",
  httpClient: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer
) {
  const mails = yield* Effect.forEach(upstreams, (delivery) => mailServer(delivery, () => handle))
  const store = yield* gatewayStore("gateway-mcp-events-")
  const integrationServices = yield* Layer.build(
    integrationLayer({
      encryption: testEncryption,
      blobs: BlobStore.sqlLayer,
      eventDeliveriesUrl: () => `${publicOrigin}${eventDeliveriesPath}`
    }).pipe(
      Layer.provide(Layer.merge(Egress.layer(defaultUrlPolicy, nativeConnect(defaultUrlPolicy)), temporarySqlLayer))
    )
  )
  const events = Context.get(yield* Layer.build(GatewayEvents.layer), GatewayEvents)
  /** Another process on the same databases, as after a restart. */
  const start = (): Handle =>
    createGatewayHandler({
      events,
      httpClient,
      store,
      integrationServices,
      retentionDays: 30,
      oauth: idleOAuthSessions
    }).handle
  const handle = start()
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
  return { mails, store, key, integrationServices, handle, start, connect, ...(yield* connect(key.secret)) }
})
