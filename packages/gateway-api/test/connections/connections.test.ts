/**
 * Connects the gateway to popular MCP servers the way a person does, from adding the URL to calling a tool through the
 * gateway's own MCP server. The services are simulated under their real addresses: recordings answer whatever can be
 * asked without an account, and strict stand-ins do the rest.
 */
import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { IntegrationDiscovery, OAuthSessionView } from "@integragents/contracts"
import { defaultLocalSubjectId } from "@integragents/gateway-core"
import { createGatewayService } from "../../src/index.ts"
import { temporaryDirectory, testEncryption, testServices } from "../fixtures.ts"
import { mcpClient, mcpText, profileWithKey } from "../http-support.ts"
import { oauthServices, openServices } from "./services.ts"
import { simulateService } from "./simulator.ts"
import type { ServiceBehavior, SimulatedService } from "./simulator.ts"

/** Reachable over public HTTPS, so providers can read its client metadata document, or on the person's own machine. */
const hosted = "https://gateway.example.com"
const local = "http://127.0.0.1:4788"

const gatewayFor = Effect.fnUntraced(function* (service: string, behavior: ServiceBehavior, address: string) {
  const home = yield* temporaryDirectory("gateway-connections-")
  let documents = (_url: string): Promise<Response> => Promise.reject(new Error("The gateway is not up yet"))
  const simulated = simulateService(service, behavior, (url) => documents(url))
  const gateway = yield* Effect.acquireRelease(
    Effect.promise(() =>
      createGatewayService({
        home,
        encryption: testEncryption,
        maintenance: false,
        localCallbackOrigin: address,
        connect: () => simulated.connect
      })
    ),
    (running) => Effect.promise(() => running.close())
  )
  documents = (url) => gateway.handle(new Request(url))
  const { key } = yield* profileWithKey(gateway.store, "assistant", [], defaultLocalSubjectId)

  const post = <A, I>(path: string, body: Schema.Json, answers: Schema.Codec<A, I, never, never>) =>
    Effect.promise(async () => {
      const response = await gateway.handle(
        new Request(`${address}${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${key.secret}`, "content-type": "application/json" },
          body: JSON.stringify(body)
        })
      )
      const answered = await response.json()
      return response.ok
        ? Schema.decodeUnknownSync(answers)(answered)
        : expect.fail(`${path} answered ${response.status}: ${JSON.stringify(answered)}`)
    })

  /** What the app sees and gets through the gateway's MCP server. */
  const ask = (tool: string) =>
    Effect.scoped(
      Effect.gen(function* () {
        const app = yield* mcpClient(gateway.handle, key.secret)
        const listed = yield* Effect.promise(() => app.listTools())
        expect(listed.tools.map(({ name }) => name)).toContain(tool)
        return mcpText(yield* Effect.promise(() => app.callTool({ name: tool, arguments: { greeting: "hello" } })))
      })
    )
  return { simulated, post, ask, handle: gateway.handle }
})

/** Follows the sign-in link as a browser does: to the provider, and from there back to the gateway. */
const signIn = (simulated: SimulatedService, handle: (request: Request) => Promise<Response>, link: string) =>
  Effect.promise(async () => {
    const provider = await simulated.connect(new URL(link), { method: "GET" })
    const back = provider.headers.get("location")
    if (back === null) return expect.fail(`The provider refused the sign-in: ${await provider.text()}`)
    const landed = await handle(new Request(back))
    expect(landed.status, await landed.clone().text()).toBe(200)
  })

const connect = Effect.fnUntraced(function* (
  { simulated, post, handle }: Effect.Success<ReturnType<typeof gatewayFor>>,
  behavior: ServiceBehavior
) {
  const added = yield* post("/v1/integrations/discover", { url: simulated.endpoint }, IntegrationDiscovery)
  expect(added.requiresAuthentication).toBe(true)
  expect(added.authMethods.map(({ kind }) => kind)).toContain("oauth")

  const slug = added.integration.slug
  let session = yield* post("/v1/connections/oauth", { integration: slug }, OAuthSessionView)
  if (behavior.ownApp !== undefined) {
    expect(session.state.status).toBe("needs-client")
    session = yield* post(`/v1/connections/oauth/${session.id}/client`, { ...behavior.ownApp }, OAuthSessionView)
  }
  if (session.state.status !== "pending") return expect.fail(`The sign-in is ${JSON.stringify(session.state)}`)
  yield* signIn(simulated, handle, session.state.authorizationUrl)
  return `${slug}__private__whoami`
})

describe.each([
  { where: "a hosted gateway", address: hosted },
  { where: "a gateway on this machine", address: local }
])("signing in to a popular MCP server from $where", { concurrent: true }, ({ address }) => {
  it.live.each(Object.entries(oauthServices))("%s", ([service, behavior]) =>
    Effect.gen(function* () {
      const gateway = yield* gatewayFor(service, behavior, address)
      const tool = yield* connect(gateway, behavior)
      expect(yield* gateway.ask(tool)).toBe("hello the signed-in account")

      const authorization = gateway.simulated.authorization
      if (authorization === undefined) return expect.fail(`${service} has no authorization server`)
      authorization.expireAccessTokens()
      expect(yield* gateway.ask(tool)).toBe("hello the signed-in account")
      expect(authorization.refreshes()).toBe(1)
      expect(authorization.registrations()).toBeLessThanOrEqual(1)

      authorization.revokeGrants()
      expect(yield* gateway.ask(tool)).toMatch(/sign in|authoriz|reconnect/i)
    }).pipe(Effect.provide(testServices))
  )
})

describe("MCP servers that ask for no account", { concurrent: true }, () => {
  it.live.each(Object.entries(openServices))("%s", ([service, behavior]) =>
    Effect.gen(function* () {
      const gateway = yield* gatewayFor(service, behavior, hosted)
      const added = yield* gateway.post(
        "/v1/integrations/discover",
        { url: gateway.simulated.endpoint },
        IntegrationDiscovery
      )
      expect(added.requiresAuthentication).toBe(false)
      expect(yield* gateway.ask(`${added.integration.slug}__whoami`)).toBe("hello someone signed out")
    }).pipe(Effect.provide(testServices))
  )
})
