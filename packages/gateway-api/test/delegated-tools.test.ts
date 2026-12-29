import { describe, expect, it, vi } from "@effect/vitest"
import { Context, Effect, Layer, Schema } from "effect"
import { SqlClient } from "effect/sql"
import {
  AuthTemplateSlug,
  BlobStore,
  CatalogStore,
  Egress,
  httpsOnlyUrlPolicy,
  Integrations
} from "@integragents/integrations"
import { toolAddress } from "@integragents/contracts"
import type { ConnectionOwner } from "@integragents/contracts"
import { gatewayCoreLayer, GatewayEvents, GatewayStoreService, OAuthFlowSessions } from "@integragents/gateway-core"
import { openDatabase, temporaryDirectory, testEncryption, testServices } from "./fixtures.ts"
import {
  aliasForConnection,
  ConnectionName,
  createGatewayHandler,
  defaultTenantId,
  generateApiKey,
  IntegrationSlug,
  newProfileId,
  SubjectId,
  ToolName
} from "./gateway.ts"
import type { ConnectionRef } from "./gateway.ts"
import { rawMcp } from "./http-support.ts"

interface Held {
  readonly owner: ConnectionOwner
  readonly name: string
  readonly tools: ReadonlyArray<string>
  /** Its authorization ended, so only the person can bring it back. */
  readonly broken?: boolean
}

const mail = IntegrationSlug.make("mail")
const template = { owner: "user", integration: mail, name: ConnectionName.make("work") } satisfies ConnectionRef
const shared = { owner: "org", integration: mail, name: ConnectionName.make("team") } satisfies ConnectionRef
const alice = SubjectId.make("alice")

const RestListed = Schema.Struct({
  tools: Schema.Array(
    Schema.Struct({
      tool: Schema.String,
      delegated: Schema.Boolean,
      description: Schema.optional(Schema.String),
      readOnly: Schema.optional(Schema.Boolean)
    })
  )
})
const McpListed = Schema.Struct({
  result: Schema.Struct({
    tools: Schema.Array(
      Schema.Struct({
        name: Schema.String,
        description: Schema.optional(Schema.String),
        annotations: Schema.optional(Schema.Struct({ readOnlyHint: Schema.optional(Schema.Boolean) }))
      })
    )
  })
})

/** The whole gateway on real stores, with a mail service these connections hold tools of. */
const gateway = Effect.fnUntraced(function* (
  held: ReadonlyArray<Held>,
  allowed: { readonly delegated: ReadonlyArray<string>; readonly shared?: ReadonlyArray<string> }
) {
  const sql = yield* openDatabase(yield* temporaryDirectory("gateway-delegated-"))
  const egress = Egress.layer(httpsOnlyUrlPolicy, () => Promise.reject(new Error("offline")))
  const services = yield* Layer.build(
    gatewayCoreLayer({ encryption: testEncryption, blobs: BlobStore.sqlLayer, maintenance: false }).pipe(
      Layer.provide(Layer.merge(egress, Layer.succeed(SqlClient.SqlClient, sql)))
    )
  )
  const catalog = Context.get(services, CatalogStore)
  yield* catalog.putIntegration({
    slug: mail,
    name: "Mail",
    description: "",
    kind: "mcp",
    endpoint: "https://mail.test/mcp",
    authMethods: [{ id: "none", label: "None", kind: "none", template: "none" }],
    createdAt: 0
  })
  for (const { owner, name, tools, broken } of held) {
    const connection = { owner, integration: mail, name: ConnectionName.make(name) }
    yield* catalog.putConnection({
      ...connection,
      template: AuthTemplateSlug.make("none"),
      provider: broken === true ? "oauth" : "local",
      createdAt: 0
    })
    yield* catalog.replaceTools(
      connection,
      tools.map((tool) => ({
        address: toolAddress({ owner, integration: mail, connection: connection.name, tool: ToolName.make(tool) }),
        owner,
        integration: mail,
        connection: connection.name,
        name: tool,
        description: `${tool} of ${owner}/${name}`,
        readOnly: true,
        destructive: false,
        idempotent: true,
        openWorld: true,
        inputSchema: { type: "object" },
        call: { kind: "mcp", tool },
        capturedAt: 0
      }))
    )
  }

  const integrations = Context.get(services, Integrations)
  const read: Array<string> = []
  const store = Context.get(services, GatewayStoreService)
  const { handle } = createGatewayHandler({
    store,
    integrationServices: Context.add(services, Integrations, {
      ...integrations,
      toolSummaries: (filter) =>
        Effect.tap(integrations.toolSummaries(filter), (tools) =>
          Effect.sync(() => read.push(...tools.map(({ address }) => address)))
        )
    }),
    oauth: Context.get(services, OAuthFlowSessions),
    events: Context.get(services, GatewayEvents),
    httpClient: egress,
    retentionDays: 30
  })
  const profile = yield* store.createProfile({
    id: yield* newProfileId,
    tenantId: defaultTenantId,
    name: "assistant",
    capabilities: [],
    tools: [...allowing(template, allowed.delegated), ...allowing(shared, allowed.shared ?? [])]
  })
  yield* store.createSubject({ id: alice, tenantId: defaultTenantId })
  const key = yield* generateApiKey
  yield* store.addApiKey({ id: key.id, profileId: profile.id, name: "alice", hash: key.hash, subjectId: alice })

  const prefix = `${aliasForConnection(template)}__`
  const overMcp = Effect.map(rawMcp(handle, key.secret, {})("tools/list", {}), (answer) =>
    Schema.decodeUnknownSync(McpListed)(answer).result.tools.filter(({ name }) => name.startsWith(prefix))
  )
  const overRest = Effect.promise(async () => {
    const response = await handle(
      new Request("http://gateway.test/v1/tools", { headers: { authorization: `Bearer ${key.secret}` } })
    )
    return Schema.decodeUnknownSync(RestListed)(await response.json()).tools
  })
  const editProfile = Effect.promise(async () => {
    const response = await handle(
      new Request(`http://gateway.test/v1/profiles/${profile.id}/tools`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tools: allowing(shared, allowed.shared ?? []) })
      }),
      { localSecret: key.secret }
    )
    expect(response.status).toBe(200)
  })
  /** What each surface says about the delegated tools. */
  const described = Effect.gen(function* () {
    return {
      mcp: Object.fromEntries(
        (yield* overMcp).map(({ name, description, annotations }) => [
          name.slice(prefix.length),
          { description, readOnly: annotations?.readOnlyHint }
        ])
      ),
      rest: Object.fromEntries(
        (yield* overRest)
          .filter(({ delegated }) => delegated)
          .map(({ tool, description, readOnly }) => [tool, { description, readOnly }])
      )
    }
  })
  return { described, overMcp, overRest, editProfile, read, sql }
})

