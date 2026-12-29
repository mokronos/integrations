import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer, Option, Schema } from "effect"
import { ConnectionName, IntegrationSlug } from "@integragents/contracts"
import { loopbackServer } from "@integragents/contracts/test-fixtures"
import { AuthTemplateSlug, OAuthClientSlug } from "../src/catalog/ids.ts"
import { CatalogStore } from "../src/catalog/store.ts"
import { Egress } from "../src/egress/egress.ts"
import { nativeConnect } from "../src/egress/native.ts"
import { defaultUrlPolicy } from "../src/egress/url-policy.ts"
import type { OAuthError, StorageError } from "../src/errors.ts"
import { OAuthFlows } from "../src/oauth/flows.ts"
import type { OAuthMethodSettings, OAuthSetup } from "../src/oauth/flows.ts"
import { temporarySqlLayer } from "../src/runtime.ts"
import { CredentialStore } from "../src/storage/credentials.ts"
import { Database } from "../src/storage/database.ts"
import { createEncryption } from "../src/storage/encryption.ts"
import { fakeAuthorizationServer } from "./support/oauth-server.ts"
import type { FakeAuthorizationServer, FakeAuthorizationServerOptions } from "./support/oauth-server.ts"

const integration = IntegrationSlug.make("provider")
const connection = ConnectionName.make("default")
const slug = OAuthClientSlug.make("provider-client")
const redirectUri = "https://gateway.test/v1/oauth/callback"
const grant = { owner: "org" as const, integration, connection, clientOwner: "org" as const, client: slug }

const credentialStore = CredentialStore.sqlLayer(createEncryption(new Uint8Array(32).fill(7)))

const servicesWith = (credentials: typeof credentialStore) =>
  OAuthFlows.layer.pipe(
    Layer.provideMerge(CatalogStore.layer),
    Layer.provideMerge(
      Layer.mergeAll(Database.layer, credentials, Egress.layer(defaultUrlPolicy, nativeConnect(defaultUrlPolicy)))
    ),
    Layer.provide(temporarySqlLayer)
  )

const services = servicesWith(credentialStore)

const withServer = <A, E>(
  options: FakeAuthorizationServerOptions,
  use: (fake: FakeAuthorizationServer) => Effect.Effect<A, E, OAuthFlows | CatalogStore>
) => Effect.scoped(Effect.flatMap(fakeAuthorizationServer(options), use)).pipe(Effect.provide(services))

const startWith = Effect.fn("startWith")(function* (settings: OAuthMethodSettings, register: boolean) {
  const oauth = yield* OAuthFlows
  const setup = yield* oauth.discover(settings)
  yield* register
    ? oauth.registerClient({ owner: "org", slug, integration, setup, redirectUri })
    : oauth.saveClient({ owner: "org", slug, integration, setup, clientId: "manual", clientSecret: "manual-secret" })
  const started = yield* oauth.start({
    owner: "org",
    clientOwner: "org",
    client: slug,
    integration,
    connection,
    template: AuthTemplateSlug.make("oauth2"),
    redirectUri,
    scopes: setup.scopes
  })
  return { setup, authorization: new URL(started.authorizationUrl) }
})

const callbackFor = (authorization: URL, extra: Record<string, string> = {}) =>
  new URLSearchParams({
    code: "code-1",
    state: authorization.searchParams.get("state") ?? "",
    iss: new URL(authorization).origin,
    ...extra
  })

const connect = (fake: FakeAuthorizationServer) =>
  Effect.gen(function* () {
    const oauth = yield* OAuthFlows
    const store = yield* CatalogStore
    const { authorization } = yield* startWith({ discoveryUrl: fake.endpoint }, true)
    yield* oauth.complete(callbackFor(authorization))
    yield* store.putIntegration({
      slug: integration,
      name: "Provider",
      description: "",
      kind: "mcp",
      endpoint: fake.endpoint,
      authMethods: [],
      createdAt: 0
    })
    yield* store.putConnection({
      owner: "org",
      integration,
      name: connection,
      template: AuthTemplateSlug.make("oauth2"),
      provider: "oauth",
      oauthClient: slug,
      oauthClientOwner: "org",
      createdAt: 0
    })
  })

