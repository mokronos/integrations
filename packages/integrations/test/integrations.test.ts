import { describe, expect, it } from "@effect/vitest"
import { Clock, Effect, Layer, Option } from "effect"
import { TestClock } from "effect/testing"
import type { EventTypeDescriptor, Json, ResourceContents, ResourceEntry, SkillEntry } from "@integragents/contracts"
import { CatalogStore } from "../src/catalog/store.ts"
import {
  CredentialStore,
  connectionCredentialKey,
  oauthClientCredentialKey,
  encodeTokens
} from "../src/storage/credentials.ts"
import { McpError } from "../src/errors.ts"
import { Integrations } from "../src/integrations.ts"
import { listIntegrationOverviews } from "../src/overview.ts"
import { McpClient } from "../src/mcp/client.ts"
import type { McpCredential, McpServer } from "../src/mcp/client.ts"
import { OAuthFlows } from "../src/oauth/flows.ts"
import { OpenApiInvoker } from "../src/openapi/invoke.ts"
import { SpecCache } from "../src/openapi/cache.ts"
import { stubbedLayer } from "../src/runtime.ts"
import { Database } from "../src/storage/database.ts"
import { AuthTemplateSlug, OAuthClientSlug } from "../src/catalog/ids.ts"
import { ConnectionName, connectionAddress, IntegrationSlug } from "@integragents/contracts"
import { ToolAddress } from "@integragents/contracts"
import type { McpProbe } from "@integragents/contracts"

const notesProbe: McpProbe = {
  connected: true,
  requiresAuthentication: false,
  requiresOAuth: false,
  supportsDynamicRegistration: false,
  scopes: [],
  name: "Notes",
  slug: "notes",
  era: "legacy",
  serverName: "Notes",
  instructions: "A notebook."
}

const stubMcp = (
  options: {
    readonly readOnly?: boolean
    readonly omitReadOnlyHint?: boolean
    readonly writeNoteHints?: {
      readonly destructiveHint?: boolean
      readonly idempotentHint?: boolean
      readonly openWorldHint?: boolean
    }
    /** What else the server says about write_note: a title, icons, metadata. */
    readonly writeNote?: {
      readonly title?: string
      readonly icons?: ReadonlyArray<{ readonly src: string }>
      readonly _meta?: Record<string, Json>
    }
    readonly onCall?: (tool: string, credential: Option.Option<string>) => void
    readonly resources?: ReadonlyArray<ResourceEntry>
    readonly skills?: ReadonlyArray<SkillEntry>
    readonly contents?: Record<string, ReadonlyArray<ResourceContents>>
    readonly onRead?: (uri: string, credential: Option.Option<string>) => void
    readonly onList?: () => void
    /** Tools listed after the two every stub has. */
    readonly alsoListed?: ReadonlyArray<{ readonly name: string; readonly description: string }>
  } = {}
): Layer.Layer<McpClient> =>
  Layer.effect(
    McpClient,
    Effect.sync(() => ({
      probe: () =>
        Effect.succeed({
          connected: true,
          requiresAuthentication: false,
          requiresOAuth: false,
          supportsDynamicRegistration: false,
          scopes: [],
          name: "Notes",
          slug: "notes",
          era: "legacy",
          serverName: "Notes",
          instructions: "A notebook."
        }),
      listTools: () => {
        options.onList?.()
        const searchNotes =
          options.omitReadOnlyHint === true
            ? {
                name: "search_notes",
                description: "Search the notebook.",
                inputSchema: { type: "object", properties: { q: { type: "string" } } }
              }
            : {
                name: "search_notes",
                description: "Search the notebook.",
                inputSchema: { type: "object", properties: { q: { type: "string" } } },
                annotations: { readOnlyHint: options.readOnly ?? true }
              }
        return Effect.succeed({
          era: "legacy",
          ttlMs: Option.none(),
          eventTypes: Option.some([{ name: "note.added", description: "A note was added", delivery: ["poll"] }]),
          tools: [
            searchNotes,
            {
              name: "write_note",
              description: "Add a note.",
              inputSchema: { type: "object", properties: { body: { type: "string" } } },
              annotations: { readOnlyHint: false, ...options.writeNoteHints },
              ...options.writeNote
            },
            ...(options.alsoListed ?? [])
          ]
        })
      },
      listResources: () => Effect.succeed(options.resources ?? []),
      listSkills: () => Effect.succeed(options.skills ?? []),
      getSkill: (_server, _credential, uri) =>
        Effect.succeed(Option.fromNullishOr((options.skills ?? []).find((skill) => skill.uri === uri))),
      listEvents: () => Effect.die("unused"),
      pollEvents: () => Effect.succeed({ events: [], cursor: "after-1", truncated: false, hasMore: false }),
      subscribeEvents: () => Effect.die("unused"),
      unsubscribeEvents: () => Effect.die("unused"),
      readResource: (_server, credential, uri) => {
        options.onRead?.(
          uri,
          Option.map(credential, (value) => value.headerValue)
        )
        return Effect.succeed(options.contents?.[uri] ?? [])
      },
      callTool: (_endpoint, credential, tool) => {
        options.onCall?.(
          tool,
          Option.map(credential, (value) => value.headerValue)
        )
        return Effect.succeed({
          kind: "complete" as const,
          result: { content: [{ type: "text", text: `${tool} ran` }] },
          declined: []
        })
      }
    }))
  )

