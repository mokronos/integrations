import { describe, expect, it } from "@effect/vitest"
import path from "node:path"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { whenPresent } from "@integragents/contracts"
import {
  AuthTemplateSlug,
  BlobStore,
  CatalogStore,
  defaultUrlPolicy,
  Egress,
  Integrations
} from "@integragents/integrations"
import type { HostToolInvocation } from "@integragents/integrations"
import {
  aliasForConnection,
  approveApproval,
  ConnectionName,
  coreInvokeDependencies,
  defaultTenantId,
  gatewayCoreLayer,
  GatewayStoreService,
  IntegrationSlug,
  invokeAsProfile,
  libsqlLayer,
  newProfileId,
  registerHostIntegration,
  ToolName,
  unattributedOrigin
} from "../src/index.ts"
import type { ApprovalDecided, GatewayCoreOptions } from "../src/index.ts"
import { openDatabase, temporaryDirectory, testEncryption, testServices } from "./fixtures.ts"

type Json = typeof import("effect").Schema.Json.Type

const sandbox = IntegrationSlug.make("sandbox")
const runCommand = ToolName.make("run_command")
const connection = { owner: "org" as const, integration: sandbox, name: ConnectionName.make("default") }

const coreIn = (
  directory: string,
  options: Pick<GatewayCoreOptions, "hostTools" | "onApprovalDecided" | "reviewer" | "build">
) =>
  gatewayCoreLayer({
    encryption: testEncryption,
    blobs: BlobStore.sqlLayer,
    maintenance: false,
    ...options
  }).pipe(
    Layer.provideMerge(
      Layer.mergeAll(libsqlLayer(path.join(directory, "gateway.sqlite")), Egress.layer(defaultUrlPolicy))
    )
  )

/** The gateway core as an embedding host opens it: its own database, its executor, its hooks. */
const embedded = (options: Pick<GatewayCoreOptions, "hostTools" | "onApprovalDecided" | "reviewer">) =>
  Layer.unwrap(Effect.map(temporaryDirectory("gateway-core-"), (directory) => coreIn(directory, options))).pipe(
    Layer.provideMerge(testServices)
  )

describe("an embedding host", () => {
  it.effect("runs its own tool behind an approval and hears when the approval was decided", () => {
    const seen: Array<HostToolInvocation> = []
    const decided: Array<ApprovalDecided> = []
    return Effect.gen(function* () {
      const store = yield* GatewayStoreService
      const integrations = yield* Integrations
      yield* registerHostIntegration({
        store,
        integrations,
        definition: {
          slug: sandbox,
          name: "Sandbox",
          tools: [{ name: runCommand, description: "Run a shell command" }]
        }
      })
      const profile = yield* store.createProfile({
        id: yield* newProfileId,
        tenantId: defaultTenantId,
        name: "vm-agent",
        capabilities: [],
        tools: [{ connection, tool: runCommand, decision: "require_approval" }]
      })

      const pending = yield* invokeAsProfile(
        { store, integrations },
        {
          profile,
          origin: unattributedOrigin,
          alias: aliasForConnection(connection),
          tool: runCommand,
          arguments: { command: "uptime" }
        }
      )
      if (pending.status !== "pending") return yield* Effect.die(`expected pending, got ${pending.status}`)
      yield* approveApproval(
        { store, integrations, retentionDays: 30 },
        { tenantId: defaultTenantId, id: pending.approvalId, decidedBy: "ann" }
      )

      expect(seen.map((call) => call.arguments)).toEqual([{ command: "uptime" }])
      expect(decided.map((event) => [event.approvalId, event.status, event.outcome])).toEqual([
        [pending.approvalId, "approved", { status: "succeeded", result: "up 3 days" }]
      ])
    }).pipe(
      Effect.provide(
        embedded({
          hostTools: {
            execute: (invocation) =>
              Effect.sync((): Json => {
                seen.push(invocation)
                return "up 3 days"
              })
          },
          onApprovalDecided: (event) =>
            Effect.sync(() => {
              decided.push(event)
            })
        })
      )
    )
  })

  it.effect("has the reviewer it gave the core layer judge the calls it makes", () => {
    const seen: Array<HostToolInvocation> = []
    return Effect.gen(function* () {
      const store = yield* GatewayStoreService
      const integrations = yield* Integrations
      yield* registerHostIntegration({
        store,
        integrations,
        definition: {
          slug: sandbox,
          name: "Sandbox",
          tools: [{ name: runCommand, description: "Run a shell command" }]
        }
      })
      const profile = yield* store.createProfile({
        id: yield* newProfileId,
        tenantId: defaultTenantId,
        name: "vm-agent",
        capabilities: [],
        tools: [{ connection, tool: runCommand, decision: "require_approval" }]
      })

      const outcome = yield* invokeAsProfile(yield* coreInvokeDependencies(), {
        profile,
        origin: unattributedOrigin,
        alias: aliasForConnection(connection),
        tool: runCommand,
        arguments: { command: "shutdown now" }
      })

      expect(outcome.status === "denied" ? outcome.reason : outcome.status).toContain("reviewer:guard")
      expect(seen).toEqual([])
    }).pipe(
      Effect.provide(
        embedded({
          hostTools: {
            execute: (invocation) =>
              Effect.sync((): Json => {
                seen.push(invocation)
                return null
              })
          },
          reviewer: { name: "guard", review: () => Effect.succeed({ verdict: "deny", reason: "no shutdowns" }) }
        })
      )
    )
  })
})

