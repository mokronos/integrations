import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { boundToolAddress } from "@integragents/gateway-core"
import type { Tool } from "@integragents/contracts"
import { testServices } from "./fixtures.ts"
import { aliasForConnection, ConnectionName, IntegrationSlug, ToolName } from "./gateway.ts"
import type { ConnectionRef } from "./gateway.ts"
import { connection, JsonBody, JsonRows, keyFor, profileWithKey, rawMcp, setup, stubTool } from "./http-support.ts"

const mail = (name: string): ConnectionRef => ({
  owner: "org",
  integration: IntegrationSlug.make("gmail"),
  name: ConnectionName.make(name)
})
const work = mail("work")
const workArchive = mail("work-archive")
const template: ConnectionRef = { owner: "user", integration: connection.integration, name: connection.name }

const nameOf = (on: ConnectionRef, tool: string) => `${aliasForConnection(on)}__${tool}`
const addressOf = (on: ConnectionRef, tool: string) => boundToolAddress(on, ToolName.make(tool))
const allowed = (on: ConnectionRef, tool: string) => ({
  connection: on,
  tool: ToolName.make(tool),
  decision: "allow" as const
})
const catalogued = (on: ConnectionRef, tool: string, more: Partial<Tool> = {}): Tool => ({
  ...stubTool({ address: addressOf(on, tool), name: tool, owner: on.owner === "org" ? "org" : "user:sebastian" }),
  connection: on.name,
  inputSchema: { type: "object", properties: { to: { type: "string" } } },
  ...more
})

type Params = Record<string, typeof Schema.Json.Type>
const message = (method: string, params: Params, id = 1) => ({ jsonrpc: "2.0", id, method, params })