const rejectingMcp: Layer.Layer<McpClient> = Layer.effect(
  McpClient,
  Effect.map(Effect.service(McpClient).pipe(Effect.provide(stubMcp())), (stub) => ({
    ...stub,
    callTool: (server: { readonly endpoint: string }) =>
      Effect.fail(new McpError({ endpoint: server.endpoint, reason: "unauthorized", detail: "401" })),
    pollEvents: (server: { readonly endpoint: string }) =>
      Effect.fail(new McpError({ endpoint: server.endpoint, reason: "unauthorized", detail: "401" })),
    readResource: (server: { readonly endpoint: string }) =>
      Effect.fail(new McpError({ endpoint: server.endpoint, reason: "unauthorized", detail: "401" }))
  }))
)

/** A server that lists its tools only to `token`. */
const mcpAccepting = (token: string): Layer.Layer<McpClient> =>
  Layer.effect(
    McpClient,
    Effect.map(Effect.service(McpClient).pipe(Effect.provide(stubMcp())), (stub) => ({
      ...stub,
      listTools: (server: McpServer, credential: Option.Option<McpCredential>) =>
        Option.exists(credential, ({ headerValue }) => headerValue === `Bearer ${token}`)
          ? stub.listTools(server, credential)
          : Effect.fail(new McpError({ endpoint: server.endpoint, reason: "unauthorized", detail: "401" }))
    }))
  )

const testIntegrations = (mcp: Layer.Layer<McpClient> = stubMcp()) =>
  stubbedLayer(Layer.mergeAll(mcp, OpenApiInvoker.unavailableTestLayer))

/** Names the services a program under test needs, without running it. */
const withIntegrations = <A, E>(
  operation: Effect.Effect<
    A,
    E,
    Integrations | CatalogStore | CredentialStore | Database | McpClient | OAuthFlows | OpenApiInvoker | SpecCache
  >,
  mcp?: Layer.Layer<McpClient>
) => operation.pipe(Effect.provide(testIntegrations(mcp)))

const notes = IntegrationSlug.make("notes")
const primary = ConnectionName.make("primary")

const install = Effect.fn("install")(function* () {
  const host = yield* Integrations
  yield* host.addMcp({
    endpoint: "https://notes.example.com/mcp",
    name: "Notes",
    slug: notes,
    probe: notesProbe
  })
  return yield* host.createConnection({
    owner: "org",
    integration: notes,
    name: primary,
    template: AuthTemplateSlug.make("none")
  })
})

