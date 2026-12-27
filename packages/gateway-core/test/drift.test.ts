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
  newApprovalId,
  newAuditId,
  newProfileId,
  refreshIntegrationSnapshot,
  runMaintenance,
  ToolName
} from "../src/index.ts"
import type { ConnectionRef, GatewayStore, ToolCatalogReader, ToolSnapshot } from "../src/index.ts"
import { BlobStore } from "@integragents/integrations"
import { gatewayStore, openDatabase, storeOn, temporaryDirectory, testServices } from "./fixtures.ts"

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

  it.effect("surfaces new tools, which profiles otherwise leave invisible", () =>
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
  const noCaller = {
    apiKeyId: null,
    oauthGrantId: null,
    oauthApplicationId: null,
    credentialName: null,
    agent: null
  }

  const connection: ConnectionRef = {
    owner: "org",
    integration: IntegrationSlug.make("tickets"),
    name: ConnectionName.make("default")
  }

  it.effect("turns an undecided approval into an expired one", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      const profile = yield* gateway.createProfile({
        id: yield* newProfileId,
        tenantId: defaultTenantId,
        name: "sales",
        capabilities: ["provision_connections"],
        tools: []
      })
      const freeze = (tool: string, expiresAt: Date) =>
        Effect.flatMap(newApprovalId, (id) =>
          gateway.createApproval({
            id,
            tenantId: defaultTenantId,
            profileId: profile.id,
            caller: noCaller,
            alias: Alias.make("tickets"),
            tool: ToolName.make(tool),
            arguments: {},
            groupWindowMinutes: 0,
            expiresAt
          })
        )
      const stale = yield* freeze("create", new Date((yield* Clock.currentTimeMillis) - 1_000))
      const fresh = yield* freeze("close", new Date((yield* Clock.currentTimeMillis) + 60_000))

      const result = yield* maintain(gateway)

      expect(result.expiredApprovals).toBe(1)
      expect((yield* gateway.getApproval(defaultTenantId, stale.id))?.status).toBe("expired")
      expect((yield* gateway.getApproval(defaultTenantId, fresh.id))?.status).toBe("pending")
    }).pipe(Effect.provide(testServices))
  )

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
      const frozen = yield* gateway.createApproval({
        id: yield* newApprovalId,
        tenantId: defaultTenantId,
        profileId: profile.id,
        caller: noCaller,
        alias: Alias.make("tickets"),
        tool: ToolName.make("create"),
        arguments: {},
        groupWindowMinutes: 0,
        expiresAt: new Date((yield* Clock.currentTimeMillis) + 60_000)
      })

      expect((yield* maintain(gateway)).expiredApprovals).toBe(0)
      expect((yield* gateway.getApproval(defaultTenantId, frozen.id))?.status).toBe("pending")

      yield* TestClock.adjust("2 minutes")

      expect((yield* maintain(gateway)).expiredApprovals).toBe(1)
      expect((yield* gateway.getApproval(defaultTenantId, frozen.id))?.status).toBe("expired")
    }).pipe(Effect.provide(testServices))
  )

  it.effect("looks for approvals to expire among the uncollected ones, not all there ever were", () =>
    Effect.gen(function* () {
      const sql = yield* Effect.flatMap(temporaryDirectory("gateway-drift-"), openDatabase)
      const gateway = yield* storeOn(sql)
      const statements = vi.spyOn(sql, "unsafe")

      yield* gateway.expireApprovals(new Date())

      const [query = "", args = []] = statements.mock.calls[0] ?? []
      expect(yield* sql.unsafe(`EXPLAIN QUERY PLAN ${query}`, args)).toEqual([
        expect.objectContaining({ detail: expect.stringContaining("gateway_pending_approval_retry") })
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
        caller: noCaller,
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

  it.effect("is safe to run when there is nothing to do", () =>
    Effect.gen(function* () {
      const gateway = yield* store
      expect(yield* maintain(gateway)).toEqual({
        expiredApprovals: 0,
        interruptedApprovals: 0,
        interruptedInvocations: 0,
        expiredInvocationKeys: 0,
        expiredAuditArguments: 0,
        deletedSessions: 0,
        expiredIdentityFlows: 0,
        expiredOAuthState: 0,
        expiredBlobs: 0,
        expiredAppSessions: 0
      })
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
})
