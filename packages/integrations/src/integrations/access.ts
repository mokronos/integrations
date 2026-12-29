import { Effect, Option, Schema } from "effect"
import { connectionAddress, customHeadersTemplate, InvalidInput, NotFound } from "@integragents/contracts"
import { OAuthReconnectRequired } from "@integragents/contracts"
import type { ClientCapabilityRequired, OAuthScopeRequired, ToolCallFailed, ToolGone } from "@integragents/contracts"
import type { AuthMethod, IntegrationSlug } from "@integragents/contracts"
import { findAuthMethod } from "../catalog/auth-methods.ts"
import type { ResolvedCredential } from "../catalog/auth-methods.ts"
import { OAuthClientSlug } from "../catalog/ids.ts"
import { CatalogStore } from "../catalog/store.ts"
import type { ConnectionRecord, ConnectionReference, IntegrationRecord } from "../catalog/store.ts"
import type {
  EventsRefused,
  InputAsked,
  InvocationError,
  McpError,
  OAuthError,
  SpecError,
  StorageError
} from "../errors.ts"
import type { McpCredential, McpServer } from "../mcp/client.ts"
import { OAuthFlows } from "../oauth/flows.ts"
import { connectionCredentialKey, CredentialStore } from "../storage/credentials.ts"

export type IntegrationFailure =
  | StorageError
  | NotFound
  | InvalidInput
  | SpecError
  | McpError
  | InputAsked
  | EventsRefused
  | OAuthError
  | ToolCallFailed
  | ToolGone
  | ClientCapabilityRequired
  | OAuthReconnectRequired
  | OAuthScopeRequired

export const requireMcpServer = Effect.fn("Integrations.requireMcpServer")(function* (integration: IntegrationRecord) {
  if (integration.endpoint === undefined) {
    return yield* new InvalidInput({
      field: "integration",
      problem: `${integration.slug} records no MCP endpoint`
    })
  }
  const server: McpServer = {
    endpoint: integration.endpoint,
    era: Option.fromNullishOr(integration.mcpEra)
  }
  return server
})

export const mcpCredential = (credential: Option.Option<ResolvedCredential>): Option.Option<McpCredential> =>
  Option.map(credential, (resolved) => {
    if (resolved.headers !== undefined) return resolved.headers
    const header = resolved.placements.find((placement) => placement.carrier === "header")
    return header === undefined
      ? { Authorization: `Bearer ${resolved.value}` }
      : { [header.name]: `${header.prefix}${resolved.value}` }
  })

const decodeHeaders = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)))

/** The headers the transport sets itself; another value would break the protocol or reach another server. */
const reservedHeader =
  /^(?:accept|connection|content-.*|host|keep-alive|last-event-id|mcp-.*|te|trailer|transfer-encoding|upgrade)$/i

