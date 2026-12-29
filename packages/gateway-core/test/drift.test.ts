import { describe, expect, it, vi } from "@effect/vitest"
import { Clock, Context, Effect, Layer } from "effect"
import { TestClock } from "effect/testing"
import { PositiveInt, ToolAddress, whenPresent } from "@integragents/contracts"
import type { Tool } from "@integragents/contracts"
import {
  Alias,
  ConnectionName,
  defaultTenantId,
  diffSnapshots,
  generateLoginHandoff,
  IntegrationSlug,
  newAuditId,
  newProfileId,
  refreshIntegrationSnapshot,
  runMaintenance,
  sqlOAuthSessionStore,
  ToolName,
  unattributedOrigin
} from "../src/index.ts"
import type { ConnectionRef, GatewayStore, ToolCatalogReader, ToolSnapshot } from "../src/index.ts"
import { BlobStore } from "@integragents/integrations"
import { freezeCall, gatewayStore, openDatabase, storeOn, temporaryDirectory, testServices } from "./fixtures.ts"

const store = gatewayStore("gateway-drift-")

const maintain = (gateway: GatewayStore) =>
  Layer.build(BlobStore.temporaryLayer).pipe(
    Effect.flatMap((context) => runMaintenance(gateway, Context.get(context, BlobStore)))
  )

const snapshot = (tool: string, fingerprint: string | null): ToolSnapshot => ({
  integration: IntegrationSlug.make("tickets"),
  connection: ConnectionName.make("default"),
  tool: ToolName.make(tool),
  fingerprint,
  syncedAt: new Date()
})

const integrationsWithTools = (
  tools: ReadonlyArray<{ name: string; input: Tool["inputSchema"] }>
): ToolCatalogReader => ({
  listTools: () =>
    Effect.succeed(
      tools.map((tool) => ({
        address: ToolAddress.make(`tools.tickets.org.default.${tool.name}`),
        name: ToolName.make(tool.name),
        description: "",
        integration: IntegrationSlug.make("tickets"),
        owner: "org",
        connection: ConnectionName.make("default"),
        defaultDecision: "require_approval",
        readOnly: false,
        destructive: true,
        idempotent: false,
        openWorld: true,
        ...whenPresent("inputSchema", tool.input)
      }))
    )
})

describe("catalog drift", () => {
  it("reports a rename as one removal and one addition", () => {
    const entries = diffSnapshots([snapshot("send_email", "a")], [snapshot("sendEmail", "a")])

    expect(entries.map((entry) => `${entry.kind} ${entry.tool}`).sort()).toEqual([
      "added sendEmail",
      "removed send_email"
    ])
  })

  it("does not call a tool changed when nothing was kept to compare it with", () => {
    expect(diffSnapshots([snapshot("create", null)], [snapshot("create", "a")])).toEqual([])
  })

  it.effect("reports a tool whose schema, or a definition it refers to, was reshaped", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const ticket = (id: string) => ({
        $ref: "#/$defs/Ticket",
        $defs: { Ticket: { properties: { id: { type: id } } } }
      })
      const refresh = (create: Tool["inputSchema"], update: Tool["inputSchema"]) =>
        refreshIntegrationSnapshot(
          {
            store: gateway,
            integrations: integrationsWithTools([
              { name: "create", input: create },
              { name: "update", input: update },
              { name: "delete", input: { type: "object" } }
            ])
          },
          "tickets",
          defaultTenantId
        )
      yield* refresh({ type: "object" }, ticket("string"))
      expect((yield* refresh({ type: "object" }, ticket("string"))).entries).toEqual([])

      const { entries } = yield* refresh({ type: "string" }, ticket("number"))
      expect(entries.map(({ kind, tool }) => `${kind} ${tool}`)).toEqual(["changed create", "changed update"])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("surfaces new tools", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const first = yield* refreshIntegrationSnapshot(
        { store: gateway, integrations: integrationsWithTools([{ name: "create", input: null }]) },
        "tickets",
        defaultTenantId
      )
      expect(first.baseline).toBe(true)
      expect(first.entries).toEqual([])

      const second = yield* refreshIntegrationSnapshot(
        {
          store: gateway,
          integrations: integrationsWithTools([
            { name: "create", input: null },
            { name: "deleteEverything", input: null }
          ])
        },
        "tickets",
        defaultTenantId
      )

      expect(second.entries).toEqual([
        {
          kind: "added",
          integration: IntegrationSlug.make("tickets"),
          connection: ConnectionName.make("default"),
          tool: ToolName.make("deleteEverything")
        }
      ])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("does not report the same removal on every later refresh", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const refresh = (tools: ReadonlyArray<{ name: string; input: Tool["inputSchema"] }>) =>
        refreshIntegrationSnapshot(
          { store: gateway, integrations: integrationsWithTools(tools) },
          "tickets",
          defaultTenantId
        )
      yield* refresh([
        { name: "create", input: null },
        { name: "legacy", input: null }
      ])

      const removal = yield* refresh([{ name: "create", input: null }])
      const afterwards = yield* refresh([{ name: "create", input: null }])

      expect(removal.entries.map((entry) => entry.kind)).toEqual(["removed"])
      expect(afterwards.entries).toEqual([])
    }).pipe(Effect.provide(testServices))
  )
})