const reasonOf = (failure: OAuthError | StorageError): string =>
  failure._tag === "OAuthError" ? failure.reason : failure._tag

const refreshes = (fake: FakeAuthorizationServer) =>
  fake.tokenRequests.filter((request) => request.grant === "refresh_token").length

const decodeMethod = Schema.decodeUnknownSync(Schema.Struct({ method: Schema.String }))

/** A loopback server that answers with `answer`, and the paths and MCP methods it was asked for. */
const serverAnswering = Effect.fnUntraced(function* (
  answer: (path: string, method: string | undefined, origin: string) => Response
) {
  const asked: Array<string> = []
  const origin = yield* loopbackServer(async (request) => {
    const url = new URL(request.url)
    const method = request.method === "POST" ? decodeMethod(await request.json()).method : undefined
    asked.push(method ?? url.pathname)
    return answer(url.pathname, method, url.origin)
  })
  return { asked, origin }
})

const notFound = () => new Response("Not found", { status: 404 })
const pathMetadata = "/.well-known/oauth-protected-resource/mcp"
const rootMetadata = "/.well-known/oauth-protected-resource"

const publishedAt =
  (at: string, otherwise: (path: string, method: string | undefined, origin: string) => Response) =>
  (path: string, method: string | undefined, origin: string): Response => {
    switch (path) {
      case at:
        return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ["all"] })
      case "/.well-known/oauth-authorization-server":
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          code_challenge_methods_supported: ["S256"]
        })
      default:
        return otherwise(path, method, origin)
    }
  }