/** A 2025-era request, or a batch of them, answered by the messages of its event stream. */
const legacyMcp =
  (handle: (request: Request) => Promise<Response>, secret: string) => (body: typeof Schema.Json.Type) =>
    Effect.promise(async () => {
      const response = await handle(
        new Request("http://gateway.test/mcp", {
          method: "POST",
          headers: {
            authorization: `Bearer ${secret}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream"
          },
          body: JSON.stringify(body)
        })
      )
      const events = (await response.text()).split("\n").filter((line) => line.startsWith("data: "))
      return Schema.decodeUnknownSync(JsonRows)(events.map((line) => JSON.parse(line.slice(6))))
    })

const toSomeone = { to: "a@b.c" }
const apps = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }

const gateway = Effect.fnUntraced(function* () {
  const catalog = [
    catalogued(work, "send"),
    catalogued(work, "_send__later"),
    catalogued(work, "disabled"),
    catalogued(work, "refresh_view", { meta: { ui: { resourceUri: "ui://mail/view.html", visibility: ["app"] } } }),
    catalogued(work, "by_region", {
      inputSchema: { type: "object", properties: { region: { type: "string", "x-mcp-header": "Region" } } }
    }),
    catalogued(workArchive, "send"),
    catalogued(connection, "send")
  ]
  const served = yield* setup({
    catalog,
    connections: [
      { integration: "gmail", name: "work" },
      { integration: "gmail", name: "work", owner: "org" },
      { integration: "gmail", name: "work-archive", owner: "org" }
    ]
  })
  const { profile, key } = yield* profileWithKey(served.store, "assistant", [
    allowed(work, "send"),
    allowed(work, "_send__later"),
    allowed(work, "refresh_view"),
    allowed(work, "by_region"),
    allowed(work, "vanished"),
    allowed(workArchive, "send"),
    allowed(template, "send")
  ])
  return {
    ...served,
    held: catalog.filter((tool) => tool.name !== "disabled").map((tool) => tool.address),
    profile,
    legacy: legacyMcp(served.handle, key.secret),
    modern: rawMcp(served.handle, key.secret, {}),
    inApp: rawMcp(served.handle, key.secret, apps)
  }
})

describe("what an MCP request reads from the catalog", () => {
  it.effect("is only the tools it is about", () =>
    Effect.gen(function* () {
      const { legacy, modern, catalogReads, held } = yield* gateway()
      const readBy = <A, E, R>(request: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          catalogReads.length = 0
          return Effect.map(request, () => [...catalogReads].sort())
        })
      const call = { name: nameOf(work, "send"), arguments: toSomeone }
      const hello = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "old", version: "1" } }

      expect(yield* readBy(legacy(message("ping", {})))).toEqual([])
      expect(yield* readBy(legacy(message("initialize", hello)))).toEqual([])
      expect(yield* readBy(modern("server/discover", {}))).toEqual([])
      expect(yield* readBy(modern("resources/list", {}))).toEqual([])
      expect(yield* readBy(legacy(message("tools/call", call)))).toEqual([addressOf(work, "send")])
      expect(yield* readBy(modern("tools/call", call))).toEqual([addressOf(work, "send")])
      expect(yield* readBy(modern("tools/list", {}))).toEqual([...held].sort())
    }).pipe(Effect.provide(testServices))
  )
})

describe("calling one of a profile's tools over MCP", () => {
  it.effect("finds the tool wherever its name could be split from the connection's", () =>
    Effect.gen(function* () {
      const { legacy, modern, calls } = yield* gateway()
      for (const [on, tool] of [
        [work, "_send__later"],
        [workArchive, "send"]
      ] as const) {
        const call = { name: nameOf(on, tool), arguments: toSomeone }
        expect(yield* legacy(message("tools/call", call))).toMatchObject([
          { result: { structuredContent: { ok: true } } }
        ])
        expect(yield* modern("tools/call", call)).toMatchObject({ result: { structuredContent: { ok: true } } })
      }
      expect(calls.map(({ address }) => address)).toEqual([
        addressOf(work, "_send__later"),
        addressOf(work, "_send__later"),
        addressOf(workArchive, "send"),
        addressOf(workArchive, "send")
      ])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("knows no tool the credential's own list leaves out", () =>
    Effect.gen(function* () {
      const { legacy, modern, calls } = yield* gateway()
      for (const name of [
        nameOf(work, "unknown"),
        nameOf(work, "disabled"),
        nameOf(work, "refresh_view"),
        nameOf(template, "send"),
        nameOf(work, ""),
        "send"
      ]) {
        const refused = { error: { code: -32602, message: `Tool ${name} not found` } }
        expect(yield* legacy(message("tools/call", { name, arguments: toSomeone }))).toMatchObject([refused])
        expect(yield* modern("tools/call", { name, arguments: toSomeone })).toMatchObject(refused)
      }
      expect(calls).toEqual([])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("runs a delegated tool for a person, an app's own tool for its host, and tries one the catalog lost", () =>
    Effect.gen(function* () {
      const { handle, call, profile, legacy, inApp, calls } = yield* gateway()
      const personal = legacyMcp(handle, yield* keyFor(call, profile.id, "sebastian"))

      yield* personal(message("tools/call", { name: nameOf(template, "send"), arguments: toSomeone }))
      yield* inApp("tools/call", { name: nameOf(work, "refresh_view"), arguments: toSomeone })
      yield* legacy(message("tools/call", { name: nameOf(work, "vanished"), arguments: toSomeone }))

      expect(calls.map(({ address }) => address)).toEqual([
        addressOf(connection, "send"),
        addressOf(work, "refresh_view"),
        addressOf(work, "vanished")
      ])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("holds the call to the headers the tool's schema declares", () =>
    Effect.gen(function* () {
      const { modern, calls } = yield* gateway()
      expect(
        yield* modern("tools/call", { name: nameOf(work, "by_region"), arguments: { region: "eu" } })
      ).toMatchObject({ error: { message: expect.stringContaining("region") } })
      expect(calls).toEqual([])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("answers a batch that calls one tool and lists them all", () =>
    Effect.gen(function* () {
      const { legacy } = yield* gateway()
      const answers = yield* legacy([
        message("tools/call", { name: nameOf(work, "send"), arguments: toSomeone }, 1),
        message("tools/list", {}, 2)
      ])
      const called = answers.find((answer) => answer["id"] === 1)
      const listed = answers.find((answer) => answer["id"] === 2)
      expect(called).toMatchObject({ result: { structuredContent: { ok: true } } })
      const { tools } = Schema.decodeUnknownSync(JsonBody)(listed?.["result"])
      expect(Schema.decodeUnknownSync(JsonRows)(tools).map((tool) => tool["name"])).toEqual(
        expect.arrayContaining([nameOf(work, "send"), nameOf(workArchive, "send")])
      )
    }).pipe(Effect.provide(testServices))
  )
})

it.effect("describes a delegated tool by a person's connection of its own name, not another of the service", () =>
  Effect.gen(function* () {
    const personal: ConnectionRef = { ...connection, name: ConnectionName.make("personal") }
    const { handle, store, call } = yield* setup({
      connections: [
        { integration: "gmail", name: "personal" },
        { integration: "gmail", name: "work" }
      ],
      catalog: [
        catalogued(personal, "send", { description: "The personal server's", readOnly: true }),
        catalogued(connection, "send", { description: "The work server's", readOnly: false })
      ]
    })
    const { profile } = yield* profileWithKey(store, "assistant", [allowed(template, "send")])
    const listed = yield* rawMcp(handle, yield* keyFor(call, profile.id, "sebastian"), {})("tools/list", {})
    const { tools } = Schema.decodeUnknownSync(JsonBody)(listed["result"])

    expect(Schema.decodeUnknownSync(JsonRows)(tools)).toContainEqual(
      expect.objectContaining({
        name: nameOf(template, "send"),
        description: "The work server's",
        annotations: expect.objectContaining({ readOnlyHint: false })
      })
    )
  }).pipe(Effect.provide(testServices))
)