describe("gateway maintenance", () => {
  const connection: ConnectionRef = {
    owner: "org",
    integration: IntegrationSlug.make("tickets"),
    name: ConnectionName.make("default")
  }

  it.effect("expires an approval once its window passes, not before", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const profile = yield* gateway.createProfile({
        id: yield* newProfileId,
        tenantId: defaultTenantId,
        name: "sales",
        capabilities: ["provision_connections"],
        tools: []
      })
      const frozen = yield* freezeCall(gateway, profile.id, {
        expiresAt: new Date((yield* Clock.currentTimeMillis) + 60_000)
      })

      expect((yield* maintain(gateway)).expiredApprovals).toBe(0)
      expect((yield* gateway.getApproval(defaultTenantId, frozen.id))?.status).toBe("pending")

      yield* TestClock.adjust("2 minutes")

      expect((yield* maintain(gateway)).expiredApprovals).toBe(1)
      expect((yield* gateway.getApproval(defaultTenantId, frozen.id))?.status).toBe("expired")
    }).pipe(Effect.provide(testServices))
  )

  it.effect.each<{ readonly when: string; readonly run: (gateway: GatewayStore) => Effect.Effect<object, Error> }>([
    { when: "expiring them", run: (gateway) => gateway.expireApprovals(new Date()) },
    { when: "listing them", run: (gateway) => gateway.listApprovals(defaultTenantId, "pending") }
  ])("reads only the approvals still waiting when $when, not all there ever were", ({ run }) =>
    Effect.gen(function* () {
      const sql = yield* Effect.flatMap(temporaryDirectory("gateway-drift-"), openDatabase)
      const gateway = yield* storeOn(sql)
      const statements = vi.spyOn(sql, "unsafe")

      yield* run(gateway)

      const [query = "", args = []] = statements.mock.calls[0] ?? []
      expect(yield* sql.unsafe(`EXPLAIN QUERY PLAN ${query}`, args)).toEqual([
        expect.objectContaining({ detail: expect.stringContaining("gateway_pending_approval_waiting") })
      ])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("ages out audit arguments while keeping the record", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      yield* gateway.recordAudit({
        tenantId: defaultTenantId,
        id: yield* newAuditId,
        profileId: null,
        caller: unattributedOrigin.caller,
        authorizedBySubjectId: null,
        alias: Alias.make("tickets"),
        tool: ToolName.make("create"),
        connection,
        decision: "allow",
        outcome: "succeeded",
        message: null,
        arguments: { value: { body: "PII" }, expiresAt: new Date((yield* Clock.currentTimeMillis) - 1_000) }
      })

      const result = yield* maintain(gateway)

      expect(result.expiredAuditArguments).toBe(1)
      expect(yield* gateway.listAudit(defaultTenantId, { limit: PositiveInt.make(10) })).toHaveLength(1)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("deletes abandoned identity and terminal login flows", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const handoff = yield* generateLoginHandoff
      const state = yield* generateLoginHandoff
      const expiredAt = new Date((yield* Clock.currentTimeMillis) - 1_000)
      yield* gateway.createLoginHandoff({ requestHash: handoff.hash, expiresAt: expiredAt })
      yield* gateway.createIdentityOAuthState({
        stateHash: state.hash,
        provider: "google",
        handoffHash: handoff.hash,
        returnPath: null,
        expiresAt: expiredAt
      })

      expect((yield* maintain(gateway)).expiredIdentityFlows).toBe(2)
      expect(yield* gateway.getLoginHandoff(handoff.hash)).toBeUndefined()
      expect(yield* gateway.consumeIdentityOAuthState(state.hash)).toBeUndefined()
    }).pipe(Effect.provide(testServices))
  )

  it.effect("deletes the sign-ins to a service that nobody can finish or ask about any more", () =>
    Effect.gen(function* () {
      const sql = yield* openDatabase(yield* temporaryDirectory("gateway-drift-"))
      const gateway = yield* storeOn(sql)
      const signIns = sqlOAuthSessionStore(sql)
      const begin = (id: string) =>
        Effect.andThen(
          signIns.put({
            id,
            integration: "tickets",
            connection: "default",
            request: {
              integration: "tickets",
              connection: "default",
              authMethod: { id: "oauth2", label: "OAuth", kind: "oauth", template: "oauth2" }
            },
            state: { status: "pending", authorizationUrl: "https://accounts.example/authorize" }
          }),
          signIns.putState(`state-${id}`, id)
        )
      yield* begin("abandoned")
      yield* TestClock.adjust("25 hours")
      yield* begin("recent")

      expect((yield* maintain(gateway)).expiredOAuthState).toBe(2)
      expect(yield* sql`SELECT id FROM gateway_oauth_session`).toEqual([{ id: "recent" }])
      expect(yield* sql`SELECT session_id FROM gateway_oauth_state`).toEqual([{ session_id: "recent" }])
    }).pipe(Effect.provide(testServices))
  )
})
