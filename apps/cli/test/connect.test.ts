import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { testServices } from "./fixtures.ts"
import { runCli, stubGateway } from "./stub-gateway.ts"

const integration = {
  slug: "mail",
  name: "Mail",
  description: "",
  kind: "mcp",
  requiresAuthentication: true,
  authMethods: [{ id: "oauth2", kind: "oauth", template: "oauth2", label: "OAuth" }],
  savedOAuthClients: [],
  connections: [],
  tools: [],
  eventTypes: []
}

const session = (status: number, state: Readonly<Record<string, string>>) =>
  Response.json({ id: "session", integration: "mail", connection: "private", state }, { status })

/** A gateway whose one service needs an OAuth client, which somebody registers at once. */
const gateway = stubGateway((request) => {
  switch (`${request.method} ${new URL(request.url).pathname}`) {
    case "GET /v1/integrations":
      return Response.json({ integrations: [integration], oauthCallbackUrl: "http://localhost/callback" })
    case "POST /v1/connections/oauth":
      return session(201, { status: "needs-client", setupUrl: "http://localhost/setup", guidance: "Register a client" })
    case "GET /v1/connections/oauth/session":
      return session(200, { status: "pending", authorizationUrl: "http://localhost/authorize" })
    default:
      return new Response("", { status: 404 })
  }
})

describe("i connect", { concurrent: true }, () => {
  it.live("that nobody finished says the authorization is what is missing once the client is registered", () =>
    Effect.gen(function* () {
      const args = ["connect", "mail", "--no-open", "--setup-timeout", "1"]
      const timedOut = yield* runCli("i", args, yield* gateway)

      expect(timedOut.stderr).toContain("http://localhost/authorize")
      expect(timedOut.stderr).toContain("OAuth authorization timed out")
      expect(timedOut.stderr).not.toContain("No OAuth client was registered")
    }).pipe(Effect.provide(testServices))
  )

  it.live("refuses a credential for the OAuth method --template names, rather than dropping it", () =>
    Effect.gen(function* () {
      const args = ["connect", "mail", "--no-open", "--template", "oauth2", "--credential-env", "MAIL_KEY"]
      const refused = yield* runCli("i", args, yield* gateway, { environment: { MAIL_KEY: "key" } })

      expect(JSON.parse(refused.stderr)).toMatchObject({ error: { _tag: "InvalidInput" } })
      expect(refused.exitCode).toBe(2)
    }).pipe(Effect.provide(testServices))
  )
})
