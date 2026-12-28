import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { createMcpHandler, fromJsonSchema, McpServer, ResourceTemplate } from "@modelcontextprotocol/server"
import type { CallToolResult } from "@modelcontextprotocol/server"
import { BlobStore, defaultUrlPolicy, Egress, integrationLayer, temporarySqlLayer } from "@integragents/integrations"
import { nativeConnect } from "@integragents/integrations/native-egress"
import { gatewayStore, testEncryption, testServices } from "./fixtures.ts"
import { createGatewayHandler, makeGatewayEvents } from "./gateway.ts"
import { mcpClient, profileWithKey } from "./http-support.ts"
import { idleOAuthSessions } from "./stubs.ts"

const longInstructions = `Notes are plain text. ${"Read before you write. ".repeat(400)}The end.`

const failedCall = {
  content: [
    { type: "text", text: "disk full", annotations: { audience: ["user"] } },
    { type: "image", data: btoa("png bytes"), mimeType: "image/png" }
  ],
  structuredContent: { freeBytes: 0 },
  isError: true,
  _meta: { "example.com/attempt": 3 }
} satisfies CallToolResult

const written = {
  content: [{ type: "text", text: "written" }],
  structuredContent: { id: 7 },
  _meta: { "example.com/revision": "a1" }
} satisfies CallToolResult

/** An outside MCP server that uses what a gateway could lose on the way. */
const notes = Effect.acquireRelease(
  Effect.sync(() => {
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "Notes", version: "1" }, { instructions: longInstructions })
      const inputSchema = fromJsonSchema<Record<string, never>>({ type: "object", properties: {} })
      const annotations = { readOnlyHint: true }
      server.registerTool("backup", { inputSchema, annotations }, async () => failedCall)
      server.registerTool("write", { inputSchema }, async () => written)
      server.registerTool("index", { inputSchema, annotations }, async (_input, { mcpReq }) => {
        const progressToken = mcpReq._meta?.progressToken
        if (progressToken !== undefined) {
          await mcpReq.notify({
            method: "notifications/progress",
            params: { progressToken, progress: 1, total: 2, message: "halfway" }
          })
        }
        return { content: [{ type: "text", text: "indexed" }] }
      })
      server.registerPrompt(
        "summarize",
        {
          description: "Sums up a note",
          argsSchema: fromJsonSchema<{ readonly id: string }>({
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"]
          })
        },
        ({ id }) => ({
          messages: [
            { role: "user", content: { type: "text", text: `Sum up note ${id}` } },
            { role: "user", content: { type: "resource", resource: { uri: `note://all/${id}`, text: "milk" } } }
          ]
        })
      )
      server.registerResource(
        "note",
        new ResourceTemplate("note://all/{id}", { list: undefined }),
        { description: "One note" },
        async (uri) => ({ contents: [{ uri: uri.href, text: `the note at ${uri.href}` }] })
      )
      return server
    })
    return Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => handler.fetch(request) })
  }),
  (server) => Effect.promise(() => server.stop(true))
)

const decodeRefusal = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.Number, message: Schema.String }))

const Discovered = Schema.Struct({ integration: Schema.Struct({ slug: Schema.Literal("notes") }) })

const setup = Effect.gen(function* () {
  const upstream = yield* notes
  const store = yield* gatewayStore("gateway-mcp-passthrough-")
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
  const { key } = yield* profileWithKey(store, "agent", [])
  yield* Effect.promise(async () => {
    const response = await handle(
      new Request("http://gateway.test/v1/integrations/discover", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key.secret}` },
        body: JSON.stringify({ url: `http://127.0.0.1:${upstream.port}/mcp`, slug: "notes" })
      })
    )
    return Schema.decodeUnknownSync(Discovered)(await response.json())
  })
  return yield* mcpClient(handle, key.secret, { action: "accept", asked: [] })
})

