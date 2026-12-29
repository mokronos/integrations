import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import {
  Alias,
  aliasForConnection,
  authenticateKey,
  authorizeProfileInvocation,
  ConnectionName,
  defaultTenantId,
  generateApiKey,
  IntegrationSlug,
  newProfileId,
  SubjectId,
  ToolName
} from "../src/index.ts"
import type { ConnectionRef, GatewayStore } from "../src/index.ts"
import { gatewayStore, testServices } from "./fixtures.ts"

const orgConnection: ConnectionRef = {
  owner: "org",
  integration: IntegrationSlug.make("sharepoint"),
  name: ConnectionName.make("default")
}

const userConnection: ConnectionRef = {
  owner: "user",
  subject: SubjectId.make("sebastian"),
  integration: IntegrationSlug.make("gmail"),
  name: ConnectionName.make("work")
}

const delegationTemplate: ConnectionRef = {
  owner: "user",
  integration: IntegrationSlug.make("gmail"),
  name: ConnectionName.make("work")
}

const seed = Effect.fnUntraced(function* (
  store: GatewayStore,
  options: {
    readonly connection?: ConnectionRef
    readonly decision?: "allow" | "require_approval"
    readonly name?: string
  } = {}
) {
  const profile = yield* store.createProfile({
    id: yield* newProfileId,
    tenantId: defaultTenantId,
    name: options.name ?? "support-agent",
    capabilities: ["provision_connections"],
    tools: [
      {
        connection: options.connection ?? orgConnection,
        tool: ToolName.make("getDocument"),
        decision: options.decision ?? "allow"
      }
    ]
  })
  const key = yield* generateApiKey
  yield* store.addApiKey({ id: key.id, profileId: profile.id, name: "Claude Code", hash: key.hash })
  return { profile, key }
})

const invoke = Effect.fnUntraced(function* (
  store: GatewayStore,
  secret: string,
  alias = "sharepoint",
  tool = "getDocument"
) {
  const authentication = yield* authenticateKey(store, secret)
  return authentication.status === "authenticated"
    ? yield* authorizeProfileInvocation(store, authentication.profile, {
        alias: Alias.make(alias),
        tool: ToolName.make(tool)
      })
    : authentication
})

