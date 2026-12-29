import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer, Option, Schema, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import path from "node:path"
import { createMcpHandler, fromJsonSchema, McpServer } from "@modelcontextprotocol/server"
import { BlobStore, CatalogStore, defaultUrlPolicy, Egress } from "@integragents/integrations"
import type { IntegrationServices } from "@integragents/integrations"
import { nativeConnect } from "@integragents/integrations/native-egress"
import { temporaryDirectory, testEncryption, testServices } from "./fixtures.ts"
import {
  createGatewayHandler,
  defaultTenantId,
  gatewayCoreLayer,
  GatewayEvents,
  GatewayStoreService,
  libsqlLayer,
  OAuthFlowSessions
} from "./gateway.ts"
import { IntegrationSlug, SubjectId } from "@integragents/contracts"
import { mcpClient, mcpJson, profileWithKey } from "./http-support.ts"

const publicUrl = "http://gateway.test"
const ada = SubjectId.make("ada")
const grace = SubjectId.make("grace")

/** How a service lets callers in: anyone, whoever signs in, or whoever holds its key. */
type Entry = "open" | "oauth" | "key"

const signedIn = "Bearer signed-in"
const keyed = "Bearer service-key"

const metadataOf = (origin: string, pathname: string): Response | undefined => {
  switch (pathname) {
    case "/resource":
      return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] })
    case "/.well-known/oauth-authorization-server":
      return Response.json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"]
      })
    case "/register":
      return Response.json(
        { client_id: "client", redirect_uris: [], token_endpoint_auth_method: "none" },
        { status: 201 }
      )
    case "/token":
      return Response.json({ access_token: "signed-in", token_type: "Bearer" })
    default:
      return undefined
  }
}

/** An outside service: an MCP server with one tool that reads and one that writes. */
const service = (entry: Entry, signIns: { ended: boolean } = { ended: false }) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const mcp = createMcpHandler(() => {
        const server = new McpServer({ name: "Notes", version: "1" })
        const inputSchema = fromJsonSchema<Record<string, never>>({ type: "object", properties: {} })
        server.registerTool(
          "list_notes",
          { description: "Lists the notes", inputSchema, annotations: { readOnlyHint: true } },
          async () => ({ content: [{ type: "text", text: "milk" }] })
        )
        server.registerTool("add_note", { description: "Adds a note", inputSchema }, async () => ({
          content: [{ type: "text", text: "added" }]
        }))
        return server
      })
      return Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (request) => {
          const { origin, pathname } = new URL(request.url)
          const wanted = entry === "oauth" ? signedIn : keyed
          const refused = signIns.ended || request.headers.get("authorization") !== wanted
          if (pathname === "/mcp" && entry !== "open" && refused) {
            const challenge = entry === "oauth" ? `Bearer resource_metadata="${origin}/resource"` : "Bearer"
            return new Response(null, { status: 401, headers: { "www-authenticate": challenge } })
          }
          if (pathname === "/mcp") return mcp.fetch(request)
          const metadata = entry === "oauth" ? metadataOf(origin, pathname) : undefined
          return metadata ?? new Response("Not found", { status: 404 })
        }
      })
    }),
    (server) => Effect.promise(() => server.stop(true))
  ).pipe(Effect.map((server) => `http://127.0.0.1:${server.port}/mcp`))

const core = Layer.unwrap(
  Effect.map(temporaryDirectory("gateway-connect-"), (directory) =>
    gatewayCoreLayer({
      encryption: testEncryption,
      blobs: BlobStore.sqlLayer,
      maintenance: false,
      publicUrlOf: () => publicUrl
    }).pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          libsqlLayer(path.join(directory, "gateway.sqlite")),
          Egress.layer(defaultUrlPolicy, nativeConnect(defaultUrlPolicy))
        )
      )
    )
  )
).pipe(Layer.provideMerge(testServices))

