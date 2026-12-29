import { expect, layer } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { Connection, ConnectionName, IntegrationSlug, NotFound } from "@integragents/contracts"
import { testServices } from "./fixtures.ts"
import { runCli, stubGateway } from "./stub-gateway.ts"

const connection = (integration: string): Connection => ({
  owner: "org",
  name: ConnectionName.make("default"),
  integration: IntegrationSlug.make(integration),
  template: "oauth2",
  address: `tools.${integration}.org.default`,
  provider: "oauth",
  status: "connected"
})

const connections = [
  connection("linear"),
  {
    ...connection("mail"),
    status: "reauthorization_required" as const,
    error: "The mail service refused the saved login",
    failure: new NotFound({ resource: "connection", id: "mail" })
  }
].map((entry) => Schema.encodeSync(Connection)(entry))

const integrations = connections.map((entry) => ({
  slug: entry.integration,
  name: entry.integration,
  description: "",
  kind: "mcp",
  requiresAuthentication: true,
  authMethods: [],
  savedOAuthClients: [],
  connections: [entry],
  tools: [],
  eventTypes: []
}))

const Listed = Schema.fromJsonString(
  Schema.Struct({
    integrations: Schema.optional(Schema.Array(Schema.Json)),
    connections: Schema.optional(Schema.Array(Schema.Json))
  })
)

layer(testServices)("a connection that needs authorizing again", (it) => {
  const list = Effect.fn("list")(function* (command: string) {
    const url = yield* stubGateway((request) =>
      request.url.endsWith("/v1/integrations")
        ? Response.json({ integrations })
        : request.url.endsWith("/v1/connections")
          ? Response.json({ connections, subject: null })
          : new Response("", { status: 404 })
    )
    return yield* Schema.decodeUnknownEffect(Listed)((yield* runCli("i", [command], url)).stdout)
  })

  it.effect("does not hide the others from the list of connections, and says why", () =>
    Effect.gen(function* () {
      expect((yield* list("connections")).connections).toEqual(
        connections.map((entry) => ({ ...entry, owner: "shared" }))
      )
    })
  )

  it.effect("is counted in the list of integrations", () =>
    Effect.gen(function* () {
      expect((yield* list("integrations")).integrations).toEqual([
        { slug: "linear", kind: "mcp", name: "linear", connections: 1, reauthorizationRequired: 0 },
        { slug: "mail", kind: "mcp", name: "mail", connections: 0, reauthorizationRequired: 1 }
      ])
    })
  )
})