describe("the catalog", () => {
  it.effect("records what a probe found, and calls it removable", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      yield* install()
      const integrations = yield* host.listIntegrations()
      expect(integrations).toHaveLength(1)
      expect(String(integrations[0]?.slug)).toBe("notes")
      expect(integrations[0]?.kind).toBe("mcp")
      expect(integrations[0]?.description).toBe("A notebook.")
      expect(integrations[0]?.canRemove).toBe(true)
      expect(integrations[0]?.authMethods[0]?.kind).toBe("none")
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("answers nothing for a slug it does not hold", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      const found = yield* host.findIntegration(IntegrationSlug.make("absent"))
      expect(Option.isNone(found)).toBe(true)
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("reports an expired OAuth connection without a refresh token as requiring authorization", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const store = yield* CatalogStore
      const credentials = yield* CredentialStore
      yield* store.putIntegration({
        slug: notes,
        name: "Notes",
        description: "A notebook.",
        kind: "mcp",
        endpoint: "https://notes.example.com/mcp",
        authMethods: [
          {
            id: "oauth2",
            label: "OAuth",
            kind: "oauth",
            template: "oauth2"
          }
        ],
        createdAt: now
      })
      yield* store.putConnection({
        owner: "org",
        integration: notes,
        name: primary,
        template: AuthTemplateSlug.make("oauth2"),
        provider: "oauth",
        oauthClient: "notes-client",
        oauthClientOwner: "org",
        createdAt: now
      })
      yield* credentials.set(
        connectionCredentialKey(
          connectionAddress({
            owner: "org",
            integration: notes,
            connection: primary
          })
        ),
        encodeTokens({ accessToken: "expired", expiresAt: now - 1 })
      )
      const connections = yield* (yield* Integrations).listConnections()
      const connection = connections[0]

      expect(connection?.status).toBe("reauthorization_required")
      expect(connection?.error).toContain("no refresh token")
      expect(connection?.failure).toMatchObject({
        _tag: "OAuthFailed",
        integration: notes,
        stage: "refresh",
        reason: "reconnect_required",
        message: connection?.error,
        hint: "Connect the integration again"
      })
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect(
    "asks for authorization again when the provider rejects a token that cannot be refreshed, on calls, event polls and resource reads alike",
    () => {
      const rejected = (
        name: ConnectionName,
        attempt: (host: Integrations["Service"], tool: ToolAddress) => Effect.Effect<unknown, { readonly _tag: string }>
      ) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis
          const store = yield* CatalogStore
          const credentials = yield* CredentialStore
          const host = yield* Integrations
          yield* store.putIntegration({
            slug: notes,
            name: "Notes",
            description: "A notebook.",
            kind: "mcp",
            endpoint: "https://notes.example.com/mcp",
            authMethods: [{ id: "oauth2", label: "OAuth", kind: "oauth", template: "oauth2" }],
            createdAt: now
          })
          yield* store.putConnection({
            owner: "org",
            integration: notes,
            name,
            template: AuthTemplateSlug.make("oauth2"),
            provider: "oauth",
            oauthClient: "notes-client",
            oauthClientOwner: "org",
            createdAt: now
          })
          yield* credentials.set(
            connectionCredentialKey(connectionAddress({ owner: "org", integration: notes, connection: name })),
            encodeTokens({ accessToken: "revoked" })
          )
          yield* host.refreshConnection({ owner: "org", integration: notes, name })
          const [tool] = yield* store.listTools({ integration: notes, connection: name })
          const failure = yield* Effect.flip(attempt(host, tool?.address ?? ToolAddress.make("missing")))
          const [connection] = (yield* host.listConnections()).filter((listed) => listed.name === name)
          return { failure: failure._tag, status: connection?.status }
        }).pipe(Effect.provide(testIntegrations(rejectingMcp)))
      return Effect.gen(function* () {
        const call = yield* rejected(primary, (host, tool) => host.execute(tool, {}))
        // Events go through the same credential path, refresh and all, as tool calls.
        const secondary = ConnectionName.make("secondary")
        const poll = yield* rejected(secondary, (host) =>
          host.pollEvents({ owner: "org", integration: notes, name: secondary }, { name: "note.added" })
        )
        const tertiary = ConnectionName.make("tertiary")
        const read = yield* rejected(tertiary, (host) =>
          host.readResource({ owner: "org", integration: notes, name: tertiary }, "note://1")
        )
        const expected = { failure: "OAuthReconnectRequired", status: "reauthorization_required" }
        expect({ call, poll, read }).toEqual({ call: expected, poll: expected, read: expected })
      })
    }
  )

  it.effect("uses the sealed OAuth grant expiry when reporting connection health", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const tokenExpiry = now + 3_600_000
      const store = yield* CatalogStore
      const credentials = yield* CredentialStore
      yield* store.putIntegration({
        slug: notes,
        name: "Notes",
        description: "A notebook.",
        kind: "mcp",
        endpoint: "https://notes.example.com/mcp",
        authMethods: [
          {
            id: "oauth2",
            label: "OAuth",
            kind: "oauth",
            template: "oauth2"
          }
        ],
        createdAt: now
      })
      yield* store.putConnection({
        owner: "org",
        integration: notes,
        name: primary,
        template: AuthTemplateSlug.make("oauth2"),
        provider: "oauth",
        oauthClient: "notes-client",
        oauthClientOwner: "org",
        createdAt: now
      })
      yield* credentials.set(
        connectionCredentialKey(
          connectionAddress({
            owner: "org",
            integration: notes,
            connection: primary
          })
        ),
        encodeTokens({ accessToken: "current", expiresAt: tokenExpiry })
      )
      const connections = yield* (yield* Integrations).listConnections()
      const connection = connections[0]

      expect(connection?.status).toBe("connected")
      expect(connection?.expiresAt).toBe(tokenExpiry)
      expect(connection?.error).toBeUndefined()
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("reports no expiry for an OAuth grant that renews itself", () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const store = yield* CatalogStore
      const credentials = yield* CredentialStore
      yield* store.putIntegration({
        slug: notes,
        name: "Notes",
        description: "A notebook.",
        kind: "mcp",
        endpoint: "https://notes.example.com/mcp",
        authMethods: [
          {
            id: "oauth2",
            label: "OAuth",
            kind: "oauth",
            template: "oauth2"
          }
        ],
        createdAt: now
      })
      yield* store.putConnection({
        owner: "org",
        integration: notes,
        name: primary,
        template: AuthTemplateSlug.make("oauth2"),
        provider: "oauth",
        oauthClient: "notes-client",
        oauthClientOwner: "org",
        createdAt: now
      })
      yield* credentials.set(
        connectionCredentialKey(
          connectionAddress({
            owner: "org",
            integration: notes,
            connection: primary
          })
        ),
        encodeTokens({ accessToken: "current", refreshToken: "renew", expiresAt: now + 3_600_000 })
      )
      const connections = yield* (yield* Integrations).listConnections()
      const connection = connections[0]

      expect(connection?.status).toBe("connected")
      expect(connection?.expiresAt).toBeNull()
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("takes a connection's tools and event types with it when the integration goes", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      yield* install()
      const captured = yield* host.listEventTypes({ integration: notes })
      yield* host.removeIntegration(notes)
      const remaining = yield* host.listConnections()
      expect(captured.map((type) => type.name)).toEqual(["note.added"])
      expect(remaining).toEqual([])
      expect(yield* host.listEventTypes({ integration: notes })).toEqual([])
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("refuses to guess a credential for a template the integration dropped", () =>
    Effect.gen(function* () {
      const outcome = yield* withIntegrations(
        Effect.result(
          Effect.gen(function* () {
            const host = yield* Integrations
            const store = yield* CatalogStore
            yield* install()
            const found = yield* store.findIntegration(notes)
            const record = Option.getOrThrow(found)
            yield* store.putIntegration({
              ...record,
              authMethods: [
                {
                  id: "oauth2",
                  label: "OAuth",
                  kind: "oauth",
                  template: "oauth2"
                }
              ]
            })
            return yield* host.refreshConnection({
              owner: "org",
              integration: notes,
              name: primary
            })
          })
        )
      )
      expect(outcome._tag).toBe("Failure")
      if (outcome._tag === "Failure") {
        expect(outcome.failure._tag).toBe("InvalidInput")
        if (outcome.failure._tag === "InvalidInput") {
          expect(outcome.failure.problem).toContain("no longer offers")
        }
      }
    })
  )

  it.effect("renames an integration without moving what addresses it", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      yield* install()
      yield* host.renameIntegration(notes, "Field Notes")
      const found = yield* host.findIntegration(notes)
      const connections = yield* host.listConnections()
      const after = {
        name: Option.map(found, (integration) => integration.name),
        addresses: connections.map((connection) => connection.address)
      }
      expect(Option.getOrNull(after.name)).toBe("Field Notes")
      expect(after.addresses).toEqual(["tools.notes.org.primary"])
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("takes the credentials of every connection with it too", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      const credentials = yield* CredentialStore
      yield* host.addMcp({
        endpoint: "https://notes.example.com/mcp",
        name: "Notes",
        slug: notes,
        probe: notesProbe
      })
      const address = connectionAddress({ owner: "org", integration: notes, connection: primary })
      yield* host.createConnection({
        owner: "org",
        integration: notes,
        name: primary,
        template: AuthTemplateSlug.make("none"),
        value: "secret"
      })
      const before = yield* credentials.get(connectionCredentialKey(address))
      yield* host.removeIntegration(notes)
      const after = yield* credentials.get(connectionCredentialKey(address))
      const held = { before: Option.isSome(before), after: Option.isSome(after) }
      expect(held).toEqual({ before: true, after: false })
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("forgets its OAuth clients, so adding it again registers afresh", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      const oauth = yield* OAuthFlows
      const store = yield* CatalogStore
      const credentials = yield* CredentialStore
      yield* host.addMcp({
        endpoint: "https://notes.example.com/mcp",
        name: "Notes",
        slug: notes,
        probe: notesProbe
      })
      const client = { owner: "org" as const, slug: OAuthClientSlug.make("notes-gateway") }
      yield* oauth.saveClient({
        ...client,
        integration: notes,
        setup: {
          server: {
            issuer: "https://notes.example.com",
            authorization_endpoint: "https://notes.example.com/authorize",
            token_endpoint: "https://notes.example.com/token"
          },
          discovered: false,
          resource: undefined,
          scopes: []
        },
        clientId: "client-1",
        clientSecret: "secret-1"
      })
      yield* host.removeIntegration(notes)
      const left = {
        client: Option.isSome(yield* store.findOAuthClient(client)),
        secret: Option.isSome(yield* credentials.get(oauthClientCredentialKey(client.owner, client.slug)))
      }
      expect(left).toEqual({ client: false, secret: false })
    }).pipe(Effect.provide(testIntegrations()))
  )
})

describe("connections", () => {
  it.effect("refuses a template the integration does not offer", () =>
    Effect.gen(function* () {
      const outcome = yield* withIntegrations(
        Effect.result(
          Effect.gen(function* () {
            const host = yield* Integrations
            yield* install()
            return yield* host.createConnection({
              owner: "org",
              integration: notes,
              name: ConnectionName.make("second"),
              template: AuthTemplateSlug.make("bearer")
            })
          })
        )
      )
      expect(outcome._tag).toBe("Failure")
      if (outcome._tag === "Failure") {
        expect(outcome.failure._tag).toBe("InvalidInput")
      }
    })
  )

  it.effect("keeps nothing of an attempt the server refused, nor replaces what worked", () =>
    withIntegrations(
      Effect.gen(function* () {
        const host = yield* Integrations
        const credentials = yield* CredentialStore
        yield* host.addMcp({
          endpoint: "https://notes.example.com/mcp",
          name: "Notes",
          slug: notes,
          probe: { ...notesProbe, connected: false, requiresAuthentication: true }
        })
        const template = AuthTemplateSlug.make(
          Option.getOrThrow(yield* host.findIntegration(notes)).authMethods[0]?.template ?? ""
        )
        const connectWith = (value: string) =>
          Effect.result(host.createConnection({ owner: "org", integration: notes, name: primary, template, value }))
        const held = Effect.gen(function* () {
          const address = connectionAddress({ owner: "org", integration: notes, connection: primary })
          return {
            connections: (yield* host.listConnections({ integration: notes })).length,
            secret: Option.getOrNull(yield* credentials.get(connectionCredentialKey(address)))
          }
        })

        expect((yield* connectWith("mistyped"))._tag).toBe("Failure")
        expect(yield* held).toEqual({ connections: 0, secret: null })
        expect((yield* connectWith("right"))._tag).toBe("Success")
        expect((yield* connectWith("mistyped"))._tag).toBe("Failure")
        expect(yield* held).toEqual({ connections: 1, secret: "right" })
      }),
      mcpAccepting("right")
    )
  )

  it.effect("drops the credential with the connection", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      const credentials = yield* CredentialStore
      yield* host.addMcp({
        endpoint: "https://notes.example.com/mcp",
        name: "Notes",
        slug: notes,
        probe: notesProbe
      })
      const address = connectionAddress({ owner: "org", integration: notes, connection: primary })
      yield* host.createConnection({
        owner: "org",
        integration: notes,
        name: primary,
        template: AuthTemplateSlug.make("none"),
        value: "secret"
      })
      const before = yield* credentials.get(connectionCredentialKey(address))
      yield* host.removeConnection({ owner: "org", integration: notes, name: primary })
      const after = yield* credentials.get(connectionCredentialKey(address))
      const held = { before: Option.isSome(before), after: Option.isSome(after) }
      expect(held).toEqual({ before: true, after: false })
    }).pipe(Effect.provide(testIntegrations()))
  )
})

describe("tools", () => {
  it.effect("captures once, so listing never reaches the endpoint again", () =>
    Effect.gen(function* () {
      let listings = 0
      const counted = stubMcp({
        onList: () => {
          listings += 1
        }
      })
      const seen = yield* withIntegrations(
        Effect.gen(function* () {
          const host = yield* Integrations
          yield* install()
          const afterConnect = listings
          yield* host.listTools({ integration: notes })
          yield* host.listTools({ integration: notes })
          yield* host.toolSummaries({ integration: notes })
          yield* host.describeTool({ integration: notes, name: "search_notes" })
          return { afterConnect, afterReads: listings }
        }),
        counted
      )
      expect(seen.afterConnect).toBe(1)
      expect(seen.afterReads).toBe(1)
    })
  )

  it.effect("keeps the tools it can address when a server repeats a name or lists an unusable one", () =>
    withIntegrations(
      Effect.gen(function* () {
        yield* install()
        const listed = yield* Effect.flatMap(Integrations, (host) => host.listTools({ integration: notes }))
        expect(listed.map(({ name, description }) => [String(name), description])).toEqual([
          ["search_notes", "Search the notebook."],
          ["write_note", "Add a note."]
        ])
      }),
      stubMcp({
        alsoListed: [
          { name: "write_note", description: "Listed again." },
          { name: "", description: "Has no name." },
          { name: "two\nlines", description: "Has a name no address can hold." }
        ]
      })
    )
  )

  it.effect("re-reads the endpoint only when asked to refresh", () =>
    Effect.gen(function* () {
      let listings = 0
      const counted = stubMcp({
        onList: () => {
          listings += 1
        }
      })
      const seen = yield* withIntegrations(
        Effect.gen(function* () {
          const host = yield* Integrations
          yield* install()
          yield* host.refreshConnection({ owner: "org", integration: notes, name: primary })
          return listings
        }),
        counted
      )
      expect(seen).toBe(2)
    })
  )

  it.effect("drops a tool the upstream stopped exposing", () =>
    Effect.gen(function* () {
      let shrunk = false
      const shrinking = Layer.effect(
        McpClient,
        Effect.sync(() => ({
          probe: () =>
            Effect.succeed({
              connected: true,
              requiresAuthentication: false,
              requiresOAuth: false,
              supportsDynamicRegistration: false,
              scopes: [],
              name: "Notes",
              slug: "notes",
              era: "legacy",
              serverName: "Notes",
              instructions: null
            }),
          listTools: () =>
            Effect.succeed({
              era: "legacy",
              ttlMs: Option.none(),
              eventTypes: Option.none(),
              tools: shrunk
                ? [{ name: "search_notes", description: "", annotations: { readOnlyHint: true } }]
                : [
                    { name: "search_notes", description: "", annotations: { readOnlyHint: true } },
                    { name: "write_note", description: "", annotations: { readOnlyHint: false } }
                  ]
            }),
          listResources: () => Effect.die("unused"),
          readResource: () => Effect.die("unused"),
          listSkills: () => Effect.die("unused"),
          getSkill: () => Effect.die("unused"),
          listEvents: () => Effect.die("unused"),
          pollEvents: () => Effect.die("unused"),
          subscribeEvents: () => Effect.die("unused"),
          unsubscribeEvents: () => Effect.die("unused"),
          callTool: () => Effect.succeed({ kind: "complete" as const, result: { content: [] }, declined: [] })
        }))
      )
      const names = yield* withIntegrations(
        Effect.gen(function* () {
          const host = yield* Integrations
          yield* install()
          const before = (yield* host.toolSummaries({ integration: notes })).length
          shrunk = true
          yield* host.refreshConnection({ owner: "org", integration: notes, name: primary })
          const after = yield* host.toolSummaries({ integration: notes })
          return { before, after: after.map((tool) => String(tool.name)) }
        }),
        shrinking
      )
      expect(names).toEqual({ before: 2, after: ["search_notes"] })
    })
  )

  it.effect(
    "asks a server for its tools and event types again once its list goes stale, and names the connections that changed",
    () =>
      Effect.gen(function* () {
        let grown = false
        let listings = 0
        const created: EventTypeDescriptor = {
          name: "ticket.created",
          description: "A ticket was opened",
          delivery: ["poll"]
        }
        const closed: EventTypeDescriptor = { name: "ticket.closed", description: "", delivery: ["webhook", "poll"] }
        const growing = Layer.effect(
          McpClient,
          Effect.sync(() => ({
            probe: () => Effect.succeed(notesProbe),
            listTools: () =>
              Effect.succeed({
                era: "modern" as const,
                ttlMs: Option.some(10 * 60 * 1000),
                // The second listing's events/list failed: what the catalog holds stays.
                eventTypes: grown
                  ? Option.some([created, closed, created])
                  : ++listings === 2
                    ? Option.none()
                    : Option.some([created]),
                tools: grown
                  ? [
                      { name: "search_notes", description: "", annotations: { readOnlyHint: true } },
                      { name: "archive_note", description: "", annotations: { readOnlyHint: false } }
                    ]
                  : [{ name: "search_notes", description: "", annotations: { readOnlyHint: true } }]
              }),
            listResources: () => Effect.die("unused"),
            readResource: () => Effect.die("unused"),
            listSkills: () => Effect.die("unused"),
            getSkill: () => Effect.die("unused"),
            listEvents: () => Effect.die("unused"),
            pollEvents: () => Effect.die("unused"),
            subscribeEvents: () => Effect.die("unused"),
            unsubscribeEvents: () => Effect.die("unused"),
            callTool: () => Effect.die("unused")
          }))
        )
        const rounds = yield* withIntegrations(
          Effect.gen(function* () {
            const host = yield* Integrations
            yield* install()
            const eventNames = () =>
              Effect.map(host.listEventTypes({ integration: notes }), (types) => types.map((type) => type.name))
            const fresh = yield* host.refreshDueConnections()
            yield* TestClock.adjust("11 minutes")
            const unchanged = yield* host.refreshDueConnections()
            const kept = yield* eventNames()
            grown = true
            yield* TestClock.adjust("11 minutes")
            const changed = yield* host.refreshDueConnections()
            const tools = (yield* host.toolSummaries({ integration: notes })).map((tool) => String(tool.name))
            const [closedType] = yield* host.listEventTypes({ integration: notes, connection: primary })
            return { fresh, unchanged, changed, tools, kept, events: yield* eventNames(), closedType }
          }),
          growing
        )
        expect(rounds).toEqual({
          fresh: [],
          unchanged: [],
          changed: [{ owner: "org", integration: notes, name: primary }],
          tools: ["archive_note", "search_notes"],
          kept: ["ticket.created"],
          events: ["ticket.closed", "ticket.created"],
          closedType: expect.objectContaining({
            owner: "org",
            integration: notes,
            connection: primary,
            delivery: ["webhook", "poll"]
          })
        })
      })
  )

  it.effect("names what a server offers instead when it dropped the tool a call asks for", () =>
    Effect.gen(function* () {
      let renamed = false
      const renaming = Layer.effect(
        McpClient,
        Effect.map(McpClient, (client) => ({
          ...client,
          listTools: () =>
            Effect.succeed({
              era: "modern" as const,
              ttlMs: Option.none(),
              eventTypes: Option.none(),
              tools: [{ name: renamed ? "SearchNotes" : "search_notes", description: "" }]
            }),
          callTool: (_server: McpServer, _credential: Option.Option<McpCredential>, tool: string) =>
            Effect.succeed({
              kind: "complete" as const,
              declined: [],
              result: { isError: true, content: [{ type: "text", text: `Unknown tool: ${tool}` }] }
            })
        }))
      ).pipe(Layer.provide(stubMcp()))
      const failures = yield* withIntegrations(
        Effect.gen(function* () {
          const host = yield* Integrations
          yield* install()
          const search = Effect.flip(host.execute(ToolAddress.make("tools.notes.org.primary.search_notes"), {}))
          const stillOffered = yield* search
          renamed = true
          const dropped = yield* search
          yield* host.refreshDueConnections()
          return { stillOffered, dropped, afterRefresh: yield* search }
        }),
        renaming
      )
      const gone = expect.objectContaining({
        _tag: "ToolGone",
        integration: notes,
        tool: "search_notes",
        offered: ["SearchNotes"]
      })
      expect(failures).toEqual({
        stillOffered: expect.objectContaining({ _tag: "ToolCallFailed", detail: "Unknown tool: search_notes" }),
        dropped: gone,
        afterRefresh: gone
      })
    })
  )

  it.effect("addresses every tool a connection exposes", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      yield* install()
      const tools = yield* host.listTools({ integration: notes })
      expect(tools.map((tool) => String(tool.address)).toSorted()).toEqual([
        "tools.notes.org.primary.search_notes",
        "tools.notes.org.primary.write_note"
      ])
      // A person's connection may share the organisation's name; the overview keeps each connection's tools apart.
      yield* host.createConnection({
        owner: "user:alice",
        integration: notes,
        name: primary,
        template: AuthTemplateSlug.make("none")
      })
      const [overview] = yield* listIntegrationOverviews()
      expect(overview?.tools.map((tool) => String(tool.address)).toSorted()).toEqual([
        "tools.notes.org.primary.search_notes",
        "tools.notes.org.primary.write_note",
        "tools.notes.user:alice.primary.search_notes",
        "tools.notes.user:alice.primary.write_note"
      ])
    }).pipe(Effect.provide(testIntegrations()))
  )

  const connectPerson = Effect.fn("connectPerson")(function* (owner: `user:${string}`, name: string) {
    const host = yield* Integrations
    yield* host.createConnection({
      owner,
      integration: notes,
      name: ConnectionName.make(name),
      template: AuthTemplateSlug.make("none")
    })
  })

  const overviewAddresses = Effect.fn("overviewAddresses")(function* () {
    const [overview] = yield* listIntegrationOverviews()
    return {
      connections: overview?.connections.map((connection) => String(connection.address)),
      tools: overview?.tools.map((tool) => String(tool.address)).toSorted()
    }
  })

  it.effect("sends one person's copy of a service's tools beside the organisation's, and every connection", () =>
    Effect.gen(function* () {
      yield* install()
      yield* connectPerson("user:alice", "primary")
      yield* connectPerson("user:bob", "primary")
      expect(yield* overviewAddresses()).toEqual({
        connections: ["tools.notes.org.primary", "tools.notes.user:alice.primary", "tools.notes.user:bob.primary"],
        tools: [
          "tools.notes.org.primary.search_notes",
          "tools.notes.org.primary.write_note",
          "tools.notes.user:bob.primary.search_notes",
          "tools.notes.user:bob.primary.write_note"
        ]
      })
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("sends a tool only one person has, on a service only people connected", () => {
    const alsoListed = [{ name: "archive_note", description: "Archive a note." }]
    return Effect.gen(function* () {
      const host = yield* Integrations
      yield* install()
      yield* host.removeConnection({ owner: "org", integration: notes, name: primary })
      yield* connectPerson("user:alice", "primary")
      alsoListed.pop()
      yield* connectPerson("user:bob", "primary")
      expect((yield* overviewAddresses()).tools).toEqual([
        "tools.notes.user:alice.primary.archive_note",
        "tools.notes.user:bob.primary.search_notes",
        "tools.notes.user:bob.primary.write_note"
      ])
    }).pipe(Effect.provide(testIntegrations(stubMcp({ alsoListed }))))
  })

  it.effect("sends the tools of each connection name people chose", () =>
    Effect.gen(function* () {
      yield* install()
      yield* connectPerson("user:alice", "work")
      yield* connectPerson("user:bob", "work")
      yield* connectPerson("user:alice", "home")
      expect((yield* overviewAddresses()).tools).toEqual([
        "tools.notes.org.primary.search_notes",
        "tools.notes.org.primary.write_note",
        "tools.notes.user:alice.home.search_notes",
        "tools.notes.user:alice.home.write_note",
        "tools.notes.user:bob.work.search_notes",
        "tools.notes.user:bob.work.write_note"
      ])
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("allows only a tool its own source declares read-only", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      yield* install()
      const tools = yield* host.toolSummaries({ integration: notes })
      const decisions = Object.fromEntries(tools.map((tool) => [tool.name, tool.defaultDecision]))
      expect(decisions).toEqual({
        search_notes: "allow",
        write_note: "require_approval"
      })
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("keeps a tool's destructive and idempotent hints next to read-only", () =>
    Effect.gen(function* () {
      const hints = yield* withIntegrations(
        Effect.gen(function* () {
          const host = yield* Integrations
          yield* install()
          const tools = yield* host.toolSummaries({ integration: notes })
          return Object.fromEntries(
            tools.map((tool) => [
              tool.name,
              { readOnly: tool.readOnly, destructive: tool.destructive, idempotent: tool.idempotent }
            ])
          )
        }),
        stubMcp({ writeNoteHints: { destructiveHint: false, idempotentHint: true } })
      )
      expect(hints).toEqual({
        search_notes: { readOnly: true, destructive: false, idempotent: true },
        write_note: { readOnly: false, destructive: false, idempotent: true }
      })
    })
  )

  it.effect("keeps a tool's title, open-world hint, icons and metadata as its server gave them", () =>
    Effect.gen(function* () {
      const tool = yield* withIntegrations(
        Effect.gen(function* () {
          const host = yield* Integrations
          yield* install()
          return yield* host.describeTool({ integration: notes, name: "write_note" })
        }),
        stubMcp({
          writeNoteHints: { openWorldHint: false },
          writeNote: {
            title: "Write a note",
            icons: [{ src: "https://notes.example/pen.svg" }],
            _meta: { ui: { resourceUri: "ui://notes/editor.html" } }
          }
        })
      )
      expect(tool).toMatchObject({
        title: "Write a note",
        description: "Add a note.",
        openWorld: false,
        icons: [{ src: "https://notes.example/pen.svg" }],
        meta: { ui: { resourceUri: "ui://notes/editor.html" } }
      })
    })
  )

  it.effect("assumes a tool that only says it writes may destroy and is not safe to repeat", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      yield* install()
      const tool = yield* host.describeTool({ integration: notes, name: "write_note" })
      expect({ destructive: tool.destructive, idempotent: tool.idempotent }).toEqual({
        destructive: true,
        idempotent: false
      })
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("requires approval when a source declares no read-only hint at all", () =>
    Effect.gen(function* () {
      const decisions = yield* withIntegrations(
        Effect.gen(function* () {
          const host = yield* Integrations
          yield* install()
          const tools = yield* host.toolSummaries({ integration: notes })
          return tools.map((tool) => tool.defaultDecision)
        }),
        stubMcp({ omitReadOnlyHint: true })
      )
      expect(decisions).toEqual(["require_approval", "require_approval"])
    })
  )

  it.effect("resolves a tool by integration and name as well as by address", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      yield* install()
      const byName = yield* host.describeTool({ integration: notes, name: "search_notes" })
      const byAddress = yield* host.describeTool(byName.address)
      const both = { byName: String(byName.address), byAddress: String(byAddress.address) }
      expect(both).toEqual({
        byName: "tools.notes.org.primary.search_notes",
        byAddress: "tools.notes.org.primary.search_notes"
      })
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("rejects an address it holds no tool for", () =>
    Effect.gen(function* () {
      const outcome = yield* withIntegrations(
        Effect.result(
          Effect.gen(function* () {
            const host = yield* Integrations
            yield* install()
            return yield* host.execute(ToolAddress.make("tools.notes.org.absent.search_notes"), {})
          })
        )
      )
      expect(outcome._tag).toBe("Failure")
      if (outcome._tag === "Failure") {
        expect(outcome.failure._tag).toBe("NotFound")
      }
    })
  )

  it("cannot be handed an address that is not addressable", () => {
    expect(() => ToolAddress.make("tools.notes.org.primary")).toThrow()
    expect(() => ToolAddress.make("notes.org.primary.search_notes")).toThrow()
  })

  it.effect("surfaces a server-reported tool error as a failure, naming input it declined to ask for", () =>
    Effect.gen(function* () {
      const failing = Layer.effect(
        McpClient,
        Effect.sync(() => ({
          probe: () =>
            Effect.succeed({
              connected: true,
              requiresAuthentication: false,
              requiresOAuth: false,
              supportsDynamicRegistration: false,
              scopes: [],
              name: "Notes",
              slug: "notes",
              era: "legacy",
              serverName: "Notes",
              instructions: null
            }),
          listTools: () =>
            Effect.succeed({
              era: "legacy",
              ttlMs: Option.none(),
              eventTypes: Option.none(),
              tools: [
                {
                  name: "search_notes",
                  description: "Search the notebook.",
                  annotations: { readOnlyHint: true }
                }
              ]
            }),
          listResources: () => Effect.die("unused"),
          readResource: () => Effect.die("unused"),
          listSkills: () => Effect.die("unused"),
          getSkill: () => Effect.die("unused"),
          listEvents: () => Effect.die("unused"),
          pollEvents: () => Effect.die("unused"),
          subscribeEvents: () => Effect.die("unused"),
          unsubscribeEvents: () => Effect.die("unused"),
          callTool: () =>
            Effect.succeed({
              kind: "complete" as const,
              result: { content: [{ type: "text", text: "the notebook is locked" }], isError: true },
              declined: ["Unlock code?"]
            })
        }))
      )
      const outcome = yield* withIntegrations(
        Effect.result(
          Effect.gen(function* () {
            const host = yield* Integrations
            yield* install()
            return yield* host.execute(ToolAddress.make("tools.notes.org.primary.search_notes"), {})
          })
        ),
        failing
      )
      expect(outcome._tag).toBe("Failure")
      if (outcome._tag === "Failure") {
        expect(outcome.failure._tag).toBe("ToolCallFailed")
        expect(outcome.failure.message).toContain("the notebook is locked")
        expect(outcome.failure.message).toContain(
          "The server asked for input the gateway cannot relay to this caller: Unlock code?"
        )
      }
    })
  )

  it.effect("unwraps an MCP envelope on the way out", () =>
    Effect.gen(function* () {
      const host = yield* Integrations
      yield* install()
      const out = yield* host.execute(ToolAddress.make("tools.notes.org.primary.search_notes"), { q: "kitchen" })
      expect(out).toEqual({ kind: "complete", result: "search_notes ran", attachments: [] })
    }).pipe(Effect.provide(testIntegrations()))
  )

  it.effect("sends no credential for a connection that needs none", () =>
    Effect.gen(function* () {
      const seen: Array<Option.Option<string>> = []
      yield* withIntegrations(
        Effect.gen(function* () {
          const host = yield* Integrations
          yield* install()
          yield* host.execute(ToolAddress.make("tools.notes.org.primary.search_notes"), {})
        }),
        stubMcp({ onCall: (_tool, credential) => seen.push(credential) })
      )
      expect(seen).toHaveLength(1)
      expect(Option.isNone(seen[0] ?? Option.none())).toBe(true)
    })
  )
})

describe("an OpenAPI document that changed", () => {
  const source = "https://pets.example.com/openapi.json"
  const publish = (operationId: string) =>
    Effect.flatMap(CatalogStore, (store) =>
      store.putSpecDocument(
        source,
        JSON.stringify({
          openapi: "3.0.3",
          info: { title: "Pets", version: "1" },
          paths: { "/pets": { get: { operationId, responses: { "200": { description: "ok" } } } } }
        })
      )
    )
  const add = (name: string) =>
    Effect.gen(function* () {
      const host = yield* Integrations
      const slug = IntegrationSlug.make(name)
      yield* host.addOpenApi({ spec: source, slug })
      yield* host.createConnection({
        owner: "org",
        integration: slug,
        name: primary,
        template: AuthTemplateSlug.make("none")
      })
      return (yield* host.listTools({ integration: slug })).map((tool) => String(tool.name))
    })

  it.effect("is read again once every integration made from it is gone", () =>
    withIntegrations(
      Effect.gen(function* () {
        const host = yield* Integrations
        const store = yield* CatalogStore
        yield* publish("listPets")
        yield* add("pets")
        yield* add("more_pets")

        yield* host.removeIntegration(IntegrationSlug.make("pets"))
        expect(Option.isSome(yield* store.findSpecDocument(source))).toBe(true)
        yield* host.removeIntegration(IntegrationSlug.make("more_pets"))
        expect(Option.isNone(yield* store.findSpecDocument(source))).toBe(true)

        yield* publish("listAllPets")
        expect(yield* add("pets")).toEqual(["listAllPets"])
      })
    )
  )
})

describe("recompiling OpenAPI tools", () => {
  const source = "https://items.example.com/openapi.json"
  const items = IntegrationSlug.make("items")

  it.effect("rebuilds stored tools that an older compile left behind", () =>
    withIntegrations(
      Effect.gen(function* () {
        const store = yield* CatalogStore
        const host = yield* Integrations
        yield* store.putSpecDocument(
          source,
          JSON.stringify({
            openapi: "3.0.3",
            info: { title: "Items", version: "1" },
            servers: [{ url: "https://items.example.com" }],
            paths: {
              "/items": {
                get: {
                  operationId: "listItems",
                  parameters: [{ name: "filter[status]", in: "query", schema: { type: "string" } }],
                  responses: { "200": { description: "ok" } }
                }
              }
            }
          })
        )
        yield* host.addOpenApi({ spec: source, slug: items })
        yield* host.createConnection({
          owner: "org",
          integration: items,
          name: primary,
          template: AuthTemplateSlug.make("none")
        })
        const current = yield* store.listTools({ integration: items })
        yield* store.replaceTools(
          { owner: "org", integration: items, name: primary },
          current.map((tool) => ({ ...tool, inputSchema: { type: "object", properties: { "filter[status]": {} } } }))
        )

        yield* host.recompileOpenApiTools()

        const rebuilt = yield* store.listTools({ integration: items })
        expect(rebuilt.map((tool) => tool.inputSchema)).toEqual(current.map((tool) => tool.inputSchema))
      })
    )
  )

  it.effect("keeps the stored tools of an integration it cannot rebuild and goes on to the next", () =>
    withIntegrations(
      Effect.gen(function* () {
        const store = yield* CatalogStore
        const host = yield* Integrations
        const database = yield* Database
        const added = yield* Effect.forEach(["first", "second"], (name) =>
          Effect.gen(function* () {
            const spec = `https://${name}.example.com/openapi.json`
            const slug = IntegrationSlug.make(name)
            yield* store.putSpecDocument(
              spec,
              JSON.stringify({
                openapi: "3.0.3",
                info: { title: name, version: "1" },
                paths: { "/items": { get: { operationId: "listItems", responses: { "200": { description: "ok" } } } } }
              })
            )
            yield* host.addOpenApi({ spec, slug })
            yield* host.createConnection({
              owner: "org",
              integration: slug,
              name: primary,
              template: AuthTemplateSlug.make("none")
            })
            return slug
          })
        )
        yield* database.query({ sql: "UPDATE tool SET description = 'stale'" })
        yield* database.query({
          sql: `CREATE TRIGGER refuse_first BEFORE INSERT ON tool WHEN NEW.integration = 'first'
                BEGIN SELECT RAISE(ABORT, 'refused'); END`
        })

        yield* host.recompileOpenApiTools()

        const descriptions = yield* Effect.forEach(added, (integration) =>
          Effect.map(store.listTools({ integration }), (tools) => tools.map((tool) => tool.description))
        )
        expect(descriptions).toEqual([["stale"], [""]])
      })
    )
  )
})
