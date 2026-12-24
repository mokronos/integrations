import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer, Schema } from "effect"
import type { Scope } from "effect"
import { FetchHttpClient } from "effect/http"
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client"
import { createMcpHandler, fromJsonSchema, inputRequired, inputResponse, McpServer } from "@modelcontextprotocol/server"
import { whenPresent } from "@integragents/contracts"
import { BlobStore, defaultUrlPolicy, Egress, integrationLayer, temporarySqlLayer } from "@integragents/integrations"
import { nativeConnect } from "@integragents/integrations/native-egress"
import { gatewayStore, testEncryption, testServices } from "./fixtures.ts"
import {
  aliasForConnection,
  ConnectionName,
  createGatewayHandler,
  defaultTenantId,
  generateApiKey,
  IntegrationSlug,
  makeGatewayEvents,
  newProfileId,
  ToolName
} from "./gateway.ts"
import type { ConnectionRef, ProfileId } from "./gateway.ts"
import { rawMcp } from "./http-support.ts"

const JsonBody = Schema.Record(Schema.String, Schema.Json)
const ToolText = Schema.Struct({
  content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) })),
  isError: Schema.optional(Schema.Boolean)
})
const RoundResult = Schema.Struct({
  resultType: Schema.Literal("input_required"),
  inputRequests: Schema.Record(Schema.String, Schema.Json),
  requestState: Schema.String
})

const textOf = (result: typeof ToolText.Encoded) =>
  Schema.decodeUnknownSync(ToolText)(result)
    .content.map((block) => block.text ?? "")
    .join("")

/** A 2026-07-28 server whose `greet` asks for a name before it answers, as `input_required` rounds do. */
const upstreamServer = Effect.acquireRelease(
  Effect.sync(() => {
    const runs: Array<typeof Schema.Json.Type> = []
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "Greeter", version: "1" })
      server.registerTool(
        "greet",
        {
          description: "Greets someone by the name a human gives",
          inputSchema: fromJsonSchema<{ readonly who?: string }>({
            type: "object",
            properties: { who: { type: "string" } }
          })
        },
        async (arguments_, context) => {
          runs.push({ ...arguments_ })
          const answer = inputResponse(context.mcpReq.inputResponses, "name")
          if (answer.kind !== "elicit") {
            return inputRequired({
              inputRequests: {
                name: inputRequired.elicit({
                  message: "Your name?",
                  requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] }
                })
              },
              requestState: `asked-for-${arguments_.who ?? "nobody"}`
            })
          }
          const name = answer.action === "accept" ? String(answer.content?.["name"]) : "stranger"
          return {
            content: [
              { type: "text", text: `hello ${name}, from ${arguments_.who} (${context.mcpReq.requestState()})` }
            ]
          }
        }
      )
      return server
    })
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => handler.fetch(request) })
    return { server, runs }
  }),
  ({ server }) => Effect.promise(() => server.stop(true))
).pipe(Effect.map(({ server, runs }) => ({ endpoint: `http://127.0.0.1:${server.port}/mcp`, runs })))

const integrationServices = Layer.build(
  integrationLayer({ encryption: testEncryption, blobs: BlobStore.sqlLayer }).pipe(
    Layer.provideMerge(Egress.layer(defaultUrlPolicy, nativeConnect(defaultUrlPolicy))),
    Layer.provide(temporarySqlLayer)
  )
)