describe("an outside server behind the gateway", () => {
  it.effect("has its answers passed on as they are, also one that failed or waited for approval", () =>
    Effect.gen(function* () {
      const client = yield* setup

      const failed = yield* Effect.promise(() => client.callTool({ name: "notes__backup", arguments: {} }))
      const approved = yield* Effect.promise(() => client.callTool({ name: "notes__write", arguments: {} }))

      expect(failed).toMatchObject(failedCall)
      expect(approved).toMatchObject(written)
      expect(approved.content).toHaveLength(1)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("has its instructions passed on in full", () =>
    Effect.gen(function* () {
      const client = yield* setup

      expect(client.getInstructions()).toContain(longInstructions)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("tells a client that asks how far a call has come", () =>
    Effect.gen(function* () {
      const client = yield* setup
      const heard: Array<object> = []

      yield* Effect.promise(() =>
        client.callTool({ name: "notes__index", arguments: {} }, { onprogress: (progress) => heard.push(progress) })
      )

      expect(heard).toEqual([{ progress: 1, total: 2, message: "halfway" }])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("offers its prompts under its alias, their resources readable through the gateway", () =>
    Effect.gen(function* () {
      const client = yield* setup

      const { prompts } = yield* Effect.promise(() => client.listPrompts())
      const filled = yield* Effect.promise(() => client.getPrompt({ name: "notes__summarize", arguments: { id: "7" } }))

      expect(prompts).toMatchObject([
        { name: "notes__summarize", description: "Sums up a note", arguments: [{ name: "id", required: true }] }
      ])
      expect(filled.messages[0]).toEqual({ role: "user", content: { type: "text", text: "Sum up note 7" } })
      const attached = filled.messages[1]?.content
      const uri = attached?.type === "resource" ? attached.resource.uri : ""
      const read = yield* Effect.promise(() => client.readResource({ uri }))
      expect(read.contents).toMatchObject([{ text: "the note at note://all/7" }])

      const unknown = yield* Effect.promise(() => client.getPrompt({ name: "notes_summarize" }).catch(String))
      expect(unknown).toContain("Unknown prompt notes_summarize")
    }).pipe(Effect.provide(testServices))
  )

  it.effect("offers the templates of its resources, and reads what a client fills in", () =>
    Effect.gen(function* () {
      const client = yield* setup

      const { resourceTemplates } = yield* Effect.promise(() => client.listResourceTemplates())
      const template = resourceTemplates.find(({ name }) => name === "note")
      expect(template?.description).toBe("One note")

      const uri = template?.uriTemplate.replace("{id}", encodeURIComponent("a/b c")) ?? ""
      const read = yield* Effect.promise(() => client.readResource({ uri }))
      expect(read.contents).toMatchObject([{ text: "the note at note://all/a%2Fb%20c" }])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("has its word that a resource or prompt does not exist passed on as invalid params", () =>
    Effect.gen(function* () {
      const client = yield* setup
      const { resourceTemplates } = yield* Effect.promise(() => client.listResourceTemplates())
      const uri = resourceTemplates.find(({ name }) => name === "note")?.uriTemplate.replace("all/{id}", "none") ?? ""
      const refusalOf = (request: Promise<object>) =>
        Effect.flip(Effect.tryPromise({ try: () => request, catch: decodeRefusal }))

      const resource = yield* refusalOf(client.readResource({ uri }))
      const prompt = yield* refusalOf(client.getPrompt({ name: "notes__vanished" }))
      const incomplete = yield* refusalOf(client.getPrompt({ name: "notes__summarize" }))

      expect(resource).toMatchObject({ code: -32602, message: expect.stringContaining(uri) })
      expect(prompt).toMatchObject({ code: -32602, message: expect.stringContaining("vanished") })
      expect(incomplete).toMatchObject({ code: -32602, message: expect.stringContaining("id") })
    }).pipe(Effect.provide(testServices))
  )
})
