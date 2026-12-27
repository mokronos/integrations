import { describe, expect, it } from "@effect/vitest"
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills"
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server"
import { Clock, Context, Effect, Fiber, Layer, Logger, References, Schedule } from "effect"
import { SqlClient } from "effect/sql"
import { TestClock } from "effect/testing"
import {
  AuthTemplateSlug,
  BlobStore,
  CatalogStore,
  connectionCredentialKey,
  CredentialStore,
  Egress,
  httpsOnlyUrlPolicy,
  Integrations,
  OAuthClientSlug
} from "@integragents/integrations"
import type { Connect, ConnectionReference } from "@integragents/integrations"
import { connectionAddress, whenTrue } from "@integragents/contracts"
import { gatewayCoreLayer, GatewayEvents, GatewayStoreService, OAuthFlowSessions } from "@integragents/gateway-core"
import { openDatabase, temporaryDirectory, testEncryption, testServices } from "./fixtures.ts"
import { ConnectionName, createGatewayHandler, IntegrationSlug, ToolName } from "./gateway.ts"
import { profileWithKey, rawMcp } from "./http-support.ts"

/** What a connection's server does when asked; `expired` answers once the connection's token is refreshed. */
type Behaviour = "answers" | "hangs" | "refuses" | "lists after 5 seconds" | "expired"

const name = ConnectionName.make("default")
const client = OAuthClientSlug.make("app")
const provider = "https://provider.test"

const mcpServer = createMcpHandler(() => {
  const server = new McpServer({ name: "notes", version: "1" })
  server.registerResource("note", "note://1", {}, async (uri) => ({ contents: [{ uri: uri.href, text: "hello" }] }))
  const skill = {
    uri: "skill://notes/SKILL.md",
    frontmatter: { name: "notes", description: "Notes" },
    resources: "dynamic" as const
  }
  new SkillsExtension({
    source: { list: async () => ({ skills: [skill] }), get: async () => skill, read: async () => undefined }
  }).attach(server)
  return server
})

const until = (condition: () => boolean) =>
  Effect.sync(condition).pipe(
    Effect.repeat({ until: (met) => met, schedule: Schedule.spaced("2 millis") }),
    Effect.timeout("5 seconds"),
    TestClock.withLive
  )

/** The whole gateway on the test's clock, its profile reaching one MCP connection per entry of `servers`. */
const gateway = Effect.fnUntraced(function* (servers: Readonly<Record<string, Behaviour>>) {
  const clock = yield* Clock.Clock
  const sleep = (duration: "5 seconds" | "25 seconds") =>
    Effect.runPromise(Effect.sleep(duration).pipe(Effect.provideService(Clock.Clock, clock)))
  const asked: Array<string> = []
  const cancelled: Array<string> = []
  const settled: Array<string> = []
  const unlisted: Array<string> = []

  const connect: Connect = async (url, init) => {
    const host = url.hostname.replace(".test", "")
    asked.push(host)
    init.signal?.addEventListener("abort", () => cancelled.push(host))
    if (url.origin === provider) {
      await sleep("25 seconds")
      return Response.json({ access_token: "fresh", token_type: "Bearer", refresh_token: "next", expires_in: 3600 })
    }
    switch (servers[host]) {
      case "hangs":
        return new Promise(() => {})
      case "refuses":
        throw new TypeError("connection refused")
      case "lists after 5 seconds":
        if (new Headers(init.headers).get("mcp-method")?.endsWith("/list") === true) await sleep("5 seconds")
    }
    return mcpServer.fetch(new Request(url, init))
  }

  const sql = yield* openDatabase(yield* temporaryDirectory("gateway-hung-"))
  const egress = Egress.layer(httpsOnlyUrlPolicy, connect)
  const services = yield* Layer.build(
    gatewayCoreLayer({ encryption: testEncryption, blobs: BlobStore.sqlLayer, maintenance: false }).pipe(
      Layer.provide(Layer.merge(egress, Layer.succeed(SqlClient.SqlClient, sql)))
    )
  )
  const catalog = Context.get(services, CatalogStore)
  const credentials = yield* Layer.build(
    CredentialStore.sqlLayer(testEncryption).pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)))
  ).pipe(Effect.map(Context.get(CredentialStore)))

  for (const [slug, behaviour] of Object.entries(servers)) {
    const integration = IntegrationSlug.make(slug)
    const kind = behaviour === "expired" ? "oauth" : "none"
    yield* catalog.putIntegration({
      slug: integration,
      name: slug,
      description: "",
      kind: "mcp",
      endpoint: `https://${slug}.test/mcp`,
      mcpEra: "modern",
      authMethods: [{ id: kind, label: kind, kind, template: kind }],
      createdAt: 0
    })
    yield* catalog.putConnection({
      owner: "org",
      integration,
      name,
      template: AuthTemplateSlug.make(kind),
      provider: behaviour === "expired" ? "oauth" : "local",
      ...whenTrue(behaviour === "expired", () => ({ oauthClient: client, oauthClientOwner: "org" as const })),
      createdAt: 0
    })
    if (behaviour !== "expired") continue
    yield* catalog.putOAuthClient({
      owner: "org",
      slug: client,
      integration,
      clientId: "app",
      authorizationUrl: `${provider}/authorize`,
      tokenUrl: `${provider}/token`,
      scopes: [],
      tokenAuthMethod: "none",
      issParameterSupported: false
    })
    yield* credentials.set(
      connectionCredentialKey(connectionAddress({ owner: "org", integration, connection: name })),
      JSON.stringify({ accessToken: "stale", refreshToken: "first", expiresAt: 0 })
    )
  }

  const integrations = Context.get(services, Integrations)
  const noting = <A, E>(reference: ConnectionReference, listing: Effect.Effect<A, E>) =>
    Effect.onExit(listing, () => Effect.sync(() => settled.push(reference.integration)))
  const { handle } = createGatewayHandler({
    store: Context.get(services, GatewayStoreService),
    integrationServices: Context.add(services, Integrations, {
      ...integrations,
      listResources: (reference) => noting(reference, integrations.listResources(reference)),
      listSkills: (reference) => noting(reference, integrations.listSkills(reference))
    }),
    oauth: Context.get(services, OAuthFlowSessions),
    events: Context.get(services, GatewayEvents),
    httpClient: egress,
    retentionDays: 30,
    telemetry: Layer.merge(
      Layer.succeed(Clock.Clock, clock),
      Logger.layer([
        Logger.make(({ fiber }) => {
          const { alias } = fiber.getRef(References.CurrentLogAnnotations)
          if (alias !== undefined) unlisted.push(String(alias))
        })
      ])
    )
  })
  const { key } = yield* profileWithKey(
    Context.get(services, GatewayStoreService),
    "assistant",
    Object.keys(servers).map((slug) => ({
      connection: { owner: "org", integration: IntegrationSlug.make(slug), name },
      tool: ToolName.make("read"),
      decision: "allow"
    }))
  )
  const list = Effect.fnUntraced(function* (method: "resources/list" | "skills/list") {
    const answer = JSON.stringify(yield* rawMcp(handle, key.secret, {})(method, {}))
    return Object.keys(servers).filter((slug) => answer.includes(aliasOf(slug)))
  })
  const claims = sql.unsafe("SELECT claim FROM credential WHERE claim IS NOT NULL")
  return { list, asked, cancelled, settled, unlisted, claims }
})