describe("gateway authorization", () => {
  it.effect("a second live key keeps working while the first is rotated out", () =>
    Effect.gen(function* () {
      const store = yield* gatewayStore()
      const { profile, key } = yield* seed(store)
      const replacement = yield* generateApiKey
      yield* store.addApiKey({ id: replacement.id, profileId: profile.id, name: "Claude Code", hash: replacement.hash })

      yield* store.revokeApiKey(defaultTenantId, key.id)

      expect((yield* invoke(store, key.secret)).status).toBe("key-revoked")
      expect((yield* invoke(store, replacement.secret)).status).toBe("authorized")
    }).pipe(Effect.provide(testServices))
  )

  it.effect("denies a tool the profile does not enable, and says no more than it does for an unknown alias", () =>
    Effect.gen(function* () {
      const store = yield* gatewayStore()
      const { key } = yield* seed(store)

      const unauthorizedTool = yield* invoke(store, key.secret, "sharepoint", "deleteDocument")
      const unknownAlias = yield* invoke(store, key.secret, "nothing_here", "getDocument")

      expect(unauthorizedTool.status).toBe("not-authorized")
      expect(unknownAlias.status).toBe(unauthorizedTool.status)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("turning a tool off denies it while leaving another tool usable", () =>
    Effect.gen(function* () {
      const store = yield* gatewayStore()
      const { profile, key } = yield* seed(store)
      yield* store.replaceProfileTools(profile.id, [
        { connection: orgConnection, tool: ToolName.make("getDocument"), decision: "allow" },
        { connection: userConnection, tool: ToolName.make("search"), decision: "allow" }
      ])

      yield* store.replaceProfileTools(profile.id, [
        { connection: userConnection, tool: ToolName.make("search"), decision: "allow" }
      ])

      expect((yield* invoke(store, key.secret)).status).toBe("not-authorized")
      expect((yield* invoke(store, key.secret, "user__sebastian__gmail__work", "search")).status).toBe("authorized")
    }).pipe(Effect.provide(testServices))
  )

  it.effect("the tenant's connection and one person's own never share an alias", () =>
    Effect.gen(function* () {
      const store = yield* gatewayStore()
      const { profile, key } = yield* seed(store)
      const shared = {
        owner: "org",
        integration: IntegrationSlug.make("gmail"),
        name: ConnectionName.make("work")
      } as const
      expect(aliasForConnection(shared)).not.toBe(aliasForConnection(userConnection))

      yield* store.replaceProfileTools(profile.id, [
        { connection: shared, tool: ToolName.make("sendEmail"), decision: "allow" },
        { connection: userConnection, tool: ToolName.make("sendEmail"), decision: "require_approval" }
      ])

      const tenant = yield* invoke(store, key.secret, aliasForConnection(shared), "sendEmail")
      const personal = yield* invoke(store, key.secret, aliasForConnection(userConnection), "sendEmail")

      expect(tenant.status).toBe("authorized")
      expect(personal.status).toBe("authorized")
      if (tenant.status !== "authorized" || personal.status !== "authorized") return
      expect(tenant.connection).toEqual(shared)
      expect(tenant.subject).toBeNull()
      expect(tenant.decision).toBe("allow")
      expect(personal.connection).toEqual(userConnection)
      expect(personal.subject).toBe(SubjectId.make("sebastian"))
      expect(personal.decision).toBe("require_approval")
    }).pipe(Effect.provide(testServices))
  )

  it.effect("records when a key was last used", () =>
    Effect.gen(function* () {
      const store = yield* gatewayStore()
      const { profile, key } = yield* seed(store)
      expect((yield* store.listApiKeys(profile.id))[0]?.lastUsedAt).toBeNull()

      yield* invoke(store, key.secret)

      expect((yield* store.listApiKeys(profile.id))[0]?.lastUsedAt).not.toBeNull()
    }).pipe(Effect.provide(testServices))
  )
})

describe("delegated tools", () => {
  it.effect("a template tool resolves to the calling subject's own connection", () =>
    Effect.gen(function* () {
      const store = yield* gatewayStore()
      const { profile } = yield* seed(store, { connection: delegationTemplate })

      const result = yield* authorizeProfileInvocation(store, profile, {
        alias: aliasForConnection(delegationTemplate),
        tool: ToolName.make("getDocument"),
        subject: SubjectId.make("sebastian")
      })

      expect(aliasForConnection(delegationTemplate)).toBe("gmail__work")
      expect(result.status).toBe("authorized")
      if (result.status !== "authorized") return
      expect(result.connection).toEqual(userConnection)
      expect(result.subject).toBe(SubjectId.make("sebastian"))
      expect(result.profileTool.connection).toEqual(delegationTemplate)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("refuses a template tool when the call names nobody", () =>
    Effect.gen(function* () {
      const store = yield* gatewayStore()
      const { profile } = yield* seed(store, { connection: delegationTemplate })

      const result = yield* authorizeProfileInvocation(store, profile, {
        alias: aliasForConnection(delegationTemplate),
        tool: ToolName.make("getDocument")
      })

      expect(result.status).toBe("not-authorized")
      if (result.status !== "not-authorized") return
      expect(result.message).toContain("subject")
    }).pipe(Effect.provide(testServices))
  )

  it.effect("a subject does not turn a concrete tool into someone else's connection", () =>
    Effect.gen(function* () {
      const store = yield* gatewayStore()
      const { profile } = yield* seed(store, { connection: userConnection })

      const result = yield* authorizeProfileInvocation(store, profile, {
        alias: aliasForConnection(userConnection),
        tool: ToolName.make("getDocument"),
        subject: SubjectId.make("someone-else")
      })

      expect(result.status).toBe("authorized")
      if (result.status !== "authorized") return
      expect(result.connection).toEqual(userConnection)
    }).pipe(Effect.provide(testServices))
  )
})