const isHeader = ([name, value]: readonly [string, string]): boolean =>
  /^[!#$%&'*+.^_`|~\w-]+$/.test(name) &&
  !reservedHeader.test(name) &&
  value.trim().length > 0 &&
  /^[\t\x20-\x7e\x80-\xff]+$/.test(value)

/** What a stored secret is sent as under the method it was entered for. */
export const resolveSecret = (method: AuthMethod, secret: string): Effect.Effect<ResolvedCredential, InvalidInput> => {
  const placements = method.placements ?? []
  if (method.template !== customHeadersTemplate || method.kind !== "header") {
    return Effect.succeed({ value: secret, placements })
  }
  const headers = Option.getOrElse(decodeHeaders(secret), (): Record<string, string> => ({}))
  const entries = Object.entries(headers)
  const wrong = entries.find((entry) => !isHeader(entry))
  if (entries.length === 0) {
    return Effect.fail(new InvalidInput({ field: "values", problem: "pass each header by its name, with its value" }))
  }
  return wrong === undefined
    ? Effect.succeed({ value: secret, placements, headers })
    : Effect.fail(
        new InvalidInput({ field: "values", problem: `${wrong[0]} cannot be sent as a header, or has no usable value` })
      )
}

export const connectionAccess = Effect.gen(function* () {
  const store = yield* CatalogStore
  const credentials = yield* CredentialStore
  const oauth = yield* OAuthFlows

  const requireIntegration = Effect.fn("Integrations.requireIntegration")(function* (slug: IntegrationSlug) {
    const found = yield* store.findIntegration(slug)
    return yield* Option.match(found, {
      onNone: () => Effect.fail(new NotFound({ resource: "integration", id: slug })),
      onSome: Effect.succeed
    })
  })

  const requireConnection = Effect.fn("Integrations.requireConnection")(function* (reference: ConnectionReference) {
    const found = yield* store.listConnections({
      integration: reference.integration,
      owner: reference.owner,
      name: reference.name
    })
    const record = found[0]
    if (record === undefined) {
      const known = yield* store.listConnections({ integration: reference.integration, owner: reference.owner })
      return yield* new NotFound({
        resource: "connection",
        id: `${reference.integration}/${reference.name}`,
        known: known.map((connection) => connection.name)
      })
    }
    return record
  })

  const resolveCredential = Effect.fn("Integrations.resolveCredential")(function* (
    integration: IntegrationRecord,
    connection: ConnectionRecord,
    renew = false
  ) {
    const method = findAuthMethod(integration.authMethods, connection.template)
    if (Option.isNone(method)) {
      return yield* new InvalidInput({
        field: "connection",
        problem:
          `${connection.integration}/${connection.name} was authorized against the ` +
          `${connection.template} method, which ${connection.integration} no longer offers. ` +
          `Connect it again.`
      })
    }
    const { kind, placements = [] } = method.value
    if (kind === "none") return Option.none<ResolvedCredential>()

    if (kind === "oauth") {
      const client = connection.oauthClient
      const clientOwner = connection.oauthClientOwner
      if (client === undefined || clientOwner === undefined) {
        return yield* new InvalidInput({
          field: "connection",
          problem: `${connection.integration}/${connection.name} is an OAuth connection with no client recorded`
        })
      }
      const token = yield* oauth.accessToken(
        {
          owner: connection.owner,
          integration: connection.integration,
          connection: connection.name,
          clientOwner,
          client: OAuthClientSlug.make(client)
        },
        { renew }
      )
      return Option.map(token, (access) => ({ value: access.value, placements }))
    }

    const address = connectionAddress({
      owner: connection.owner,
      integration: connection.integration,
      connection: connection.name
    })
    const held = yield* credentials.get(connectionCredentialKey(address))
    return Option.isNone(held)
      ? Option.none<ResolvedCredential>()
      : Option.some(yield* resolveSecret(method.value, held.value))
  })

  /**
   * Runs `use` with the connection's credential. An OAuth token the provider
   * rejects is refreshed and tried once more; rejected again, the connection
   * is marked for reconnecting.
   */
  const withCredential = <A, E extends IntegrationFailure | InvocationError>(
    integration: IntegrationRecord,
    connection: ConnectionRecord,
    use: (credential: Option.Option<ResolvedCredential>) => Effect.Effect<A, E>
  ): Effect.Effect<A, IntegrationFailure | E> =>
    Effect.gen(function* () {
      const lapsed = () =>
        new OAuthReconnectRequired({ integration: connection.integration, connection: connection.name })
      const attempt = (renew: boolean) =>
        Effect.result(
          resolveCredential(integration, connection, renew).pipe(
            Effect.mapError((failure) =>
              failure._tag === "OAuthError" && failure.reason === "reconnect_required" ? lapsed() : failure
            ),
            Effect.flatMap(use)
          )
        )
      const first = yield* attempt(false)
      if (first._tag === "Success") return first.success
      if (connection.provider !== "oauth" || !rejectsCredential(first.failure)) return yield* Effect.fail(first.failure)
      const second = yield* attempt(true)
      if (second._tag === "Success") return second.success
      if (!rejectsCredential(second.failure)) return yield* Effect.fail(second.failure)
      yield* store.requireReconnect(
        { owner: connection.owner, integration: connection.integration, name: connection.name },
        "The provider rejected the connection's token even after a refresh"
      )
      return yield* lapsed()
    })

  /** Runs `use` against the integration's MCP server with the connection's own credential. */
  const withMcpServer = <A>(
    integration: IntegrationRecord,
    reference: ConnectionReference,
    use: (server: McpServer, credential: Option.Option<McpCredential>) => Effect.Effect<A, IntegrationFailure>
  ): Effect.Effect<A, IntegrationFailure> =>
    Effect.gen(function* () {
      const connection = yield* requireConnection(reference)
      const server = yield* requireMcpServer(integration)
      return yield* withCredential(integration, connection, (credential) => use(server, mcpCredential(credential)))
    })

  return { requireIntegration, requireConnection, resolveCredential, withCredential, withMcpServer }
})

/** The provider refused the credential itself, before doing anything, so asking again with a fresh token is safe. */
const rejectsCredential = (failure: IntegrationFailure | InvocationError): boolean =>
  (failure._tag === "McpError" && failure.reason === "unauthorized") ||
  (failure._tag === "InvocationError" && failure.status === 401)

export type ConnectionAccess = Effect.Success<typeof connectionAccess>
