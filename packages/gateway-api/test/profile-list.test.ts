import { expect, it, vi } from "@effect/vitest"
import { Effect } from "effect"
import { TestClock } from "effect/testing"
import { testServices } from "./fixtures.ts"
import {
  defaultLocalSubjectId,
  defaultTenantId,
  generateApiKey,
  newOAuthApplicationId,
  newOAuthGrantId,
  ToolName
} from "./gateway.ts"
import type { ProfileId } from "./gateway.ts"
import { connection, profileWithKey, sendEmailOn, setup } from "./http-support.ts"

it.effect("lists every profile, oldest first, with the tools, live keys and connected apps it has", () =>
  Effect.gen(function* () {
    const { call, store, profile } = yield* setup({ capabilities: ["administer_gateway"] })
    yield* TestClock.adjust("1 minute")
    const { profile: zoe, key: revokedKey } = yield* profileWithKey(store, "zoe", [
      sendEmailOn(connection, "require_approval"),
      sendEmailOn({ ...connection, owner: "org" }, "require_approval"),
      { ...sendEmailOn(connection, "allow"), tool: ToolName.make("readEmail") }
    ])
    yield* store.revokeApiKey(defaultTenantId, revokedKey.id)
    for (const name of ["laptop", "phone"]) {
      const key = yield* generateApiKey
      yield* store.addApiKey({ id: key.id, profileId: zoe.id, name, hash: key.hash })
    }
    yield* TestClock.adjust("1 minute")
    const { profile: revoked } = yield* profileWithKey(store, "revoked", [sendEmailOn(connection, "allow")])
    yield* store.revokeProfile(defaultTenantId, revoked.id)
    yield* TestClock.adjust("1 minute")
    const { profile: bare, key: bareKey } = yield* profileWithKey(store, "bare", [])
    yield* store.revokeApiKey(defaultTenantId, bareKey.id)

    const application = yield* store.upsertOAuthApplication({
      id: yield* newOAuthApplicationId,
      kind: "dcr",
      clientIdentifier: "client",
      name: "Claude",
      redirectUris: [],
      metadata: {}
    })
    const grant = Effect.fnUntraced(function* (profileId: ProfileId, resource: string) {
      return yield* store.findOrCreateOAuthGrant({
        id: yield* newOAuthGrantId,
        applicationId: application.id,
        subjectId: defaultLocalSubjectId,
        tenantId: defaultTenantId,
        profileId,
        resource,
        scope: "mcp"
      })
    })
    yield* grant(zoe.id, "https://gateway.example/mcp")
    yield* store.revokeOAuthGrant(defaultTenantId, (yield* grant(zoe.id, "https://old.example/mcp")).id)

    const listed = yield* call("GET", "/v1/profiles")

    expect(listed.status).toBe(200)
    expect(listed.body["profiles"]).toEqual([
      expect.objectContaining({
        profile: expect.objectContaining({ id: profile.id }),
        tools: 1,
        approvalTools: 0,
        keys: 1,
        applications: 0
      }),
      expect.objectContaining({
        profile: expect.objectContaining({ id: zoe.id }),
        tools: 3,
        approvalTools: 2,
        keys: 2,
        applications: 1
      }),
      expect.objectContaining({
        profile: expect.objectContaining({ id: revoked.id, revokedAt: expect.any(String) }),
        tools: 1,
        approvalTools: 0,
        keys: 1,
        applications: 0
      }),
      expect.objectContaining({
        profile: expect.objectContaining({ id: bare.id }),
        tools: 0,
        approvalTools: 0,
        keys: 0,
        applications: 0
      })
    ])
  }).pipe(Effect.provide(testServices))
)

it.effect("lists many profiles with as many statements as one", () =>
  Effect.gen(function* () {
    const { call, store, sql } = yield* setup({ capabilities: ["administer_gateway"] })
    const statements = vi.spyOn(sql, "unsafe")
    const statementsToList = Effect.gen(function* () {
      statements.mockClear()
      expect((yield* call("GET", "/v1/profiles")).status).toBe(200)
      return statements.mock.calls.length
    })

    const forOne = yield* statementsToList
    for (const name of ["a", "b", "c", "d", "e"]) {
      yield* profileWithKey(store, name, [sendEmailOn(connection, "allow")])
    }

    expect(forOne).toBeGreaterThan(0)
    expect(yield* statementsToList).toBe(forOne)
  }).pipe(Effect.provide(testServices))
)