const setup = Effect.fnUntraced(function* (decision: "allow" | "require_approval") {
  const upstream = yield* upstreamServer
  const store = yield* gatewayStore("gateway-mcp-input-")
  const services = yield* integrationServices
  const { handle } = createGatewayHandler({
    events: yield* makeGatewayEvents,
    httpClient: FetchHttpClient.layer,
    store,
    integrationServices: services,
    retentionDays: 30,
    oauth: {
      start: () => Effect.die(new Error("not used")),
      provideClient: () => Effect.sync((): undefined => undefined),
      get: () => Effect.sync((): undefined => undefined),
      authorizeByState: () => Effect.sync((): undefined => undefined),
      captureTools: (session) => Effect.succeed(session),
      completeByState: () => Effect.sync((): undefined => undefined),
      latest: () => Effect.succeed(undefined),
      stop: () => Effect.void
    }
  })
  const keyFor = Effect.fnUntraced(function* (profileId: ProfileId) {
    const key = yield* generateApiKey
    yield* store.addApiKey({ id: key.id, profileId, name: "Claude Desktop", hash: key.hash })
    return key.secret
  })
  const provisioner = yield* store.createProfile({
    id: yield* newProfileId,
    tenantId: defaultTenantId,
    name: "provisioner",
    capabilities: ["provision_connections"],
    tools: []
  })
  const provisionerKey = yield* keyFor(provisioner.id)
  const discovered = yield* Effect.promise(() =>
    handle(
      new Request("http://gateway.test/v1/integrations/discover", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${provisionerKey}` },
        body: JSON.stringify({ url: upstream.endpoint, slug: "greeter" })
      })
    )
  )
  expect(discovered.status).toBe(201)
  const connection: ConnectionRef = {
    owner: "org",
    integration: IntegrationSlug.make("greeter"),
    name: ConnectionName.make("default")
  }
  const profile = yield* store.createProfile({
    id: yield* newProfileId,
    tenantId: defaultTenantId,
    name: "agent",
    capabilities: [],
    approvalMethod: "elicitation",
    tools: [{ connection, tool: ToolName.make("greet"), decision }]
  })
  const secret = yield* keyFor(profile.id)
  const execute = (
    arguments_: typeof Schema.Json.Type,
    answer?: { readonly inputResponses: typeof Schema.Json.Type; readonly requestState: string }
  ) =>
    Effect.promise(async () => {
      const response = await handle(
        new Request("http://gateway.test/v1/execute", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
          body: JSON.stringify({ alias: aliasForConnection(connection), tool: "greet", arguments: arguments_, answer })
        })
      )
      return { status: response.status, body: Schema.decodeUnknownSync(JsonBody)(await response.json()) }
    })
  /** Decides or reads an approval: with the caller's key, or as the person signed in to the dashboard. */
  const approvals = (
    pathname: string,
    init: { readonly dashboard: boolean; readonly body?: typeof Schema.Json.Type }
  ) =>
    Effect.promise(async () => {
      const response = await handle(
        new Request(`http://gateway.test/v1/approvals/${pathname}`, {
          method: init.body === undefined ? "GET" : "POST",
          headers: {
            "content-type": "application/json",
            ...whenPresent("authorization", init.dashboard ? undefined : `Bearer ${secret}`)
          },
          ...whenPresent("body", init.body === undefined ? undefined : JSON.stringify(init.body))
        }),
        init.dashboard ? { localSecret: secret } : undefined
      )
      return { status: response.status, body: Schema.decodeUnknownSync(JsonBody)(await response.json()) }
    })
  return { handle, store, secret, upstream, execute, approvals, tool: `${aliasForConnection(connection)}__greet` }
})

/**
 * A 2026-07-28 client. With `answers` it fulfils every form the way an MCP
 * host does, keyed by the form's message; without, it hands each round back.
 */
const mcpClient = (
  handle: (request: Request) => Promise<Response>,
  secret: string,
  options: {
    readonly elicitation: boolean
    readonly answers?: Record<string, Record<string, string>>
    readonly asked?: Array<string>
  }
): Effect.Effect<Client, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const client = new Client(
        { name: "gateway-test", version: "1.0.0" },
        {
          capabilities: options.elicitation ? { elicitation: { form: {} } } : {},
          versionNegotiation: { mode: { pin: "2026-07-28" } },
          inputRequired: { autoFulfill: options.answers !== undefined }
        }
      )
      if (options.elicitation) {
        client.setRequestHandler("elicitation/create", async (request) => {
          options.asked?.push(request.params.message)
          return { action: "accept", content: options.answers?.[request.params.message] ?? {} }
        })
      }
      await client.connect(
        new StreamableHTTPClientTransport(new URL("http://gateway.test/mcp"), {
          authProvider: { token: async () => secret },
          fetch: (input, init) => handle(new Request(input, init))
        })
      )
      return client
    }),
    (client) => Effect.promise(() => client.close())
  )