/** A registry that lists one service, by a name its URL does not hint at. */
const registry = (url: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () =>
          Response.json({
            results: [
              {
                name: "Shared Lists",
                domain: "sharedlists.example",
                description: "Lists for a team.",
                surfaces: [{ kind: "mcp", slug: "sharedlists", url }]
              }
            ]
          })
      })
    ),
    (server) => Effect.promise(() => server.stop(true))
  ).pipe(Effect.map((server) => `http://127.0.0.1:${server.port}`))

const unreachable = "http://127.0.0.1:1"

const gateway = Effect.fnUntraced(function* (registryUrl: string = unreachable) {
  const store = yield* GatewayStoreService
  const integrationServices = yield* Effect.context<IntegrationServices>()
  const { handle } = createGatewayHandler({
    events: yield* GatewayEvents,
    httpClient: FetchHttpClient.layer,
    store,
    integrationServices,
    retentionDays: 30,
    oauth: yield* OAuthFlowSessions,
    dashboardUrl: () => publicUrl,
    registryUrl
  })
  yield* Effect.forEach([ada, grace], (id) => store.createSubject({ id, tenantId: defaultTenantId }), { discard: true })
  /** A profile whose agent may connect services, and takes no tools it did not ask for. */
  const agent = Effect.fnUntraced(function* (name: string, person: SubjectId = ada) {
    const { profile, key } = yield* profileWithKey(store, name, [], person)
    return { profile, secret: key.secret }
  })
  /** The user, at the provider: approves, and follows the redirect back to the gateway. */
  const signIn = async (link: string): Promise<void> => {
    const state = new URL(link).searchParams.get("state") ?? ""
    const callback = new URL("/v1/oauth/callback", publicUrl)
    callback.searchParams.set("state", state)
    callback.searchParams.set("code", "approved")
    const landed = await handle(new Request(callback))
    expect(landed.status).toBe(200)
  }
  return { store, handle, agent, signIn }
})

const Connection = Schema.Struct({
  status: Schema.String,
  service: Schema.String,
  account: Schema.String,
  shared: Schema.optional(Schema.Boolean),
  url: Schema.optional(Schema.String),
  tools: Schema.optional(Schema.Array(Schema.Struct({ name: Schema.String, needsApproval: Schema.Boolean })))
})
const decodeConnection = Schema.decodeUnknownSync(Connection)

const decodeSearch = Schema.decodeUnknownSync(
  Schema.Struct({
    known: Schema.Array(Schema.Struct({ service: Schema.String, description: Schema.String })),
    found: Schema.Array(Schema.Struct({ url: Schema.String }))
  })
)

const toolsOn = (alias: string) => [
  { name: `${alias}__add_note`, needsApproval: true },
  { name: `${alias}__list_notes`, needsApproval: false }
]

const sorted = (connection: typeof Connection.Type) =>
  [...(connection.tools ?? [])].toSorted((left, right) => left.name.localeCompare(right.name))