describe("starting on a database that holds OpenAPI tools", () => {
  const sourceOf = (slug: string) => `https://${slug}.example.com/openapi.json`

  const specOf = (slug: string) =>
    JSON.stringify({
      openapi: "3.0.3",
      info: { title: slug, version: "1" },
      servers: [{ url: `https://${slug}.example.com` }],
      paths: { "/items": { get: { operationId: `list_${slug}`, responses: { "200": { description: "ok" } } } } }
    })

  const connect = Effect.fnUntraced(function* (slug: string) {
    const integrations = yield* Integrations
    yield* (yield* CatalogStore).putSpecDocument(sourceOf(slug), specOf(slug))
    yield* integrations.addOpenApi({ spec: sourceOf(slug), slug: IntegrationSlug.make(slug) })
    yield* integrations.createConnection({
      owner: "org",
      integration: IntegrationSlug.make(slug),
      name: ConnectionName.make("default"),
      template: AuthTemplateSlug.make("none")
    })
  })

  /** Logs every tool row written from here on, by whichever gateway opens the database. */
  const watchToolWrites = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql.unsafe("CREATE TABLE written (integration TEXT NOT NULL)")
    yield* sql.unsafe(
      "CREATE TRIGGER tool_written AFTER INSERT ON tool BEGIN INSERT INTO written VALUES (new.integration); END"
    )
  })

  const takeToolWrites = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const rows = yield* sql.unsafe<{ integration: string }>("SELECT integration FROM written ORDER BY integration")
    yield* sql.unsafe("DELETE FROM written")
    return rows.map((row) => row.integration)
  })

  const writesOnStart = (directory: string, build: string | undefined) =>
    takeToolWrites.pipe(Effect.provide(coreIn(directory, whenPresent("build", build))))

  it.effect("compiles them again only when another build, or one that has no id, wrote them", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory("gateway-start-")
      yield* Effect.andThen(connect("alpha"), watchToolWrites).pipe(Effect.provide(coreIn(directory, { build: "one" })))

      const starts: Array<readonly [string | undefined, ReadonlyArray<string>]> = []
      for (const build of ["one", "two", "two", "one", undefined, undefined, "one", "one"]) {
        starts.push([build, yield* writesOnStart(directory, build)])
      }

      expect(starts).toEqual([
        ["one", []],
        ["two", ["alpha"]],
        ["two", []],
        ["one", ["alpha"]],
        [undefined, ["alpha"]],
        [undefined, ["alpha"]],
        ["one", ["alpha"]],
        ["one", []]
      ])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("tries a specification that did not compile again on every start, and only that one", () =>
    Effect.gen(function* () {
      const directory = yield* temporaryDirectory("gateway-start-")
      const storeSpec = (slug: string, content: string) =>
        Effect.flatMap(openDatabase(directory), (sql) =>
          sql.unsafe("UPDATE spec_document SET content = ? WHERE source = ?", [content, sourceOf(slug)])
        ).pipe(Effect.scoped)
      yield* Effect.all([connect("alpha"), connect("broken"), connect("omega"), watchToolWrites]).pipe(
        Effect.provide(coreIn(directory, { build: "one" }))
      )
      yield* storeSpec("broken", "{ not a specification")

      expect(yield* writesOnStart(directory, "two")).toEqual(["alpha", "omega"])
      expect(yield* writesOnStart(directory, "two")).toEqual([])
      yield* storeSpec("broken", specOf("broken"))
      expect(yield* writesOnStart(directory, "two")).toEqual(["broken"])
      expect(yield* writesOnStart(directory, "two")).toEqual([])
    }).pipe(Effect.provide(testServices))
  )
})