describe("relaying an upstream server's input requests", () => {
  it.effect("forwards the form to a modern client and finishes the call with its answer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handle, store, secret, upstream, tool } = yield* setup("allow")
        const asked: Array<string> = []
        const client = yield* mcpClient(handle, secret, {
          elicitation: true,
          answers: { "Your name?": { name: "Ada" } },
          asked
        })

        const result = yield* Effect.promise(() => client.callTool({ name: tool, arguments: { who: "w" } }))

        expect(textOf(result)).toContain("hello Ada, from w (asked-for-w)")
        expect(asked).toEqual(["Your name?"])
        expect(upstream.runs).toEqual([{ who: "w" }, { who: "w" }])
        expect((yield* store.listAudit(defaultTenantId, {})).map((record) => [record.tool, record.outcome])).toEqual([
          ["greet", "succeeded"]
        ])
      })
    ).pipe(Effect.provide(testServices))
  )

  it.effect("asks for approval once across the rounds of an approval-gated call", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handle, store, secret, upstream, tool } = yield* setup("require_approval")
        const asked: Array<string> = []
        const client = yield* mcpClient(handle, secret, {
          elicitation: true,
          answers: { "Your name?": { name: "Ada" } },
          asked
        })

        const result = yield* Effect.promise(() => client.callTool({ name: tool, arguments: { who: "w" } }))

        expect(textOf(result)).toContain("hello Ada")
        expect(asked).toEqual([expect.stringContaining("Approve org___greeter___default.greet?"), "Your name?"])
        expect(upstream.runs).toEqual([{ who: "w" }, { who: "w" }])
        const audit = yield* store.listAudit(defaultTenantId, {})
        expect(audit.filter((record) => record.outcome === "succeeded").map((record) => record.approval)).toEqual([
          "approved"
        ])
        expect(yield* store.listApprovals(defaultTenantId)).toMatchObject([{ status: "approved" }])
      })
    ).pipe(Effect.provide(testServices))
  )

  it.effect("refuses a request state that was altered or minted for other arguments", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handle, secret, upstream, tool } = yield* setup("allow")
        const client = yield* mcpClient(handle, secret, { elicitation: true })
        const answer = { "upstream/name": { action: "accept", content: { name: "Mallory" } } }

        const round = Schema.decodeUnknownSync(RoundResult)(
          yield* Effect.promise(() =>
            client.callTool({ name: tool, arguments: { who: "w" } }, { allowInputRequired: true })
          )
        )
        expect(Object.keys(round.inputRequests)).toEqual(["upstream/name"])
        const tampered = `${round.requestState.slice(0, -4)}AAAA`
        const attempts = [
          { arguments: { who: "w" }, requestState: tampered },
          { arguments: { who: "someone else" }, requestState: round.requestState },
          { arguments: { who: "w" }, requestState: "asked-for-w" }
        ]
        for (const attempt of attempts) {
          const retry = {
            name: tool,
            arguments: attempt.arguments,
            inputResponses: answer,
            requestState: attempt.requestState
          }
          const refused = yield* Effect.promise(() => client.callTool(retry, { allowInputRequired: true }))
          expect(Schema.decodeUnknownSync(ToolText)(refused).isError).toBe(true)
          expect(textOf(Schema.decodeUnknownSync(ToolText)(refused))).toContain(
            "Invalid requestState: it does not belong to this call"
          )
        }
        expect(upstream.runs).toEqual([{ who: "w" }])
      })
    ).pipe(Effect.provide(testServices))
  )

  it.effect("tells a caller that cannot answer forms what the tool needs instead", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handle, secret, upstream, tool } = yield* setup("allow")
        const fallback = "Only an MCP client that supports elicitation (protocol 2026-07-28) can answer it"

        const formless = yield* mcpClient(handle, secret, { elicitation: false })
        const overMcp = Schema.decodeUnknownSync(ToolText)(
          yield* Effect.promise(() => formless.callTool({ name: tool, arguments: { who: "w" } }))
        )
        expect(overMcp.isError).toBe(true)
        expect(textOf(overMcp)).toContain(fallback)
        expect(upstream.runs).toEqual([{ who: "w" }])
      })
    ).pipe(Effect.provide(testServices))
  )

  it.effect("hands an HTTP caller the question, and finishes the same call with the answer", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { upstream, execute } = yield* setup("allow")

        const asked = yield* execute({ who: "w" })
        expect(asked.status).toBe(200)
        expect(asked.body).toMatchObject({
          status: "input-required",
          inputRequests: { name: { params: { message: "Your name?" } } }
        })
        const requestState = String(asked.body["requestState"])
        const inputResponses = { name: { action: "accept", content: { name: "Ada" } } }

        const other = yield* execute({ who: "someone else" }, { inputResponses, requestState })
        expect(other.body).toMatchObject({ status: "invalid", error: { field: "requestState" } })

        const answered = yield* execute({ who: "w" }, { inputResponses, requestState })
        expect(answered.body["status"]).toBe("succeeded")
        expect(JSON.stringify(answered.body["result"])).toContain("hello Ada, from w")
        expect(upstream.runs).toEqual([{ who: "w" }, { who: "w" }])
      })
    ).pipe(Effect.provide(testServices))
  )

  it.effect("hands the question of a call approved in the dashboard to its caller, whose answer finishes it once", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { store, upstream, execute, approvals } = yield* setup("require_approval")
        const frozen = yield* execute({ who: "w" })
        expect(frozen.body["status"]).toBe("pending")
        const id = String(frozen.body["approvalId"])

        const approved = yield* approvals(`${id}/approve`, { dashboard: true, body: { arguments: { who: "edited" } } })
        expect(approved.status).toBe(200)

        const read = yield* approvals(id, { dashboard: false })
        expect(read.body).toMatchObject({
          status: "approved",
          error: null,
          question: { inputRequests: { name: { params: { message: "Your name?" } } } }
        })
        const collected = yield* execute({ who: "w" })
        expect(collected.body).toMatchObject({ status: "input-required" })

        const answer = {
          inputResponses: { name: { action: "accept", content: { name: "Ada" } } },
          requestState: String(collected.body["requestState"])
        }
        const answered = yield* execute({ who: "w" }, answer)
        expect(answered.body["status"]).toBe("succeeded")
        expect(JSON.stringify(answered.body["result"])).toContain("hello Ada, from edited")

        const finished = yield* approvals(id, { dashboard: false })
        expect(finished.body).toMatchObject({ status: "approved", question: null, result: answered.body["result"] })

        const again = yield* execute({ who: "w" }, answer)
        expect(again.body).toMatchObject({ status: "invalid", error: { field: "requestState" } })
        expect(upstream.runs).toEqual([{ who: "edited" }, { who: "edited" }])
        const audit = yield* store.listAudit(defaultTenantId, {})
        expect(audit.filter((record) => record.outcome === "succeeded").map((record) => record.approval)).toEqual([
          "approved"
        ])
      })
    ).pipe(Effect.provide(testServices))
  )

  it.effect("puts the question of an approved call to a client that polls it as a task", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { handle, secret, upstream, approvals, tool } = yield* setup("require_approval")
        const send = rawMcp(handle, secret, {
          elicitation: { form: {} },
          extensions: { "io.modelcontextprotocol/tasks": {} }
        })
        const resultOf = (reply: typeof JsonBody.Type) => Schema.decodeUnknownSync(JsonBody)(reply["result"])
        const taskId = String(resultOf(yield* send("tools/call", { name: tool, arguments: { who: "w" } }))["taskId"])
        yield* approvals(`${taskId}/approve`, { dashboard: true, body: {} })

        const asking = resultOf(yield* send("tasks/get", { taskId }))
        expect(asking["status"]).toBe("input_required")
        const [key = ""] = Object.keys(Schema.decodeUnknownSync(JsonBody)(asking["inputRequests"]))
        expect(asking["inputRequests"]).toMatchObject({ [key]: { params: { message: "Your name?" } } })

        yield* send("tasks/update", {
          taskId,
          inputResponses: { [key]: { action: "accept", content: { name: "Ada" } } }
        })

        const done = resultOf(yield* send("tasks/get", { taskId }))
        expect(done["status"]).toBe("completed")
        expect(JSON.stringify(done["result"])).toContain("hello Ada, from w")
        expect(upstream.runs).toHaveLength(2)
      })
    ).pipe(Effect.provide(testServices))
  )
})