describe("an agent connecting a service", () => {
  it.effect("signs its user in through the browser and calls the new tools without reconnecting", () =>
    Effect.gen(function* () {
      const url = yield* service("oauth")
      const { agent, handle, signIn } = yield* gateway()
      const { secret } = yield* agent("coder")
      const asked: Array<string> = []
      const client = yield* mcpClient(handle, secret, {
        action: "accept",
        asked,
        modes: { form: false, url: true },
        open: signIn
      })

      const connected = decodeConnection(yield* mcpJson(client, "connect_service", { service: url }))

      expect(asked).toHaveLength(1)
      expect(connected.status).toBe("connected")
      const alias = `${connected.service}__private`
      expect(sorted(connected)).toEqual(toolsOn(alias))
      const read = yield* Effect.promise(() => client.callTool({ name: `${alias}__list_notes`, arguments: {} }))
      expect(read.content).toMatchObject([{ type: "text", text: expect.stringContaining("milk") }])
      const listed = (yield* Effect.promise(() => client.listTools())).tools.map((tool) => tool.name)
      expect(listed).toContain(`${alias}__list_notes`)
    }).pipe(Effect.provide(core))
  )

  it.effect("hands an app that cannot show links the link, and waits for the user when called again", () =>
    Effect.gen(function* () {
      const url = yield* service("oauth")
      const { agent, handle, signIn } = yield* gateway()
      const { secret } = yield* agent("coder")
      const client = yield* mcpClient(handle, secret)

      const waiting = decodeConnection(yield* mcpJson(client, "connect_service", { service: url }))
      expect(waiting).toMatchObject({ status: "waiting_for_user", url: expect.stringContaining("/authorize?") })

      const [connected] = yield* Effect.all(
        [
          mcpJson(client, "connect_service", { service: waiting.service, wait: true }),
          Effect.promise(() => signIn(waiting.url ?? ""))
        ],
        { concurrency: "unbounded" }
      )
      expect(decodeConnection(connected).status).toBe("connected")
      expect(sorted(decodeConnection(connected))).toHaveLength(2)
    }).pipe(Effect.provide(core))
  )

  it.effect("connects a service without a login at once, for the profile that asked and no other", () =>
    Effect.gen(function* () {
      const url = yield* service("open")
      const { agent, handle, store } = yield* gateway()
      const asking = yield* agent("coder")
      const other = yield* agent("bystander")
      const client = yield* mcpClient(handle, asking.secret)

      const connected = decodeConnection(yield* mcpJson(client, "connect_service", { service: url }))

      expect(connected.status).toBe("connected")
      expect(yield* store.listProfileTools(asking.profile.id)).toHaveLength(2)
      expect(yield* store.listProfileTools(other.profile.id)).toEqual([])
    }).pipe(Effect.provide(core))
  )

  it.effect("finds a service it already has by the name the registry gives it", () =>
    Effect.gen(function* () {
      const url = yield* service("open")
      const { agent, handle } = yield* gateway(yield* registry(url))
      const { secret } = yield* agent("coder")
      const client = yield* mcpClient(handle, secret)
      const search = Effect.map(mcpJson(client, "search_services", { query: "shared lists" }), decodeSearch)

      const before = yield* search
      const connected = decodeConnection(yield* mcpJson(client, "connect_service", { service: url }))
      const after = yield* search

      expect(before).toEqual({ known: [], found: [{ url }] })
      expect(after).toEqual({ known: [{ service: connected.service, description: "Lists for a team." }], found: [] })
    }).pipe(Effect.provide(core))
  )

  it.effect("tells two services on one host apart, and finds each again by its URL", () =>
    Effect.gen(function* () {
      const [first, second] = yield* Effect.all([service("open"), service("open")])
      const { agent, handle } = yield* gateway()
      const { secret } = yield* agent("coder")
      const client = yield* mcpClient(handle, secret)
      const connect = (url: string) =>
        Effect.map(mcpJson(client, "connect_service", { service: url }), (result) => decodeConnection(result).service)

      const one = yield* connect(first)
      const two = yield* connect(second)

      expect(two).not.toBe(one)
      expect([yield* connect(first), yield* connect(second)]).toEqual([one, two])
    }).pipe(Effect.provide(core))
  )

  it.effect("keeps an account its user signed in to from everybody else, and shares one it was asked to share", () =>
    Effect.gen(function* () {
      const url = yield* service("oauth")
      const { agent, handle, signIn } = yield* gateway()
      const signingIn = {
        action: "accept" as const,
        asked: new Array<string>(),
        modes: { form: false, url: true },
        open: signIn
      }
      const adas = yield* mcpClient(handle, (yield* agent("adas")).secret, signingIn)
      const graces = yield* mcpClient(handle, (yield* agent("graces", grace)).secret)
      const accountsSeenBy = (client: typeof adas, slug: string) =>
        Effect.map(mcpJson(client, "search_services", { query: slug }), ({ known }) => known)

      const own = decodeConnection(yield* mcpJson(adas, "connect_service", { service: url }))
      const { service: slug } = own
      expect([own.account, own.shared]).toEqual(["private", undefined])
      expect(yield* accountsSeenBy(graces, slug)).toMatchObject([{ accounts: [] }])

      const team = decodeConnection(
        yield* mcpJson(adas, "connect_service", { service: slug, account: "team", shared: true })
      )
      expect([team.account, team.shared]).toEqual(["team", true])
      expect(sorted(team)).toEqual(toolsOn(`shared__${slug}__team`))
      expect(yield* accountsSeenBy(graces, slug)).toMatchObject([
        { accounts: [{ account: "team", shared: true, status: "not_allowed" }] }
      ])
    }).pipe(Effect.provide(core))
  )

  it.effect("hides the tools of an account whose sign-in ended, and says why it needs a new one", () =>
    Effect.gen(function* () {
      const signIns = { ended: false }
      const url = yield* service("oauth", signIns)
      const { agent, handle, signIn } = yield* gateway()
      const { secret } = yield* agent("coder")
      const connecting = yield* mcpClient(handle, secret, {
        action: "accept",
        asked: [],
        modes: { form: false, url: true },
        open: signIn
      })
      const { service: slug } = decodeConnection(yield* mcpJson(connecting, "connect_service", { service: url }))
      const toolsListed = Effect.map(
        Effect.promise(() => connecting.listTools()),
        ({ tools }) => tools.map(({ name }) => name).filter((name) => name.startsWith(slug))
      )
      expect(yield* toolsListed).toHaveLength(2)

      const changes = yield* (yield* GatewayEvents).subscribe(defaultTenantId)
      const announced = yield* Effect.forkChild(
        Stream.runHead(Stream.filter(changes, ({ resource }) => resource === "integrations"))
      )
      signIns.ended = true
      yield* Effect.promise(() => connecting.callTool({ name: `${slug}__private__list_notes`, arguments: {} }))
      expect(Option.isSome(yield* Fiber.join(announced))).toBe(true)

      const reason = "The provider rejected the access token"
      expect(yield* toolsListed).toEqual([])
      const client = yield* mcpClient(handle, secret)
      expect(client.getInstructions()).toContain(reason)
      expect(client.getInstructions()).not.toContain(`Tools: \`${slug}__private__*\``)
      expect(yield* mcpJson(client, "search_services", { query: slug })).toMatchObject({
        known: [
          { accounts: [{ account: "private", status: "needs_sign_in", reason: expect.stringContaining(reason) }] }
        ]
      })
      expect(yield* mcpJson(client, "connect_service", { service: slug })).toMatchObject({
        status: "waiting_for_user",
        reason: expect.stringContaining(reason)
      })
    }).pipe(Effect.provide(core))
  )

  it.effect("asks for a new sign-in when the service rejects the first one as soon as its tools are read", () =>
    Effect.gen(function* () {
      const signIns = { ended: false }
      const url = yield* service("oauth", signIns)
      const { agent, handle, signIn } = yield* gateway()
      const client = yield* mcpClient(handle, (yield* agent("coder")).secret)
      const asked = decodeConnection(yield* mcpJson(client, "connect_service", { service: url }))
      signIns.ended = true
      yield* Effect.promise(() => signIn(asked.url ?? ""))

      expect(yield* mcpJson(client, "connect_service", { service: url })).toMatchObject({
        status: "waiting_for_user",
        reason: expect.stringContaining("The provider rejected the access token")
      })
    }).pipe(Effect.provide(core))
  )

  it.effect("waits no longer for a user who is done, when the service rejected their sign-in at once", () =>
    Effect.gen(function* () {
      const signIns = { ended: false }
      const url = yield* service("oauth", signIns)
      const { agent, handle, signIn } = yield* gateway()
      const { secret } = yield* agent("coder")
      const client = yield* mcpClient(handle, secret, {
        action: "accept",
        asked: [],
        modes: { form: false, url: true },
        open: async (link) => {
          signIns.ended = true
          await signIn(link)
        }
      })

      expect(yield* mcpJson(client, "connect_service", { service: url })).toMatchObject({
        status: "waiting_for_user",
        url: expect.stringContaining("/authorize?"),
        reason: expect.stringContaining("The provider rejected the access token")
      })
    }).pipe(Effect.provide(core))
  )

  it.effect("tells the agent what to register when a service signs nobody in without an OAuth app", () =>
    Effect.gen(function* () {
      const { agent, handle } = yield* gateway()
      const { secret } = yield* agent("coder")
      const slug = IntegrationSlug.make("mail")
      yield* (yield* CatalogStore).putIntegration({
        slug,
        name: "Mail",
        description: "",
        kind: "openapi",
        authMethods: [
          {
            id: "oauth",
            label: "OAuth",
            kind: "oauth",
            template: "oauth",
            oauth: {
              authorizationUrl: "https://accounts.example.com/authorize",
              tokenUrl: "https://accounts.example.com/token",
              scopes: ["mail.read"]
            }
          }
        ],
        createdAt: 0
      })
      const client = yield* mcpClient(handle, secret)

      expect(yield* mcpJson(client, "connect_service", { service: slug })).toMatchObject({
        status: "waiting_for_user",
        url: expect.stringContaining("?setup="),
        setup: expect.stringContaining(`${publicUrl}/v1/oauth/callback`)
      })
    }).pipe(Effect.provide(core))
  )

  it.effect("sends the user to allow a connection the profile did not make, instead of taking it", () =>
    Effect.gen(function* () {
      const url = yield* service("oauth")
      const { agent, handle, signIn, store } = yield* gateway()
      const owner = yield* agent("owner")
      const other = yield* agent("bystander")
      const ownerClient = yield* mcpClient(handle, owner.secret, {
        action: "accept",
        asked: [],
        modes: { form: false, url: true },
        open: signIn
      })
      const { service: slug } = decodeConnection(yield* mcpJson(ownerClient, "connect_service", { service: url }))

      const client = yield* mcpClient(handle, other.secret)
      const known = yield* mcpJson(client, "search_services", { query: slug })
      expect(known["known"]).toMatchObject([
        { service: slug, accounts: [{ account: "private", status: "not_allowed" }] }
      ])
      const refused = decodeConnection(yield* mcpJson(client, "connect_service", { service: slug }))

      expect(refused).toMatchObject({
        status: "waiting_for_user",
        url: `${publicUrl}/integrations/${slug}?allow=${other.profile.id}&account=private`
      })
      expect(yield* store.listProfileTools(other.profile.id)).toEqual([])
    }).pipe(Effect.provide(core))
  )

  it.effect("sends the user to the dashboard for a service that takes a key, and takes none itself", () =>
    Effect.gen(function* () {
      const url = yield* service("key")
      const { agent, handle } = yield* gateway()
      const { secret, profile } = yield* agent("coder")
      const client = yield* mcpClient(handle, secret)

      const waiting = decodeConnection(yield* mcpJson(client, "connect_service", { service: url }))

      expect(waiting).toMatchObject({
        status: "waiting_for_user",
        url: `${publicUrl}/integrations/${waiting.service}?allow=${profile.id}&account=private`
      })
    }).pipe(Effect.provide(core))
  )

  it.effect("starts nothing once the user declined", () =>
    Effect.gen(function* () {
      const url = yield* service("oauth")
      const { agent, handle, store } = yield* gateway()
      const { secret, profile } = yield* agent("coder")
      const asked: Array<string> = []
      const client = yield* mcpClient(handle, secret, { action: "decline", asked, modes: { form: false, url: true } })

      const declined = decodeConnection(yield* mcpJson(client, "connect_service", { service: url }))

      expect(declined.status).toBe("declined")
      expect(asked).toHaveLength(1)
      expect(yield* store.listProfileTools(profile.id)).toEqual([])
    }).pipe(Effect.provide(core))
  )
})