const aliasOf = (slug: string) => `org___${slug}___default`

/** What was listed, once the clock has moved exactly this far. */
const answered = <A, E>(request: Fiber.Fiber<A, E>) =>
  Fiber.join(request).pipe(
    Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.succeed("still waiting" as const) }),
    TestClock.withLive
  )

describe("listing what a profile's servers serve", () => {
  it.effect.each(["resources/list", "skills/list"] as const)(
    "%s leaves out a server that hangs or refuses, and waits 10 seconds for the slow ones",
    (method) =>
      Effect.gen(function* () {
        const { list, asked, settled, unlisted } = yield* gateway({
          hung: "hangs",
          refusing: "refuses",
          slow: "lists after 5 seconds",
          one: "answers",
          two: "answers",
          three: "answers",
          four: "answers",
          five: "answers"
        })
        const request = yield* Effect.forkChild(list(method))
        yield* until(() => settled.length === 6 && asked.includes("slow"))
        yield* TestClock.adjust("5 seconds")
        yield* until(() => settled.length === 7)
        yield* TestClock.adjust("5 seconds")

        expect(yield* answered(request)).toEqual(["slow", "one", "two", "three", "four", "five"])
        expect(unlisted.toSorted()).toEqual([aliasOf("hung"), aliasOf("refusing")])
      }).pipe(Effect.provide(testServices))
  )

  it.effect("asks four servers at a time when all of them hang", () =>
    Effect.gen(function* () {
      const slugs = Array.from({ length: 8 }, (_, index) => `hung${index}`)
      const { list, asked, unlisted } = yield* gateway(Object.fromEntries(slugs.map((slug) => [slug, "hangs"])))
      const request = yield* Effect.forkChild(list("resources/list"))
      for (const reached of [4, 8]) {
        yield* until(() => asked.length >= reached)
        expect(asked.length).toBe(reached)
        yield* TestClock.adjust("10 seconds")
      }
      expect(yield* answered(request)).toEqual([])
      expect(unlisted.toSorted()).toEqual(slugs.map(aliasOf))
    }).pipe(Effect.provide(testServices))
  )

  it.effect("lets a token refresh run past the point where it gives up on a server", () =>
    Effect.gen(function* () {
      const { list, asked, cancelled, settled, claims } = yield* gateway({ hung: "hangs", expired: "expired" })
      const request = yield* Effect.forkChild(list("resources/list"))
      yield* until(() => asked.includes("provider") && asked.includes("hung"))
      yield* TestClock.adjust("10 seconds")
      yield* until(() => settled.includes("hung"))
      yield* TestClock.adjust("15 seconds")

      expect(yield* answered(request)).toEqual(["expired"])
      expect(asked.filter((host) => host === "provider")).toEqual(["provider"])
      expect(cancelled).not.toContain("provider")
      expect(yield* claims).toEqual([])
    }).pipe(Effect.provide(testServices))
  )
})
