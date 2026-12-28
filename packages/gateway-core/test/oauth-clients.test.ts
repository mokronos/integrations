import { describe, expect, it } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { IntegrationSlug } from "@integragents/contracts"
import type { AuthMethod } from "@integragents/contracts"
import {
  authorizeOAuthFlow,
  BlobStore,
  defaultUrlPolicy,
  Egress,
  integrationLayer,
  Integrations,
  temporarySqlLayer
} from "@integragents/integrations"
import { nativeConnect } from "@integragents/integrations/native-egress"
import { fakeAuthorizationServer } from "@integragents/integrations/test-oauth-server"
import type {
  FakeAuthorizationServer,
  FakeAuthorizationServerOptions
} from "@integragents/integrations/test-oauth-server"
import { prepareFlow, startRemoteAuthorization } from "../src/connection-oauth/flows.ts"
import { testEncryption } from "./fixtures.ts"

const services = integrationLayer({ encryption: testEncryption, blobs: BlobStore.sqlLayer }).pipe(
  Layer.provideMerge(Egress.layer(defaultUrlPolicy, nativeConnect(defaultUrlPolicy))),
  Layer.provide(temporarySqlLayer)
)

const oauthMethod = (fake: FakeAuthorizationServer): AuthMethod => ({
  id: "oauth2",
  label: "OAuth",
  kind: "oauth",
  template: "oauth2",
  oauth: { discoveryUrl: fake.endpoint }
})

const withServer = <A, E, R>(
  options: FakeAuthorizationServerOptions,
  use: (fake: FakeAuthorizationServer) => Effect.Effect<A, E, R>
) => Effect.scoped(Effect.flatMap(fakeAuthorizationServer(options), use))

const prepare = (fake: FakeAuthorizationServer, redirectUri: string, publicUrl?: string) =>
  prepareFlow(
    { integration: "provider", connection: "default", authMethod: oauthMethod(fake) },
    redirectUri,
    publicUrl
  ).pipe(Effect.map((prepared) => new URL(prepared.authorizationUrl).searchParams.get("client_id")))

describe("asking for one more scope", () => {
  for (const [client, supplied] of [
    ["a client the gateway registered", {}],
    ["a client a person supplied", { clientId: "manual", clientSecret: "manual-secret" }]
  ] as const) {
    it.effect(`keeps the scopes held through ${client} when the provider did not repeat them`, () =>
      withServer({ scopes: ["read", "write"] }, (fake) =>
        Effect.gen(function* () {
          const redirectUri = "https://gateway.example/v1/oauth/callback"
          const integrations = yield* Integrations
          yield* integrations.addMcp({
            endpoint: fake.endpoint,
            name: "Provider",
            slug: IntegrationSlug.make("provider"),
            probe: {
              connected: false,
              requiresAuthentication: true,
              requiresOAuth: true,
              supportsDynamicRegistration: true,
              scopes: [],
              name: "Provider",
              slug: "provider",
              era: null,
              serverName: null,
              instructions: null
            }
          })
          const authorize = (scopes: ReadonlyArray<string>, withClient: typeof supplied) => {
            const method = oauthMethod(fake)
            return prepareFlow(
              {
                integration: "provider",
                connection: "default",
                authMethod: { ...method, oauth: { ...method.oauth, scopes: [...scopes] } },
                ...withClient
              },
              redirectUri
            )
          }
          const first = yield* authorize(["read"], supplied)
          yield* authorizeOAuthFlow(new URLSearchParams({ code: "code-1", state: first.state, iss: fake.origin }))

          const [held] = yield* integrations.listConnections()
          expect(held?.oauthScope).toBe("read")

          const second = yield* authorize(["read", "write"], {})
          expect(new URL(second.authorizationUrl).searchParams.get("scope")).toBe("read write")
        })
      ).pipe(Effect.provide(services))
    )
  }
})

describe("choosing the OAuth client", () => {
  it.effect("registers once per redirect and reuses that client for the same redirect", () =>
    withServer({}, (fake) =>
      Effect.gen(function* () {
        const first = yield* prepare(fake, "http://127.0.0.1:4100/oauth/callback")
        const again = yield* prepare(fake, "http://127.0.0.1:4100/oauth/callback")
        const elsewhere = yield* prepare(fake, "http://127.0.0.1:4200/oauth/callback")
        expect({
          registrations: fake.registrations.map((registration) => registration["redirect_uris"]),
          reused: first === again,
          distinct: first !== elsewhere
        }).toEqual({
          registrations: [["http://127.0.0.1:4100/oauth/callback"], ["http://127.0.0.1:4200/oauth/callback"]],
          reused: true,
          distinct: true
        })
      })
    ).pipe(Effect.provide(services))
  )

  it.effect("registers as a native app for a redirect to this machine, and as a web app otherwise", () =>
    withServer({}, (fake) =>
      Effect.gen(function* () {
        yield* prepare(fake, "http://127.0.0.1:4100/oauth/callback")
        yield* prepare(fake, "https://gateway.example/v1/oauth/callback")
        expect(fake.registrations.map((registration) => registration["application_type"])).toEqual(["native", "web"])
      })
    ).pipe(Effect.provide(services))
  )

  it.effect("asks for a new client when the service moved to another authorization server", () =>
    withServer({}, (before) =>
      withServer({}, (after) =>
        Effect.gen(function* () {
          const redirectUri = "https://gateway.example/v1/oauth/callback"
          const connect = (fake: FakeAuthorizationServer, supplied: { readonly clientId?: string } = {}) =>
            prepareFlow(
              { integration: "provider", connection: "default", authMethod: oauthMethod(fake), ...supplied },
              redirectUri
            )
          yield* connect(before, { clientId: "made-at-the-old-server" })

          const refused = yield* Effect.flip(connect(after))

          expect(refused.reason).toBe("client_required")
          expect(refused.detail).toContain(before.origin)
          expect(refused.detail).toContain(after.origin)
        })
      )
    ).pipe(Effect.provide(services))
  )

  it.effect("uses its client metadata document instead of registering where the server accepts one", () =>
    withServer({ cimd: true }, (fake) =>
      Effect.gen(function* () {
        const clientId = yield* prepare(fake, "https://gateway.example/v1/oauth/callback", "https://gateway.example")
        expect({ clientId, registrations: fake.registrations.length }).toEqual({
          clientId: "https://gateway.example/v1/oauth/client-metadata.json",
          registrations: 0
        })
      })
    ).pipe(Effect.provide(services))
  )

  it.effect("registers where the host's public URL is out of the server's reach, though it accepts the document", () =>
    withServer({ cimd: true }, (fake) =>
      Effect.gen(function* () {
        yield* startRemoteAuthorization({
          integration: "provider",
          connection: "default",
          authMethod: oauthMethod(fake),
          publicUrl: "https://gateway.example",
          clientMetadataDocument: false
        })
        expect(fake.registrations.map((registration) => registration["redirect_uris"])).toEqual([
          ["https://gateway.example/v1/oauth/callback"]
        ])
      })
    ).pipe(Effect.provide(services))
  )

  it.effect("registers when the redirect is a loopback listener the metadata document cannot list", () =>
    withServer({ cimd: true }, (fake) =>
      Effect.gen(function* () {
        yield* prepare(fake, "http://127.0.0.1:4300/oauth/callback", "https://gateway.example")
        expect(fake.registrations.length).toBe(1)
      })
    ).pipe(Effect.provide(services))
  )
})
