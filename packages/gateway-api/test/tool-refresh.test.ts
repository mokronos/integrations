import { describe, expect, it } from "@effect/vitest"
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import { Clock, Context, Effect, Fiber, Layer, Schedule, Schema } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import { AuthTemplateSlug, BlobStore, Egress, httpsOnlyUrlPolicy, Integrations } from "@integragents/integrations"
import type { Connect } from "@integragents/integrations"
import { gatewayCoreLayer, GatewayEvents, GatewayStoreService, OAuthFlowSessions } from "@integragents/gateway-core"
import { openDatabase, temporaryDirectory, testEncryption, testServices } from "./fixtures.ts"
import { ConnectionName, createGatewayHandler, defaultTenantId, IntegrationSlug, ToolName } from "./gateway.ts"
import { profileWithKey, rawMcp } from "./http-support.ts"

const notes = {
  owner: "org" as const,
  integration: IntegrationSlug.make("notes"),
  name: ConnectionName.make("default")
}

const until = (condition: () => boolean) =>
  Effect.sync(condition).pipe(
    Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("2 millis") }),
    Effect.timeout("5 seconds"),
    TestClock.withLive
  )

const Listed = Schema.Struct({
  result: Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) })
})

/** A gateway on the test's clock whose agent holds every tool of one MCP server, which lists what `served` names. */
const gateway = Effect.fnUntraced(function* () {
  const served = { tools: ["read_note", "save_note"], slow: false, listings: 0 }
  const clock = yield* Clock.Clock
  const server = createMcpHandler(() => {
    const mcp = new McpServer({ name: "notes", version: "1" })
    for (const name of served.tools) {
      mcp.registerTool(name, { annotations: { readOnlyHint: name.startsWith("read") } }, async () => ({
        content: [{ type: "text", text: `${name} ran` }]
      }))
    }
    return mcp
  })
  const connect: Connect = async (url, init) => {
    if (new Headers(init.headers).get("mcp-method") === "tools/list") {
      served.listings++
      if (served.slow) {
        await Effect.runPromise(Effect.sleep("5 seconds").pipe(Effect.provideService(Clock.Clock, clock)))
      }
    }
    return server.fetch(new Request(url, init))
  }
  const sql = yield* openDatabase(yield* temporaryDirectory("gateway-refresh-"))
  const egress = Egress.layer(httpsOnlyUrlPolicy, connect)
  const services = yield* Layer.build(
    gatewayCoreLayer({ encryption: testEncryption, blobs: BlobStore.sqlLayer }).pipe(
      Layer.provide(Layer.merge(egress, Layer.succeed(SqlClient.SqlClient, sql)))
    )
  )
  const store = Context.get(services, GatewayStoreService)
  const integrations = Context.get(services, Integrations)
  yield* integrations.addMcp({
    endpoint: "https://notes.test/mcp",
    name: "Notes",
    slug: notes.integration,
    probe: {
      connected: true,
      requiresAuthentication: false,
      requiresOAuth: false,
      supportsDynamicRegistration: false,
      scopes: [],
      name: "Notes",
      slug: "notes",
      era: "modern",
      serverName: "Notes",
      instructions: null
    }
  })
  yield* integrations.createConnection({ ...notes, template: AuthTemplateSlug.make("none") })
  const { profile, key } = yield* profileWithKey(store, "assistant", [
    { connection: notes, tool: ToolName.make("read_note"), decision: "allow" },
    { connection: notes, tool: ToolName.make("save_note"), decision: "require_approval" }
  ])
  yield* store.updateProfileSettings(defaultTenantId, profile.id, { ...profile, includeNewTools: true })
  const { handle } = createGatewayHandler({
    store,
    integrationServices: services,
    oauth: Context.get(services, OAuthFlowSessions),
    events: Context.get(services, GatewayEvents),
    httpClient: egress,
    retentionDays: 30,
    telemetry: Layer.succeed(Clock.Clock, clock)
  })
  const mcp = rawMcp(handle, key.secret, {})
  const list = Effect.map(mcp("tools/list", {}), (answer) =>
    Schema.decodeUnknownSync(Listed)(answer)
      .result.tools.map(({ name }) => name)
      .filter((name) => name.startsWith("notes__"))
  )
  return { served, list, mcp, store, profile }
})

describe("an agent's tool list", () => {
  it.effect("follows a service that renames its tools, and says what replaced one still called by its old name", () =>
    Effect.gen(function* () {
      const { served, list, mcp, store, profile } = yield* gateway()
      expect(yield* list).toEqual(["notes__read_note", "notes__save_note"])

      served.tools = ["read_note", "create_note"]
      yield* TestClock.adjust("11 minutes")

      expect((yield* list).toSorted()).toEqual(["notes__create_note", "notes__read_note"])
      const created = (yield* store.listProfileTools(profile.id)).find(({ tool }) => tool === "create_note")
      expect(created?.decision).toBe("require_approval")
      expect(JSON.stringify(yield* mcp("tools/call", { name: "notes__save_note", arguments: {} }))).toContain(
        "create_note"
      )
      expect(yield* store.listApprovals(defaultTenantId)).toEqual([])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("asks no server for its tools while no agent wants them", () =>
    Effect.gen(function* () {
      const { served, list } = yield* gateway()
      yield* list
      const before = served.listings
      yield* TestClock.adjust("3 hours")
      expect(served.listings).toBe(before)
      yield* list
      yield* list
      expect(served.listings).toBe(before + 1)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("answers with the tools it knows after 3 seconds when a server is slow to list them", () =>
    Effect.gen(function* () {
      const { served, list } = yield* gateway()
      const before = served.listings
      Object.assign(served, { tools: ["read_note"], slow: true })
      yield* TestClock.adjust("11 minutes")

      const waiting = yield* Effect.forkChild(list)
      yield* until(() => served.listings === before + 1)
      yield* TestClock.adjust("3 seconds")
      expect(yield* Fiber.join(waiting).pipe(Effect.timeout("2 seconds"), TestClock.withLive)).toEqual([
        "notes__read_note",
        "notes__save_note"
      ])

      yield* TestClock.adjust("2 seconds")
      yield* Effect.repeat(list, { until: (tools) => tools.length === 1, schedule: Schedule.spaced("5 millis") }).pipe(
        Effect.timeout("5 seconds"),
        TestClock.withLive
      )
      expect(served.listings).toBe(before + 1)
    }).pipe(Effect.provide(testServices))
  )
})