const allowing = (connection: ConnectionRef, tools: ReadonlyArray<string>) =>
  tools.map((tool) => ({ connection, tool: ToolName.make(tool), decision: "allow" as const }))

const undescribed = { description: undefined, readOnly: undefined }
const sendOf = (connection: string) => ({ send: { description: `send of ${connection}`, readOnly: true } })
const send = ["send"]

describe("what a delegated tool is described by", () => {
  it.effect.each<{ readonly when: string; readonly held: ReadonlyArray<Held>; readonly described: object }>([
    {
      when: "a person's connection of the same name",
      held: [
        { owner: "org", name: "team", tools: send },
        { owner: "user:alice", name: "work", tools: send },
        { owner: "user:bob", name: "private", tools: send }
      ],
      described: sendOf("user:alice/work")
    },
    {
      when: "the first when none has the name",
      held: [
        { owner: "user:alice", name: "home", tools: send },
        { owner: "user:bob", name: "private", tools: send }
      ],
      described: sendOf("user:alice/home")
    },
    {
      when: "the shared one when nobody connected",
      held: [{ owner: "org", name: "team", tools: send }],
      described: sendOf("org/team")
    },
    { when: "nothing without any connection", held: [], described: { send: undescribed } },
    {
      when: "one that has to be authorized again",
      held: [
        { owner: "org", name: "team", tools: send },
        { owner: "user:alice", name: "work", tools: send, broken: true }
      ],
      described: sendOf("user:alice/work")
    }
  ])("$when", ({ held, described: expected }) =>
    Effect.gen(function* () {
      const { described } = yield* gateway(held, { delegated: send })

      expect(yield* described).toEqual({ mcp: expected, rest: expected })
    }).pipe(Effect.provide(testServices))
  )

  it.effect("the caller's connection, which offers none of the tools only another person's server has", () =>
    Effect.gen(function* () {
      const { described } = yield* gateway(
        [
          { owner: "user:alice", name: "work", tools: ["send", "archive"] },
          { owner: "user:bob", name: "work", tools: ["send", "label"] }
        ],
        { delegated: ["send", "archive", "label"] }
      )
      const expected = {
        ...sendOf("user:alice/work"),
        archive: { description: "archive of user:alice/work", readOnly: true }
      }

      expect(yield* described).toEqual({ mcp: expected, rest: expected })
    }).pipe(Effect.provide(testServices))
  )
})

describe("what listing delegated tools reads", () => {
  it.effect("looks up the people's connections once, however many tools are delegated", () =>
    Effect.gen(function* () {
      const statementsToList = Effect.fnUntraced(function* (count: number) {
        const tools = Array.from({ length: count }, (_, index) => `tool${index}`)
        const { overMcp, sql } = yield* gateway([{ owner: "user:alice", name: "work", tools }], { delegated: tools })
        const statements = vi.spyOn(sql, "unsafe")
        expect(yield* overMcp).toHaveLength(count)
        return statements.mock.calls.length
      })

      const forOne = yield* statementsToList(1)
      expect(forOne).toBeGreaterThan(0)
      expect(yield* statementsToList(20)).toBe(forOne)
    }).pipe(Effect.provide(testServices))
  )

  it.effect("reads one copy of the tools to list them and to edit a profile, the caller's when they have one", () =>
    Effect.gen(function* () {
      const { overRest, editProfile, read } = yield* gateway(
        [
          { owner: "org", name: "team", tools: send },
          { owner: "user:alice", name: "work", tools: send },
          { owner: "user:bob", name: "work", tools: send },
          { owner: "user:carol", name: "work", tools: send }
        ],
        { delegated: send, shared: send }
      )

      expect(yield* overRest).toHaveLength(2)
      expect(read.splice(0)).toEqual(["tools.mail.org.team.send", "tools.mail.user:alice.work.send"])
      yield* editProfile
      expect([...new Set(read)].toSorted()).toEqual(["tools.mail.org.team.send", "tools.mail.user:carol.work.send"])
    }).pipe(Effect.provide(testServices))
  )
})