describe("discovery", () => {
  it.effect("follows the endpoint's challenge to its metadata and asks for the challenged scope", () =>
    withServer({}, (fake) =>
      Effect.gen(function* () {
        const setup = yield* (yield* OAuthFlows).discover({ discoveryUrl: fake.endpoint })
        expect({ resource: setup.resource, scopes: setup.scopes, issuer: setup.server.issuer }).toEqual({
          resource: fake.endpoint,
          scopes: ["read", "offline_access"],
          issuer: fake.origin
        })
      })
    )
  )

  it.effect("refuses metadata that claims to protect a different resource", () =>
    withServer({ resourcePath: "/elsewhere" }, (fake) =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip((yield* OAuthFlows).discover({ discoveryUrl: fake.endpoint }))
        expect(reasonOf(failure)).toBe("invalid_response")
      })
    )
  )

  it.live.each([
    {
      answer: "its web page",
      unknown: () => new Response("<html></html>", { headers: { "content-type": "text/html" } })
    },
    {
      answer: "an open event stream",
      unknown: () =>
        new Response(
          new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode("data: \n\n")) }),
          {
            headers: { "content-type": "text/event-stream" }
          }
        )
    },
    { answer: "a refusal", unknown: () => new Response(null, { status: 401 }) }
  ])("looks further for metadata where a server answers unknown paths with $answer", ({ unknown }) =>
    Effect.gen(function* () {
      const { origin } = yield* serverAnswering(
        publishedAt(rootMetadata, (_path, method) => (method === undefined ? unknown() : notFound()))
      )
      const setup = yield* (yield* OAuthFlows).discover({ discoveryUrl: `${origin}/mcp` })
      expect({ issuer: setup.server.issuer, scopes: setup.scopes }).toEqual({ issuer: origin, scopes: ["all"] })
    }).pipe(Effect.timeout("4 seconds"), Effect.provide(services))
  )

  it.effect("asks for metadata at the origin only when there is none for the endpoint's path", () =>
    Effect.gen(function* () {
      const oauth = yield* OAuthFlows
      const atPath = yield* serverAnswering(publishedAt(pathMetadata, notFound))
      const atRoot = yield* serverAnswering(publishedAt(rootMetadata, notFound))
      yield* oauth.discover({ discoveryUrl: `${atPath.origin}/mcp` })
      yield* oauth.discover({ discoveryUrl: `${atRoot.origin}/mcp` })
      expect([atPath, atRoot].map(({ asked }) => asked.includes(rootMetadata))).toEqual([false, true])
    }).pipe(Effect.provide(services))
  )

  it.effect("signs in at the authorization server an endpoint names now, not the one it named before", () =>
    Effect.gen(function* () {
      const oauth = yield* OAuthFlows
      const next = yield* serverAnswering(publishedAt(rootMetadata, notFound))
      let moved = false
      const { origin } = yield* serverAnswering((path, method, own) =>
        path === pathMetadata && moved
          ? Response.json({ resource: `${own}/mcp`, authorization_servers: [next.origin] })
          : publishedAt(pathMetadata, notFound)(path, method, own)
      )
      const issuer = Effect.map(oauth.discover({ discoveryUrl: `${origin}/mcp` }), ({ server }) => server.issuer)
      expect(yield* issuer).toBe(origin)
      moved = true
      expect(yield* issuer).toBe(next.origin)
    }).pipe(Effect.provide(services))
  )

  it.effect("reads the challenge of a server that lets anyone initialize and protects the rest", () =>
    Effect.gen(function* () {
      const { origin } = yield* serverAnswering(
        publishedAt(pathMetadata, (path, method) => {
          if (method === undefined) return new Response(null, { status: path === "/mcp" ? 405 : 404 })
          return method === "initialize"
            ? Response.json({ jsonrpc: "2.0", id: 1, result: {} })
            : new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer scope="read"' } })
        })
      )
      const setup = yield* (yield* OAuthFlows).discover({ discoveryUrl: `${origin}/mcp` })
      expect(setup.scopes).toEqual(["read"])
    }).pipe(Effect.provide(services))
  )

  it.effect("uses the endpoints 2025-03-26 names for a server that publishes no metadata", () =>
    Effect.gen(function* () {
      const { origin } = yield* serverAnswering((path) => {
        const status = path === "/mcp" ? 401 : path === "/authorize" ? 400 : 404
        return new Response(null, { status })
      })
      const { server } = yield* (yield* OAuthFlows).discover({ discoveryUrl: `${origin}/mcp` })
      expect(server).toMatchObject({
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`
      })
    }).pipe(Effect.provide(services))
  )

  it.effect("sends a server that speaks 2026-07-28 no initialize", () =>
    Effect.gen(function* () {
      const { asked, origin } = yield* serverAnswering((_path, method) =>
        method === undefined ? notFound() : Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } })
      )
      yield* Effect.flip((yield* OAuthFlows).discover({ discoveryUrl: `${origin}/mcp` }))
      expect(asked).toContain("tools/list")
      expect(asked).not.toContain("initialize")
    }).pipe(Effect.provide(services))
  )

  it.effect("finds an issuer with a path whose metadata is only at the OIDC location before that path", () =>
    withServer({ issuerPath: "/tenant" }, (fake) =>
      Effect.gen(function* () {
        const setup = yield* (yield* OAuthFlows).discover({ discoveryUrl: fake.endpoint })
        expect(setup.server.issuer).toBe(`${fake.origin}/tenant`)
      })
    )
  )

  it.effect.each([
    { challengeMethods: null, says: "nothing about PKCE" },
    { challengeMethods: ["plain"], says: "only the plain method" }
  ])("refuses an MCP server whose authorization server says $says", ({ challengeMethods }) =>
    withServer({ challengeMethods }, (fake) =>
      Effect.gen(function* () {
        const failure = yield* Effect.flip((yield* OAuthFlows).discover({ discoveryUrl: fake.endpoint }))
        expect(reasonOf(failure)).toBe("unsupported")
      })
    )
  )

  it.effect("takes an OAuth API at its published metadata, though that says nothing about PKCE", () =>
    withServer({ challengeMethods: null }, (fake) =>
      Effect.gen(function* () {
        const discoveryUrl = `${fake.origin}/.well-known/oauth-authorization-server`
        const setup = yield* (yield* OAuthFlows).discover({ discoveryUrl })
        expect(setup.server.issuer).toBe(fake.origin)
      })
    )
  )

  it.effect("never reaches a private address, configured or discovered", () =>
    Effect.gen(function* () {
      const oauth = yield* OAuthFlows
      const metadata = yield* Effect.flip(oauth.discover({ discoveryUrl: "http://169.254.169.254/latest" }))
      const configured = yield* Effect.flip(
        oauth.discover({
          authorizationUrl: "https://10.0.0.5/authorize",
          tokenUrl: "https://10.0.0.5/token"
        })
      )
      expect([metadata.reason, configured.reason]).toEqual(["destination_blocked", "destination_blocked"])
    }).pipe(Effect.provide(services))
  )
})

describe("registration and code exchange", () => {
  it.effect(
    "registers with the client authentication the server allows and uses it, even when registration answers 200",
    () =>
      withServer({ authMethods: ["client_secret_post"], registrationStatus: 200 }, (fake) =>
        Effect.gen(function* () {
          const oauth = yield* OAuthFlows
          const { authorization } = yield* startWith({ discoveryUrl: fake.endpoint }, true)
          yield* oauth.complete(callbackFor(authorization))
          const [token] = fake.tokenRequests
          expect({
            registered: fake.registrations[0]?.["token_endpoint_auth_method"],
            secretInBody: token?.body.get("client_secret"),
            authorization: token?.authorization
          }).toEqual({ registered: "client_secret_post", secretInBody: "secret-1", authorization: null })
        })
      )
  )

  it.effect("names a client over HTTP Basic the way a server that does not decode it can read", () =>
    withServer({ authMethods: ["client_secret_basic"] }, (fake) =>
      Effect.gen(function* () {
        const { authorization } = yield* startWith({ discoveryUrl: fake.endpoint }, true)
        yield* (yield* OAuthFlows).complete(callbackFor(authorization))
        expect(fake.tokenRequests[0]?.authorization).toBe(`Basic ${btoa("client-1:secret-1")}`)
      })
    )
  )

  it.effect("only asks for re-consent where the provider needs it for a refresh token", () =>
    withServer({}, (fake) =>
      Effect.gen(function* () {
        const { authorization: generic } = yield* startWith({ discoveryUrl: fake.endpoint }, true)
        const { authorization: google } = yield* startWith(
          {
            authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
            tokenUrl: "https://oauth2.googleapis.com/token"
          },
          false
        )
        expect([generic.searchParams.get("prompt"), google.searchParams.get("prompt")]).toEqual([null, "consent"])
      })
    )
  )

  it.effect("refuses a callback from another issuer and one carrying two states", () =>
    withServer({}, (fake) =>
      Effect.gen(function* () {
        const oauth = yield* OAuthFlows
        const first = yield* startWith({ discoveryUrl: fake.endpoint }, true)
        const forged = yield* Effect.flip(
          oauth.complete(callbackFor(first.authorization, { iss: "https://evil.test" }))
        )
        const second = yield* startWith({ discoveryUrl: fake.endpoint }, true)
        const doubled = callbackFor(second.authorization)
        doubled.append("state", "x".repeat(43))
        const ambiguous = yield* Effect.flip(oauth.complete(doubled))
        expect({
          forged: reasonOf(forged),
          ambiguous: reasonOf(ambiguous),
          exchanges: fake.tokenRequests.length
        }).toEqual({ forged: "invalid_response", ambiguous: "invalid_callback", exchanges: 0 })
      })
    )
  )

  it.effect.each([
    {
      names: "itself by a path on the site people sign in at",
      issuerOf: (origin: string) => `${origin}/tenant`,
      taken: true
    },
    { names: "another site", issuerOf: () => "https://evil.test", taken: false }
  ])("with only endpoints configured, a callback whose issuer names $names is taken: $taken", ({ issuerOf, taken }) =>
    withServer({}, (fake) =>
      Effect.gen(function* () {
        const { authorization } = yield* startWith(
          { authorizationUrl: `${fake.origin}/authorize`, tokenUrl: `${fake.origin}/token` },
          false
        )
        const callback = callbackFor(authorization, { iss: issuerOf(fake.origin) })
        const completed = yield* Effect.result((yield* OAuthFlows).complete(callback))
        expect({ taken: completed._tag === "Success", exchanges: fake.tokenRequests.length }).toEqual({
          taken,
          exchanges: taken ? 1 : 0
        })
      })
    )
  )

  it.effect("reports a refused exchange without the provider's own words", () =>
    withServer(
      {
        tokenFailure: { status: 400, body: { error: "invalid_grant", error_description: "leaked-detail-7781" } }
      },
      (fake) =>
        Effect.gen(function* () {
          const { authorization } = yield* startWith({ discoveryUrl: fake.endpoint }, true)
          const failure = yield* Effect.flip((yield* OAuthFlows).complete(callbackFor(authorization)))
          expect({ reason: reasonOf(failure), leaked: failure.message.includes("leaked-detail-7781") }).toEqual({
            reason: "invalid_grant",
            leaked: false
          })
        })
    )
  )

  it.effect("reads Slack's bot grant as a bearer token with space-separated scopes", () =>
    withServer({ slackEnvelope: true }, (fake) =>
      Effect.gen(function* () {
        const oauth = yield* OAuthFlows
        const { authorization } = yield* startWith({ discoveryUrl: fake.endpoint }, true)
        const completed = yield* oauth.complete(callbackFor(authorization))
        const access = yield* oauth.accessToken(grant)
        expect({ scope: Option.getOrUndefined(completed.scope), token: Option.getOrUndefined(access)?.value }).toEqual({
          scope: "chat:write channels:read",
          token: "xoxb-bot"
        })
      })
    )
  )
})

describe("refresh", () => {
  it.live("spends a rotating refresh token once, however many callers need a fresh token", () =>
    withServer({ refreshDelayMs: 150 }, (fake) =>
      Effect.gen(function* () {
        const oauth = yield* OAuthFlows
        yield* connect(fake)
        const tokens = yield* Effect.all(
          [
            oauth.accessToken(grant, { renew: true }),
            oauth.accessToken(grant, { renew: true }),
            oauth.accessToken(grant, { renew: true })
          ],
          { concurrency: "unbounded" }
        )
        const values = new Set(tokens.map((token) => Option.getOrUndefined(token)?.value))
        expect({ refreshes: refreshes(fake), distinct: values.size }).toEqual({ refreshes: 1, distinct: 1 })
      })
    )
  )

  it.live("does not spend a refresh token that another refresh replaced since it was read", () => {
    let beforeNextClaim: Effect.Effect<void> = Effect.void
    const raced = Layer.effect(
      CredentialStore,
      Effect.map(CredentialStore, (store) => ({
        ...store,
        claim: (...claim: Parameters<typeof store.claim>) =>
          Effect.suspend(() => {
            const first = beforeNextClaim
            beforeNextClaim = Effect.void
            return Effect.andThen(first, store.claim(...claim))
          })
      }))
    ).pipe(Layer.provide(credentialStore))
    return Effect.gen(function* () {
      const fake = yield* fakeAuthorizationServer({})
      const oauth = yield* OAuthFlows
      yield* connect(fake)
      beforeNextClaim = oauth.accessToken(grant, { renew: true }).pipe(Effect.orDie, Effect.asVoid)
      const late = yield* oauth.accessToken(grant, { renew: true })
      const next = yield* oauth.accessToken(grant)
      expect({ late: Option.getOrUndefined(late)?.value, refreshes: refreshes(fake) }).toEqual({
        late: Option.getOrUndefined(next)?.value,
        refreshes: 1
      })
    }).pipe(Effect.provide(servicesWith(raced)))
  })

  it.live("keeps a sign-in made while the provider was refusing the old one", () =>
    withServer({ refreshDelayMs: 150 }, (fake) =>
      Effect.gen(function* () {
        const oauth = yield* OAuthFlows
        yield* connect(fake)
        fake.liveRefreshTokens.clear()
        const calling = yield* Effect.forkChild(oauth.accessToken(grant, { renew: true }))
        yield* Effect.sleep("5 millis").pipe(Effect.repeat({ until: () => refreshes(fake) === 1 }))
        const { authorizationUrl } = yield* oauth.start({
          owner: "org",
          clientOwner: "org",
          client: slug,
          integration,
          connection,
          template: AuthTemplateSlug.make("oauth2"),
          redirectUri,
          scopes: []
        })
        yield* oauth.complete(callbackFor(new URL(authorizationUrl)))
        const access = yield* Fiber.join(calling)
        expect(access).toEqual(yield* oauth.accessToken(grant))
      })
    )
  )

  it.live("keeps the connection when the caller leaves while the provider answers", () =>
    withServer({ refreshDelayMs: 150 }, (fake) =>
      Effect.gen(function* () {
        const oauth = yield* OAuthFlows
        yield* connect(fake)
        const calling = yield* Effect.forkChild(oauth.accessToken(grant, { renew: true }))
        yield* Effect.sleep("5 millis").pipe(Effect.repeat({ until: () => refreshes(fake) === 1 }))
        yield* Fiber.interrupt(calling)
        const next = yield* oauth.accessToken(grant, { renew: true }).pipe(Effect.timeoutOption("2 seconds"))
        expect({ answered: Option.isSome(Option.flatten(next)), refreshes: refreshes(fake) }).toEqual({
          answered: true,
          refreshes: 2
        })
      })
    )
  )

  it.effect.each([
    { provider: "RFC 6749", refusedRefresh: { status: 400, body: { error: "invalid_grant" } } },
    { provider: "Slack", refusedRefresh: { status: 200, body: { ok: false, error: "invalid_refresh_token" } } },
    { provider: "GitHub", refusedRefresh: { status: 200, body: { error: "bad_refresh_token" } } }
  ])("stops asking once the provider refuses the grant the way $provider does", ({ refusedRefresh }) =>
    withServer({ refusedRefresh }, (fake) =>
      Effect.gen(function* () {
        const oauth = yield* OAuthFlows
        yield* connect(fake)
        fake.liveRefreshTokens.clear()
        const refused = yield* Effect.flip(oauth.accessToken(grant, { renew: true }))
        const after = yield* Effect.flip(oauth.accessToken(grant, { renew: true }))
        expect({ refused: reasonOf(refused), after: reasonOf(after), refreshes: refreshes(fake) }).toEqual({
          refused: "reconnect_required",
          after: "reconnect_required",
          refreshes: 1
        })
      })
    )
  )
})

describe("clients", () => {
  it.effect("says why a provider without endpoints cannot take a client", () =>
    Effect.gen(function* () {
      const oauth = yield* OAuthFlows
      const setup: OAuthSetup = {
        server: { issuer: "https://login.example.com" },
        resource: undefined,
        scopes: [],
        discovered: true
      }
      const refused = yield* Effect.flip(
        oauth.saveClient({ owner: "org", slug, integration, setup, clientId: "manual" })
      )
      expect(refused).toMatchObject({ _tag: "OAuthError", stage: "register", reason: "unsupported" })
    }).pipe(Effect.provide(services))
  )

  const change = {
    "a new secret": (oauth: OAuthFlows["Service"], setup: OAuthSetup, clientId: string) =>
      oauth.saveClient({ owner: "org", slug, integration, setup, clientId, clientSecret: "rotated" }),
    "a new client id": (oauth: OAuthFlows["Service"], setup: OAuthSetup) =>
      oauth.saveClient({ owner: "org", slug, integration, setup, clientId: "replacement", clientSecret: "secret" })
  }

  it.effect.each([
    { change: "a new secret", outcome: "connected" },
    { change: "a new client id", outcome: "reconnect_required" }
  ] as const)("keeps the grants of its connections through $change: $outcome", ({ change: kind, outcome }) =>
    withServer({}, (fake) =>
      Effect.gen(function* () {
        const oauth = yield* OAuthFlows
        const store = yield* CatalogStore
        yield* connect(fake)
        const client = Option.getOrThrow(yield* store.findOAuthClient({ owner: "org", slug }))
        const setup = yield* oauth.discover({ discoveryUrl: fake.endpoint })
        yield* change[kind](oauth, setup, client.clientId)
        const access = yield* Effect.result(oauth.accessToken(grant))
        expect({
          outcome: access._tag === "Success" ? "connected" : reasonOf(access.failure),
          refreshes: refreshes(fake)
        }).toEqual({ outcome, refreshes: 0 })
      })
    )
  )
})
