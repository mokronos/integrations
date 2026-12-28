import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { testServices } from "./fixtures.ts"
import { generateApiKey, newProfileId, TenantId } from "./gateway.ts"
import { JsonBody, connection, setup, profileWithKey, sendEmailOn } from "./http-support.ts"

describe("provisioning surface", () => {
  it.effect("validates a node that addresses a gateway tool", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({
        capabilities: ["provision_connections", "administer_gateway"],
        tools: [{ address: "tools.gmail.user:sebastian.work.sendEmail", name: "sendEmail" }]
      })

      const report = yield* call("POST", "/v1/validate", {
        body: { node: { source: { kind: "gateway", alias: "user__sebastian__gmail__work", tool: "sendEmail" } } }
      })

      expect(report.status).toBe(200)
      expect(report.body["ok"]).toBe(true)
      const checks = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ check: Schema.String })))(
        report.body["findings"]
      ).map((finding) => finding.check)
      expect(checks).toEqual(["structural", "authorization", "catalog"])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("reports an alias this key does not hold", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({ capabilities: ["provision_connections", "administer_gateway"] })

      const report = yield* call("POST", "/v1/validate", {
        body: {
          node: { source: { kind: "gateway", alias: "user__sebastian__gmail__work", tool: "deleteEverything" } }
        }
      })

      expect(report.body["ok"]).toBe(false)
      expect(JSON.stringify(report.body)).toContain("not authorized")
    }).pipe(Effect.provide(testServices))
  )

  it.effect("removes only the connection of exactly the name it was asked for", () =>
    Effect.gen(function* () {
      const { call, removed } = yield* setup({
        capabilities: ["provision_connections", "administer_gateway"],
        connections: [{ integration: "gmail", owner: "org", name: "my-work" }]
      })

      const alike = yield* call("DELETE", "/v1/connections/gmail/mywork?owner=org")
      expect(alike.status).toBe(404)
      expect(alike.body["known"]).toEqual(["my-work"])
      expect(removed).toEqual([])

      const response = yield* call("DELETE", "/v1/connections/gmail/my-work?owner=org")
      expect(response.status).toBe(200)
      expect(response.body["connection"]).toBe("my-work")
      expect(removed).toEqual([{ owner: "org", integration: "gmail", name: "my-work" }])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("removes the connection of the owner it was asked for, not its namesake", () =>
    Effect.gen(function* () {
      const { call, removed } = yield* setup({
        connections: [
          { owner: "org", integration: "gmail", name: "default" },
          { owner: "user:alice", integration: "gmail", name: "default" }
        ]
      })

      const alices = yield* call("DELETE", "/v1/connections/gmail/default?owner=user:alice")
      const shared = yield* call("DELETE", "/v1/connections/gmail/default?owner=org")
      const missing = yield* call("DELETE", "/v1/connections/gmail/default?owner=user:bob")

      expect(alices.body).toMatchObject({ owner: "user:alice", connection: "default" })
      expect(shared.body).toMatchObject({ owner: "org", connection: "default" })
      expect(removed.map(({ owner }) => owner)).toEqual(["user:alice", "org"])
      expect(missing.status).toBe(404)
      expect(missing.body["known"]).toEqual(["default", "default (user:alice)"])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("removes the connection of exactly that name before one spelled like it", () =>
    Effect.gen(function* () {
      const { call, removed } = yield* setup({
        connections: [
          { owner: "org", integration: "gmail", name: "my-work" },
          { owner: "org", integration: "gmail", name: "my_work" },
          { owner: "org", integration: "gmail", name: "mywork" }
        ]
      })

      expect((yield* call("DELETE", "/v1/connections/gmail/mywork?owner=org")).status).toBe(200)
      expect((yield* call("DELETE", "/v1/connections/gmail/MyWork?owner=org")).status).toBe(404)
      expect(removed.map(({ name }) => name)).toEqual(["mywork"])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("removing an integration takes its connections and the profile tools on them", () =>
    Effect.gen(function* () {
      const { call, store, profile, forgotten } = yield* setup({
        capabilities: ["provision_connections", "administer_gateway"],
        connections: [{ integration: "gmail", name: "work" }]
      })

      expect(yield* store.listProfileTools(profile.id)).toHaveLength(1)

      const response = yield* call("DELETE", "/v1/integrations/gmail")

      expect(response.status).toBe(200)
      expect(forgotten).toEqual(["gmail"])
      expect(response.body["connections"]).toEqual(["work"])
      expect(yield* store.listProfileTools(profile.id)).toEqual([])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("renames an integration without moving its slug", () =>
    Effect.gen(function* () {
      const { call, renamed } = yield* setup({
        capabilities: ["provision_connections", "administer_gateway"],
        connections: [{ integration: "statelessserver", name: "default" }]
      })

      const response = yield* call("POST", "/v1/integrations/statelessserver/name", {
        body: { name: "Gmail" }
      })

      expect(response.status).toBe(200)
      expect(response.body["name"]).toBe("Gmail")
      expect(response.body["slug"]).toBe("statelessserver")
      expect(renamed).toEqual([{ slug: "statelessserver", name: "Gmail" }])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("refuses to rename or remove an integration it never installed", () =>
    Effect.gen(function* () {
      const { call, renamed, forgotten } = yield* setup({
        capabilities: ["provision_connections", "administer_gateway"],
        connections: [{ integration: "gmail", name: "work" }]
      })

      expect(
        (yield* call("POST", "/v1/integrations/notion/name", {
          body: { name: "Notion" }
        })).status
      ).toBe(404)
      expect((yield* call("DELETE", "/v1/integrations/notion")).status).toBe(404)
      expect(renamed).toEqual([])
      expect(forgotten).toEqual([])
    }).pipe(Effect.provide(testServices))
  )

  it.effect("says which connections exist when none matches", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({
        capabilities: ["provision_connections", "administer_gateway"],
        connections: [{ owner: "org", integration: "gmail", name: "work" }]
      })

      const response = yield* call("DELETE", "/v1/connections/gmail/personal?owner=org")

      expect(response.status).toBe(404)
      expect(response.body).toMatchObject({ _tag: "NotFound", resource: "connection", known: ["work"] })
    }).pipe(Effect.provide(testServices))
  )

  it.effect("lists a profile's keys by name without their hashes, and revokes one", () =>
    Effect.gen(function* () {
      const { call, profile, key, store } = yield* setup({
        capabilities: ["provision_connections", "administer_gateway"]
      })

      const listed = yield* call("GET", `/v1/profiles/${profile.id}/keys`)
      const keys = Schema.decodeUnknownSync(Schema.Array(JsonBody))(listed.body["keys"])
      expect(keys).toMatchObject([{ id: key.id, profileId: profile.id, name: "Claude Desktop" }])
      expect(JSON.stringify(keys)).not.toContain(key.hash)

      const revoked = yield* call("POST", `/v1/keys/${key.id}/revoke`)
      expect(revoked.status).toBe(200)
      const after = yield* store.listApiKeys(profile.id)
      expect(after[0]?.revokedAt).not.toBeNull()
    }).pipe(Effect.provide(testServices))
  )

  it.effect("revokes only a key of the caller's own tenant, and says when there is no such key", () =>
    Effect.gen(function* () {
      const { call, store } = yield* setup({ capabilities: ["administer_gateway"] })
      const elsewhere = TenantId.make("elsewhere")
      yield* store.createTenant({ id: elsewhere, name: "Elsewhere" })
      const foreign = yield* store.createProfile({
        id: yield* newProfileId,
        tenantId: elsewhere,
        name: "agent",
        capabilities: [],
        tools: []
      })
      const key = yield* generateApiKey
      yield* store.addApiKey({ id: key.id, profileId: foreign.id, name: "agent", hash: key.hash })

      for (const id of [key.id, "no-such-key"]) {
        const refused = yield* call("POST", `/v1/keys/${id}/revoke`)
        expect(refused.status).toBe(404)
        expect(refused.body).toMatchObject({ _tag: "NotFound", resource: "api-key", id })
      }
      expect((yield* store.listApiKeys(foreign.id))[0]?.revokedAt).toBeNull()
    }).pipe(Effect.provide(testServices))
  )

  it.effect("names the MCP endpoint alongside the profiles, and omits it without a public origin", () =>
    Effect.gen(function* () {
      const named = yield* setup({
        capabilities: ["provision_connections", "administer_gateway"],
        mcpUrl: "https://gateway.example/mcp"
      })
      expect((yield* named.call("GET", "/v1/profiles")).body["mcpUrl"]).toBe("https://gateway.example/mcp")

      const anonymous = yield* setup({
        capabilities: ["provision_connections", "administer_gateway"]
      })
      expect((yield* anonymous.call("GET", "/v1/profiles")).body["mcpUrl"]).toBeUndefined()
    }).pipe(Effect.provide(testServices))
  )

  it.effect("filters and windows the audit trail, and says how much there is", () =>
    Effect.gen(function* () {
      const { call, store, profile } = yield* setup({ capabilities: ["provision_connections", "administer_gateway"] })
      const other = yield* profileWithKey(store, "other-agent", [sendEmailOn(connection, "allow")])
      yield* call("POST", "/v1/execute", {
        body: { alias: "user__sebastian__gmail__work", tool: "sendEmail", arguments: { to: "a@b.c" } }
      })
      yield* call("POST", "/v1/execute", { body: { alias: "user__sebastian__gmail__work", tool: "nope" } })
      yield* call("POST", "/v1/execute", {
        body: { alias: "user__sebastian__gmail__work", tool: "sendEmail", arguments: { to: "a@b.c" } },
        secret: other.key.secret
      })

      expect((yield* call("GET", "/v1/audit")).body["total"]).toBe(3)
      const all = yield* call("GET", `/v1/audit?profileId=${profile.id}`)
      expect(all.body["total"]).toBe(2)

      const denied = yield* call("GET", `/v1/audit?profileId=${profile.id}&outcome=denied`)
      expect(denied.body["total"]).toBe(1)
      expect(Schema.decodeUnknownSync(Schema.Array(Schema.Json))(denied.body["records"])).toHaveLength(1)

      const windowed = yield* call("GET", `/v1/audit?profileId=${profile.id}&limit=1&offset=1`)
      expect(windowed.body["total"]).toBe(2)
      expect(windowed.body["offset"]).toBe(1)
      expect(Schema.decodeUnknownSync(Schema.Array(Schema.Json))(windowed.body["records"])).toHaveLength(1)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("refuses a window it cannot read rather than quietly serving another one", () =>
    Effect.gen(function* () {
      const { call } = yield* setup({ capabilities: ["provision_connections", "administer_gateway"] })
      for (const query of ["limit=abc", "limit=0", "limit=1.5", "offset=-1", "since=nope"]) {
        expect((yield* call("GET", `/v1/audit?${query}`)).status).toBe(400)
      }
    }).pipe(Effect.provide(testServices))
  )
})
