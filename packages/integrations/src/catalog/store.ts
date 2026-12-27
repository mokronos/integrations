import { Context, Effect, Layer, Option, Predicate, Schema } from "effect"
import { Database, insertStatements } from "../storage/database.ts"
import type { SqlRow, SqlStatement, SqlValue } from "../storage/database.ts"
import { StorageError } from "../errors.ts"
import { AuthTemplateSlug, OAuthClientSlug, OAuthState } from "./ids.ts"
import {
  AuthMethod,
  ConnectionName,
  EventDeliveryMode,
  EventType,
  IntegrationKind,
  IntegrationSlug,
  ConnectionOwner,
  McpEra,
  ToolAddress,
  connectionAddress,
  whenPresent
} from "@integragents/contracts"
import type { Json } from "@integragents/contracts"
import { completeWith, shareDefinitions } from "../definitions.ts"
import { ToolListing } from "../tool.ts"
import type { Tool as IntegrationTool } from "../tool.ts"

export const IntegrationRecord = Schema.Struct({
  slug: IntegrationSlug,
  name: Schema.String,
  description: Schema.String,
  kind: IntegrationKind,
  endpoint: Schema.optional(Schema.String),
  mcpEra: Schema.optional(McpEra),
  specSource: Schema.optional(Schema.String),
  specFormat: Schema.optional(Schema.Literals(["openapi", "google-discovery"])),
  baseUrl: Schema.optional(Schema.String),
  displayUrl: Schema.optional(Schema.String),
  authMethods: Schema.Array(AuthMethod),
  createdAt: Schema.Number
})
export type IntegrationRecord = typeof IntegrationRecord.Type

export const ConnectionRecord = Schema.Struct({
  owner: ConnectionOwner,
  integration: IntegrationSlug,
  name: ConnectionName,
  template: AuthTemplateSlug,
  provider: Schema.String,
  identityLabel: Schema.optional(Schema.String),
  description: Schema.optional(Schema.String),
  oauthClient: Schema.optional(Schema.String),
  oauthClientOwner: Schema.optional(ConnectionOwner),
  oauthScope: Schema.optional(Schema.String),
  /** Why the provider stopped honouring this connection's grant; it stays unusable until authorized again. */
  reconnectReason: Schema.optional(Schema.String),
  createdAt: Schema.Number
})
export type ConnectionRecord = typeof ConnectionRecord.Type

export const ClientAuthMethod = Schema.Literals(["none", "client_secret_basic", "client_secret_post"])
export type ClientAuthMethod = typeof ClientAuthMethod.Type

export const OAuthClientRecord = Schema.Struct({
  owner: ConnectionOwner,
  slug: OAuthClientSlug,
  integration: IntegrationSlug,
  clientId: Schema.String,
  authorizationUrl: Schema.String,
  tokenUrl: Schema.String,
  registrationEndpoint: Schema.optional(Schema.String),
  issuer: Schema.optional(Schema.String),
  resource: Schema.optional(Schema.String),
  scopes: Schema.Array(Schema.String),
  tokenAuthMethod: Schema.optional(ClientAuthMethod),
  issParameterSupported: Schema.Boolean,
  secretExpiresAt: Schema.optional(Schema.Number)
})
export type OAuthClientRecord = typeof OAuthClientRecord.Type

export const OAuthFlowRecord = Schema.Struct({
  state: OAuthState,
  owner: ConnectionOwner,
  integration: IntegrationSlug,
  connection: ConnectionName,
  template: AuthTemplateSlug,
  clientOwner: ConnectionOwner,
  clientSlug: OAuthClientSlug,
  codeVerifier: Schema.String,
  redirectUri: Schema.String,
  resource: Schema.optional(Schema.String),
  scopes: Schema.Array(Schema.String),
  nonce: Schema.optional(Schema.String)
})
export type OAuthFlowRecord = typeof OAuthFlowRecord.Type

const nullable = (value: string | number | undefined): SqlValue => value ?? null

const text = (row: SqlRow, column: string): string => {
  const value = row[column]
  return Predicate.isString(value) ? value : String(value ?? "")
}

const optionalText = (row: SqlRow, column: string): string | undefined => {
  const value = row[column]
  return Predicate.isString(value) && value.length > 0 ? value : undefined
}

const number = (row: SqlRow, column: string): number => {
  const value = row[column]
  return Predicate.isNumber(value) ? value : Number(value ?? 0)
}

const optionalNumber = (row: SqlRow, column: string): number | undefined => {
  const value = row[column]
  return Predicate.isNumber(value) ? value : undefined
}

/** A 0/1 column that rows written before it existed leave empty. */
const optionalFlag = (row: SqlRow, column: string): boolean | undefined => {
  const value = optionalNumber(row, column)
  return value === undefined ? undefined : value === 1
}

const decodeJsonArray = <A>(schema: Schema.Codec<A>) => {
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(schema)))
  return (raw: string, column: string): Effect.Effect<ReadonlyArray<A>, StorageError> =>
    decode(raw.length === 0 ? "[]" : raw).pipe(
      Effect.mapError((cause) => new StorageError({ message: `Malformed ${column} column`, cause }))
    )
}

const decodeAuthMethods = decodeJsonArray(AuthMethod)
const decodeStrings = decodeJsonArray(Schema.String)

const decodeIntegrationRow = (row: SqlRow) =>
  Effect.gen(function* () {
    const authMethods = yield* decodeAuthMethods(text(row, "auth_methods"), "auth_methods")
    return yield* Schema.decodeUnknownEffect(IntegrationRecord)({
      slug: text(row, "slug"),
      name: text(row, "name"),
      description: text(row, "description"),
      kind: text(row, "kind"),
      ...whenPresent("endpoint", optionalText(row, "endpoint")),
      ...whenPresent("mcpEra", optionalText(row, "mcp_era")),
      ...whenPresent("specSource", optionalText(row, "spec_source")),
      ...whenPresent("specFormat", optionalText(row, "spec_format")),
      ...whenPresent("baseUrl", optionalText(row, "base_url")),
      ...whenPresent("displayUrl", optionalText(row, "display_url")),
      authMethods,
      createdAt: number(row, "created_at")
    }).pipe(
      Effect.mapError((cause) => new StorageError({ message: `Malformed integration row ${text(row, "slug")}`, cause }))
    )
  })

const decodeConnectionRow = (row: SqlRow) =>
  Schema.decodeUnknownEffect(ConnectionRecord)({
    owner: text(row, "owner"),
    integration: text(row, "integration"),
    name: text(row, "name"),
    template: text(row, "template"),
    provider: text(row, "provider"),
    ...whenPresent("identityLabel", optionalText(row, "identity_label")),
    ...whenPresent("description", optionalText(row, "description")),
    ...whenPresent("oauthClient", optionalText(row, "oauth_client")),
    ...whenPresent("oauthClientOwner", optionalText(row, "oauth_client_owner")),
    ...whenPresent("oauthScope", optionalText(row, "oauth_scope")),
    ...whenPresent("reconnectReason", optionalText(row, "reconnect_reason")),
    createdAt: number(row, "created_at")
  }).pipe(
    Effect.mapError((cause) => new StorageError({ message: `Malformed connection row ${text(row, "name")}`, cause }))
  )

const decodeOAuthClientRow = (row: SqlRow) =>
  Effect.gen(function* () {
    const scopes = yield* decodeStrings(text(row, "scopes"), "scopes")
    return yield* Schema.decodeUnknownEffect(OAuthClientRecord)({
      owner: text(row, "owner"),
      slug: text(row, "slug"),
      integration: text(row, "integration"),
      clientId: text(row, "client_id"),
      authorizationUrl: text(row, "authorization_url"),
      tokenUrl: text(row, "token_url"),
      ...whenPresent("registrationEndpoint", optionalText(row, "registration_endpoint")),
      ...whenPresent("issuer", optionalText(row, "issuer")),
      ...whenPresent("resource", optionalText(row, "resource")),
      scopes,
      ...whenPresent("tokenAuthMethod", optionalText(row, "token_auth_method")),
      issParameterSupported: number(row, "iss_parameter_supported") === 1,
      ...whenPresent("secretExpiresAt", optionalNumber(row, "secret_expires_at"))
    }).pipe(
      Effect.mapError(
        (cause) => new StorageError({ message: `Malformed oauth_client row ${text(row, "slug")}`, cause })
      )
    )
  })

const decodeJsonColumn = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Json))

/** Parsing makes plain JSON, so the documents a tool carries, by far most of its row, need no check of their own. */
const parsedColumn = (row: SqlRow, column: string, of: string): Effect.Effect<Json | undefined, StorageError> => {
  const raw = optionalText(row, column)
  if (raw === undefined) return Effect.succeed(undefined)
  return Effect.try({
    try: (): Json => JSON.parse(raw),
    catch: (cause) => new StorageError({ message: `Malformed ${column} for ${of}`, cause })
  })
}

const decodeToolListing = Schema.decodeUnknownEffect(ToolListing)

const listingColumns = `address, owner, integration, connection, name, title, description, read_only, destructive,
  idempotent, open_world, icons, meta, call, captured_at`

const decodeListingRow = (row: SqlRow): Effect.Effect<ToolListing, StorageError> =>
  Effect.gen(function* () {
    const address = text(row, "address")
    const call = yield* parsedColumn(row, "call", address)
    const icons = yield* parsedColumn(row, "icons", address)
    const meta = yield* parsedColumn(row, "meta", address)
    const readOnly = number(row, "read_only") === 1
    return yield* decodeToolListing({
      address,
      owner: text(row, "owner"),
      integration: text(row, "integration"),
      connection: text(row, "connection"),
      name: text(row, "name"),
      ...whenPresent("title", optionalText(row, "title")),
      description: text(row, "description"),
      readOnly,
      destructive: optionalFlag(row, "destructive") ?? !readOnly,
      idempotent: optionalFlag(row, "idempotent") ?? readOnly,
      openWorld: optionalFlag(row, "open_world") ?? true,
      ...whenPresent("icons", icons),
      ...whenPresent("meta", meta),
      call,
      capturedAt: number(row, "captured_at")
    }).pipe(Effect.mapError((cause) => new StorageError({ message: `Malformed tool row ${address}`, cause })))
  })

const sameRow = (left: SqlRow, right: SqlRow): boolean =>
  Object.keys(left).length === Object.keys(right).length &&
  Object.entries(left).every(([column, value]) => right[column] === value)

/**
 * Decodes tool rows, keeping what a row became for as long as the row reads the same: after one integration changed, a
 * catalog of hundreds of tools is read again without decoding the others.
 */
const makeListingDecoder = () => {
  const decoded = new Map<string, { readonly row: SqlRow; readonly tool: ToolListing }>()
  return {
    decode: (row: SqlRow): Effect.Effect<ToolListing, StorageError> => {
      const address = text(row, "address")
      const known = decoded.get(address)
      if (known !== undefined && sameRow(known.row, row)) return Effect.succeed(known.tool)
      return Effect.tap(decodeListingRow(row), (tool) => Effect.sync(() => decoded.set(address, { row, tool })))
    },
    /** Forgets the tools that are gone, given every row the filter finds. */
    keepOnly: (rows: ReadonlyArray<SqlRow>, filter: ToolFilter) => {
      const present = new Set(rows.map((row) => text(row, "address")))
      for (const [address, { tool }] of decoded) {
        const covered =
          (filter.integration === undefined || filter.integration === tool.integration) &&
          (filter.owner === undefined || filter.owner === tool.owner) &&
          (filter.connection === undefined || filter.connection === tool.connection)
        if (covered && !present.has(address)) decoded.delete(address)
      }
    }
  }
}

const decodeDelivery = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.NonEmptyArray(EventDeliveryMode)))

const decodeEventTypeRow = (row: SqlRow) =>
  Effect.gen(function* () {
    const label = `${text(row, "integration")}/${text(row, "connection")} event ${text(row, "name")}`
    const malformed = (column: string) => (cause: Schema.SchemaError) =>
      new StorageError({ message: `Malformed ${column} for ${label}`, cause })
    const optionalJson = (column: string) =>
      Effect.gen(function* () {
        const raw = optionalText(row, column)
        if (raw === undefined) return undefined
        return yield* decodeJsonColumn(raw).pipe(Effect.mapError(malformed(column)))
      })
    const delivery = yield* decodeDelivery(text(row, "delivery")).pipe(Effect.mapError(malformed("delivery")))
    const inputSchema = yield* optionalJson("input_schema")
    const payloadSchema = yield* optionalJson("payload_schema")
    const meta = yield* optionalJson("meta")
    return yield* Schema.decodeUnknownEffect(EventType)({
      owner: text(row, "owner"),
      integration: text(row, "integration"),
      connection: text(row, "connection"),
      name: text(row, "name"),
      description: text(row, "description"),
      delivery,
      ...whenPresent("inputSchema", inputSchema),
      ...whenPresent("payloadSchema", payloadSchema),
      ...whenPresent("meta", meta),
      capturedAt: number(row, "captured_at")
    }).pipe(Effect.mapError(malformed("row")))
  })

const decodeOAuthFlowRow = (row: SqlRow) =>
  Effect.gen(function* () {
    const scopes = yield* decodeStrings(text(row, "scopes"), "scopes")
    return yield* Schema.decodeUnknownEffect(OAuthFlowRecord)({
      state: text(row, "state"),
      owner: text(row, "owner"),
      integration: text(row, "integration"),
      connection: text(row, "connection"),
      template: text(row, "template"),
      clientOwner: text(row, "client_owner"),
      clientSlug: text(row, "client_slug"),
      codeVerifier: text(row, "code_verifier"),
      redirectUri: text(row, "redirect_uri"),
      ...whenPresent("resource", optionalText(row, "resource")),
      scopes,
      ...whenPresent("nonce", optionalText(row, "nonce"))
    }).pipe(Effect.mapError((cause) => new StorageError({ message: "Malformed oauth_flow row", cause })))
  })

export interface ToolFilter {
  readonly integration?: IntegrationSlug
  readonly owner?: ConnectionOwner
  readonly connection?: ConnectionName
}

export interface ConnectionReference {
  readonly owner: ConnectionOwner
  readonly integration: IntegrationSlug
  readonly name: ConnectionName
}

export interface ConnectionFilter {
  readonly integration?: IntegrationSlug
  readonly owner?: ConnectionOwner
  readonly name?: ConnectionName
}

const decodeConnectionReference = (row: SqlRow) =>
  Schema.decodeUnknownEffect(
    Schema.Struct({ owner: ConnectionOwner, integration: IntegrationSlug, name: ConnectionName })
  )(row).pipe(Effect.mapError((cause) => new StorageError({ message: "Malformed connection row", cause })))

/**
 * Names the code that writes tools into the catalog: different for every build that could compile a specification
 * differently. Without one, as in a source checkout, tools always count as written by another build.
 */
export const CatalogBuild = Context.Reference<string | undefined>("@integragents/integrations/CatalogBuild", {
  defaultValue: () => undefined
})

export class CatalogStore extends Context.Service<
  CatalogStore,
  {
    /**
     * A number that moves with every change this process makes to integrations, connections, clients and tools, so a host that keeps what it read can
     * tell when to read again. Read it before reading the catalog: a write during the read then still counts.
     */
    readonly revision: () => number
    readonly listIntegrations: () => Effect.Effect<ReadonlyArray<IntegrationRecord>, StorageError>
    readonly findIntegration: (slug: IntegrationSlug) => Effect.Effect<Option.Option<IntegrationRecord>, StorageError>
    readonly putIntegration: (record: IntegrationRecord) => Effect.Effect<void, StorageError>
    readonly renameIntegration: (slug: IntegrationSlug, name: string) => Effect.Effect<void, StorageError>
    readonly removeIntegration: (slug: IntegrationSlug) => Effect.Effect<void, StorageError>

    readonly listConnections: (
      filter?: ConnectionFilter
    ) => Effect.Effect<ReadonlyArray<ConnectionRecord>, StorageError>
    readonly putConnection: (record: ConnectionRecord) => Effect.Effect<void, StorageError>
    readonly removeConnection: (reference: {
      readonly owner: ConnectionOwner
      readonly integration: IntegrationSlug
      readonly name: ConnectionName
    }) => Effect.Effect<void, StorageError>
    readonly requireReconnect: (reference: ConnectionReference, reason: string) => Effect.Effect<void, StorageError>
    /** OpenAPI connections whose tools this build did not write. */
    readonly connectionsFromOtherBuilds: () => Effect.Effect<ReadonlyArray<ConnectionReference>, StorageError>
    /** When the connection's tool list is due to be asked for again. */
    readonly scheduleToolRefresh: (reference: ConnectionReference, at: number) => Effect.Effect<void, StorageError>
    /** MCP connections whose tool list is due, that still work. */
    readonly connectionsDueForRefresh: (now: number) => Effect.Effect<ReadonlyArray<ConnectionReference>, StorageError>

    readonly listOAuthClients: (
      integration: IntegrationSlug
    ) => Effect.Effect<ReadonlyArray<OAuthClientRecord>, StorageError>
    readonly findOAuthClient: (reference: {
      readonly owner: ConnectionOwner
      readonly slug: OAuthClientSlug
    }) => Effect.Effect<Option.Option<OAuthClientRecord>, StorageError>
    readonly putOAuthClient: (record: OAuthClientRecord) => Effect.Effect<void, StorageError>
    readonly removeOAuthClient: (reference: {
      readonly owner: ConnectionOwner
      readonly slug: OAuthClientSlug
    }) => Effect.Effect<void, StorageError>
    /** Every connection authorized through the client stays unusable until authorized again. */
    readonly requireReconnectThrough: (
      client: { readonly owner: ConnectionOwner; readonly slug: OAuthClientSlug },
      reason: string
    ) => Effect.Effect<void, StorageError>

    readonly putOAuthFlow: (record: OAuthFlowRecord) => Effect.Effect<void, StorageError>
    readonly takeOAuthFlow: (state: OAuthState) => Effect.Effect<Option.Option<OAuthFlowRecord>, StorageError>

    readonly listTools: (filter?: ToolFilter) => Effect.Effect<ReadonlyArray<IntegrationTool>, StorageError>
    /** Tools without their schemas, which is all it takes to list, search or allow them. */
    readonly listToolListings: (filter?: ToolFilter) => Effect.Effect<ReadonlyArray<ToolListing>, StorageError>
    readonly findTool: (address: ToolAddress) => Effect.Effect<Option.Option<IntegrationTool>, StorageError>
    readonly findTools: (
      addresses: ReadonlyArray<ToolAddress>
    ) => Effect.Effect<ReadonlyArray<IntegrationTool>, StorageError>
    readonly replaceTools: (
      connection: {
        readonly owner: ConnectionOwner
        readonly integration: IntegrationSlug
        readonly name: ConnectionName
      },
      tools: ReadonlyArray<IntegrationTool>
    ) => Effect.Effect<void, StorageError>

    /** The event types (MCP Events) connections' servers listed when their tools were last captured. */
    readonly listEventTypes: (filter?: ToolFilter) => Effect.Effect<ReadonlyArray<EventType>, StorageError>
    readonly replaceEventTypes: (
      connection: ConnectionReference,
      eventTypes: ReadonlyArray<EventType>
    ) => Effect.Effect<void, StorageError>

    readonly findSpecDocument: (source: string) => Effect.Effect<Option.Option<string>, StorageError>
    readonly putSpecDocument: (source: string, content: string) => Effect.Effect<void, StorageError>
    readonly removeSpecDocument: (source: string) => Effect.Effect<void, StorageError>
  }
>()("@integragents/integrations/CatalogStore") {
  static readonly layer: Layer.Layer<CatalogStore, never, Database> = Layer.effect(
    CatalogStore,
    Effect.gen(function* () {
      const database = yield* Database
      const build = (yield* CatalogBuild) ?? null
      let revision = 0
      /** What each connection's output schemas share, read once however many of its tools are described. */
      const completions = new Map<
        string,
        { readonly capturedAt: number; readonly complete: ReturnType<typeof completeWith> }
      >()
      // Also after a failed or interrupted write: whether it was committed is not known then.
      const written = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
        Effect.ensuring(
          effect,
          Effect.sync(() => {
            revision += 1
            completions.clear()
          })
        )
      /** A write of what the catalog does not show: pending flows, documents, when to look again. */
      const writeQuietly = (statement: SqlStatement) => Effect.asVoid(database.query(statement))
      const write = (statement: SqlStatement) => written(writeQuietly(statement))
      const batch = (statements: ReadonlyArray<SqlStatement>) => written(database.batch(statements))

      const listIntegrations = Effect.fn("CatalogStore.listIntegrations")(function* () {
        const rows = yield* database.query({
          sql: "SELECT * FROM integration ORDER BY name COLLATE NOCASE"
        })
        return yield* Effect.forEach(rows, decodeIntegrationRow)
      })

      const findIntegration = Effect.fn("CatalogStore.findIntegration")(function* (slug: IntegrationSlug) {
        const rows = yield* database.query({
          sql: "SELECT * FROM integration WHERE slug = ?",
          params: [slug]
        })
        const row = rows[0]
        if (row === undefined) return Option.none()
        return Option.some(yield* decodeIntegrationRow(row))
      })

      const putIntegration = Effect.fn("CatalogStore.putIntegration")((record: IntegrationRecord) =>
        write({
          sql: `INSERT INTO integration
                    (slug, name, description, kind, endpoint, mcp_era, spec_source, spec_format,
                     base_url, display_url, auth_methods, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(slug) DO UPDATE SET
                    name = excluded.name,
                    description = excluded.description,
                    kind = excluded.kind,
                    endpoint = excluded.endpoint,
                    mcp_era = excluded.mcp_era,
                    spec_source = excluded.spec_source,
                    spec_format = excluded.spec_format,
                    base_url = excluded.base_url,
                    display_url = excluded.display_url,
                    auth_methods = excluded.auth_methods`,
          params: [
            record.slug,
            record.name,
            record.description,
            record.kind,
            nullable(record.endpoint),
            nullable(record.mcpEra),
            nullable(record.specSource),
            nullable(record.specFormat),
            nullable(record.baseUrl),
            nullable(record.displayUrl),
            JSON.stringify(record.authMethods),
            record.createdAt
          ]
        })
      )

      const renameIntegration = Effect.fn("CatalogStore.renameIntegration")((slug: IntegrationSlug, name: string) =>
        write({
          sql: "UPDATE integration SET name = ? WHERE slug = ?",
          params: [name, slug]
        })
      )

      const removeIntegration = Effect.fn("CatalogStore.removeIntegration")((slug: IntegrationSlug) =>
        batch([
          { sql: "DELETE FROM tool WHERE integration = ?", params: [slug] },
          { sql: "DELETE FROM output_definition WHERE integration = ?", params: [slug] },
          { sql: "DELETE FROM event_type WHERE integration = ?", params: [slug] },
          { sql: "DELETE FROM connection WHERE integration = ?", params: [slug] },
          { sql: "DELETE FROM oauth_client WHERE integration = ?", params: [slug] },
          { sql: "DELETE FROM integration WHERE slug = ?", params: [slug] }
        ])
      )

      const listConnections = Effect.fn("CatalogStore.listConnections")(function* (filter: ConnectionFilter = {}) {
        const clauses: Array<string> = []
        const params: Array<SqlValue> = []
        if (filter.integration !== undefined) {
          clauses.push("integration = ?")
          params.push(filter.integration)
        }
        if (filter.owner !== undefined) {
          clauses.push("owner = ?")
          params.push(filter.owner)
        }
        if (filter.name !== undefined) {
          clauses.push("name = ?")
          params.push(filter.name)
        }
        const where = clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`
        const rows = yield* database.query({
          sql: `SELECT * FROM connection${where} ORDER BY integration, owner, name`,
          params
        })
        return yield* Effect.forEach(rows, decodeConnectionRow)
      })

      const putConnection = Effect.fn("CatalogStore.putConnection")((record: ConnectionRecord) =>
        write({
          sql: `INSERT INTO connection
                    (owner, integration, name, template, provider, identity_label,
                     description, oauth_client, oauth_client_owner, oauth_scope,
                     reconnect_reason, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(owner, integration, name) DO UPDATE SET
                    template = excluded.template,
                    provider = excluded.provider,
                    identity_label = excluded.identity_label,
                    description = excluded.description,
                    oauth_client = excluded.oauth_client,
                    oauth_client_owner = excluded.oauth_client_owner,
                    oauth_scope = excluded.oauth_scope,
                    reconnect_reason = excluded.reconnect_reason`,
          params: [
            record.owner,
            record.integration,
            record.name,
            record.template,
            record.provider,
            nullable(record.identityLabel),
            nullable(record.description),
            nullable(record.oauthClient),
            nullable(record.oauthClientOwner),
            nullable(record.oauthScope),
            nullable(record.reconnectReason),
            record.createdAt
          ]
        })
      )

      /** A connection's tools and event types leave with it, so none of them can be found or run any more. */
      const removeConnection = Effect.fn("CatalogStore.removeConnection")(
        (reference: {
          readonly owner: ConnectionOwner
          readonly integration: IntegrationSlug
          readonly name: ConnectionName
        }) =>
          batch([
            {
              sql: "DELETE FROM tool WHERE owner = ? AND integration = ? AND connection = ?",
              params: [reference.owner, reference.integration, reference.name]
            },
            {
              sql: "DELETE FROM output_definition WHERE owner = ? AND integration = ? AND connection = ?",
              params: [reference.owner, reference.integration, reference.name]
            },
            {
              sql: "DELETE FROM event_type WHERE owner = ? AND integration = ? AND connection = ?",
              params: [reference.owner, reference.integration, reference.name]
            },
            {
              sql: "DELETE FROM connection WHERE owner = ? AND integration = ? AND name = ?",
              params: [reference.owner, reference.integration, reference.name]
            }
          ])
      )

      const connectionKey = (reference: ConnectionReference): Array<SqlValue> => [
        reference.owner,
        reference.integration,
        reference.name
      ]

      const requireReconnect = Effect.fn("CatalogStore.requireReconnect")(
        (reference: ConnectionReference, reason: string) =>
          write({
            sql: "UPDATE connection SET reconnect_reason = ? WHERE owner = ? AND integration = ? AND name = ?",
            params: [reason, ...connectionKey(reference)]
          })
      )

      const scheduleToolRefresh = Effect.fn("CatalogStore.scheduleToolRefresh")(
        (reference: ConnectionReference, at: number) =>
          writeQuietly({
            sql: "UPDATE connection SET tools_refresh_at = ? WHERE owner = ? AND integration = ? AND name = ?",
            params: [at, ...connectionKey(reference)]
          })
      )

      const connectionsDueForRefresh = Effect.fn("CatalogStore.connectionsDueForRefresh")(function* (now: number) {
        const rows = yield* database.query({
          sql: `SELECT connection.owner, connection.integration, connection.name FROM connection
                  JOIN integration ON integration.slug = connection.integration
                 WHERE integration.kind = 'mcp' AND connection.reconnect_reason IS NULL
                   AND (connection.tools_refresh_at IS NULL OR connection.tools_refresh_at <= ?)`,
          params: [now]
        })
        return yield* Effect.forEach(rows, decodeConnectionReference)
      })

      const connectionsFromOtherBuilds = Effect.fn("CatalogStore.connectionsFromOtherBuilds")(function* () {
        const rows = yield* database.query({
          sql: `SELECT connection.owner, connection.integration, connection.name FROM connection
                  JOIN integration ON integration.slug = connection.integration
                 WHERE integration.kind = 'openapi'
                   AND (connection.tools_build IS NULL OR connection.tools_build IS NOT ?)`,
          params: [build]
        })
        return yield* Effect.forEach(rows, decodeConnectionReference)
      })

      const listOAuthClients = Effect.fn("CatalogStore.listOAuthClients")(function* (integration: IntegrationSlug) {
        const rows = yield* database.query({
          sql: "SELECT * FROM oauth_client WHERE integration = ?",
          params: [integration]
        })
        return yield* Effect.forEach(rows, decodeOAuthClientRow)
      })

      const findOAuthClient = Effect.fn("CatalogStore.findOAuthClient")(function* (reference: {
        readonly owner: ConnectionOwner
        readonly slug: OAuthClientSlug
      }) {
        const rows = yield* database.query({
          sql: "SELECT * FROM oauth_client WHERE owner = ? AND slug = ?",
          params: [reference.owner, reference.slug]
        })
        const row = rows[0]
        if (row === undefined) return Option.none()
        return Option.some(yield* decodeOAuthClientRow(row))
      })

      const removeOAuthClient = Effect.fn("CatalogStore.removeOAuthClient")(
        (reference: { readonly owner: ConnectionOwner; readonly slug: OAuthClientSlug }) =>
          write({
            sql: "DELETE FROM oauth_client WHERE owner = ? AND slug = ?",
            params: [reference.owner, reference.slug]
          })
      )

      const requireReconnectThrough = Effect.fn("CatalogStore.requireReconnectThrough")(
        (client: { readonly owner: ConnectionOwner; readonly slug: OAuthClientSlug }, reason: string) =>
          write({
            sql: `UPDATE connection SET reconnect_reason = ?
                   WHERE oauth_client_owner = ? AND oauth_client = ? AND reconnect_reason IS NULL`,
            params: [reason, client.owner, client.slug]
          })
      )

      const putOAuthClient = Effect.fn("CatalogStore.putOAuthClient")((record: OAuthClientRecord) =>
        write({
          sql: `INSERT INTO oauth_client
                    (owner, slug, integration, client_id, authorization_url, token_url,
                     registration_endpoint, issuer, resource, scopes, token_auth_method,
                     iss_parameter_supported, secret_expires_at, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(owner, slug) DO UPDATE SET
                    integration = excluded.integration,
                    client_id = excluded.client_id,
                    authorization_url = excluded.authorization_url,
                    token_url = excluded.token_url,
                    registration_endpoint = excluded.registration_endpoint,
                    issuer = excluded.issuer,
                    resource = excluded.resource,
                    scopes = excluded.scopes,
                    token_auth_method = excluded.token_auth_method,
                    iss_parameter_supported = excluded.iss_parameter_supported,
                    secret_expires_at = excluded.secret_expires_at`,
          params: [
            record.owner,
            record.slug,
            record.integration,
            record.clientId,
            record.authorizationUrl,
            record.tokenUrl,
            nullable(record.registrationEndpoint),
            nullable(record.issuer),
            nullable(record.resource),
            JSON.stringify(record.scopes),
            nullable(record.tokenAuthMethod),
            record.issParameterSupported ? 1 : 0,
            nullable(record.secretExpiresAt),
            Date.now()
          ]
        })
      )

      const putOAuthFlow = Effect.fn("CatalogStore.putOAuthFlow")((record: OAuthFlowRecord) =>
        writeQuietly({
          sql: `INSERT INTO oauth_flow
                    (state, owner, integration, connection, template, client_owner,
                     client_slug, code_verifier, redirect_uri, resource, scopes, nonce, created_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            record.state,
            record.owner,
            record.integration,
            record.connection,
            record.template,
            record.clientOwner,
            record.clientSlug,
            record.codeVerifier,
            record.redirectUri,
            nullable(record.resource),
            JSON.stringify(record.scopes),
            nullable(record.nonce),
            Date.now()
          ]
        })
      )

      const takeOAuthFlow = Effect.fn("CatalogStore.takeOAuthFlow")(function* (state: OAuthState) {
        const rows = yield* database.query({
          sql: "DELETE FROM oauth_flow WHERE state = ? RETURNING *",
          params: [state]
        })
        const row = rows[0]
        if (row === undefined) return Option.none()
        return Option.some(yield* decodeOAuthFlowRow(row))
      })

      const whereCaptured = (filter: ToolFilter) => {
        const clauses: Array<string> = []
        const params: Array<SqlValue> = []
        if (filter.integration !== undefined) {
          clauses.push("integration = ?")
          params.push(filter.integration)
        }
        if (filter.owner !== undefined) {
          clauses.push("owner = ?")
          params.push(filter.owner)
        }
        if (filter.connection !== undefined) {
          clauses.push("connection = ?")
          params.push(filter.connection)
        }
        return { where: clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`, params }
      }

      const listingRows = makeListingDecoder()

      const listToolListings = Effect.fn("CatalogStore.listToolListings")(function* (filter: ToolFilter = {}) {
        const { where, params } = whereCaptured(filter)
        const rows = yield* database.query({
          sql: `SELECT ${listingColumns} FROM tool${where} ORDER BY integration, owner, connection, name`,
          params
        })
        listingRows.keepOnly(rows, filter)
        return yield* Effect.forEach(rows, listingRows.decode)
      })

      const completionFor = Effect.fnUntraced(function* (tool: ToolListing) {
        const key = connectionAddress(tool)
        const known = completions.get(key)
        if (known?.capturedAt === tool.capturedAt) return known.complete
        const rows = yield* database.query({
          sql: "SELECT name, schema FROM output_definition WHERE integration = ? AND owner = ? AND connection = ?",
          params: [tool.integration, tool.owner, tool.connection]
        })
        const definitions = yield* Effect.forEach(rows, (row) =>
          Effect.map(
            parsedColumn(row, "schema", `${key} ${text(row, "name")}`),
            (schema) => [text(row, "name"), schema ?? null] as const
          )
        )
        const complete = completeWith(Object.fromEntries(definitions))
        completions.set(key, { capturedAt: tool.capturedAt, complete })
        return complete
      })

      const decodeToolRow = Effect.fnUntraced(function* (row: SqlRow) {
        const listing = yield* decodeListingRow(row)
        const inputSchema = yield* parsedColumn(row, "input_schema", listing.address)
        const outputSchema = yield* parsedColumn(row, "output_schema", listing.address)
        const shares = number(row, "output_shares") === 1
        return {
          ...listing,
          ...whenPresent("inputSchema", inputSchema),
          ...whenPresent(
            "outputSchema",
            outputSchema !== undefined && shares ? (yield* completionFor(listing))(outputSchema) : outputSchema
          )
        }
      })

      const listTools = Effect.fn("CatalogStore.listTools")(function* (filter: ToolFilter = {}) {
        const { where, params } = whereCaptured(filter)
        const rows = yield* database.query({
          sql: `SELECT * FROM tool${where} ORDER BY integration, owner, connection, name`,
          params
        })
        return yield* Effect.forEach(rows, decodeToolRow)
      })

      const listEventTypes = Effect.fn("CatalogStore.listEventTypes")(function* (filter: ToolFilter = {}) {
        const { where, params } = whereCaptured(filter)
        const rows = yield* database.query({
          sql: `SELECT * FROM event_type${where} ORDER BY integration, owner, connection, name`,
          params
        })
        return yield* Effect.forEach(rows, decodeEventTypeRow)
      })

      const replaceEventTypes = Effect.fn("CatalogStore.replaceEventTypes")(
        (connection: ConnectionReference, eventTypes: ReadonlyArray<EventType>) =>
          batch([
            {
              sql: "DELETE FROM event_type WHERE owner = ? AND integration = ? AND connection = ?",
              params: [connection.owner, connection.integration, connection.name]
            },
            ...insertStatements(
              `event_type (integration, owner, connection, name, description, delivery,
                           input_schema, payload_schema, meta, captured_at)`,
              eventTypes.map((eventType) => [
                connection.integration,
                connection.owner,
                connection.name,
                eventType.name,
                eventType.description,
                JSON.stringify(eventType.delivery),
                nullable(eventType.inputSchema === undefined ? undefined : JSON.stringify(eventType.inputSchema)),
                nullable(eventType.payloadSchema === undefined ? undefined : JSON.stringify(eventType.payloadSchema)),
                nullable(eventType.meta === undefined ? undefined : JSON.stringify(eventType.meta)),
                eventType.capturedAt
              ])
            )
          ])
      )

      const findTools = Effect.fn("CatalogStore.findTools")(function* (addresses: ReadonlyArray<ToolAddress>) {
        const rows = yield* database.query({
          sql: "SELECT * FROM tool WHERE address IN (SELECT value FROM json_each(?))",
          params: [JSON.stringify(addresses)]
        })
        return yield* Effect.forEach(rows, decodeToolRow)
      })

      const findTool = Effect.fn("CatalogStore.findTool")(function* (address: ToolAddress) {
        return Option.fromNullishOr((yield* findTools([address]))[0])
      })

      const replaceTools = Effect.fn("CatalogStore.replaceTools")((
        connection: ConnectionReference,
        tools: ReadonlyArray<IntegrationTool>
      ) => {
        const outputs = shareDefinitions(tools.map((tool) => tool.outputSchema))
        const output = (index: number) => outputs.schemas[index]
        const params = [connection.owner, connection.integration, connection.name]
        return batch([
          { sql: "DELETE FROM tool WHERE owner = ? AND integration = ? AND connection = ?", params },
          { sql: "DELETE FROM output_definition WHERE owner = ? AND integration = ? AND connection = ?", params },
          ...insertStatements(
            "output_definition (integration, owner, connection, name, schema)",
            Object.entries(outputs.definitions).map(([name, schema]) => [
              connection.integration,
              connection.owner,
              connection.name,
              name,
              JSON.stringify(schema)
            ])
          ),
          ...insertStatements(
            `tool (address, owner, integration, connection, name, title, description,
                     read_only, destructive, idempotent, open_world, icons, meta,
                     input_schema, output_schema, output_shares, call, captured_at)`,
            tools.map((tool, index) => [
              tool.address,
              tool.owner,
              tool.integration,
              tool.connection,
              tool.name,
              nullable(tool.title),
              tool.description,
              tool.readOnly ? 1 : 0,
              tool.destructive ? 1 : 0,
              tool.idempotent ? 1 : 0,
              tool.openWorld ? 1 : 0,
              nullable(tool.icons === undefined ? undefined : JSON.stringify(tool.icons)),
              nullable(tool.meta === undefined ? undefined : JSON.stringify(tool.meta)),
              nullable(tool.inputSchema === undefined ? undefined : JSON.stringify(tool.inputSchema)),
              nullable(output(index)?.schema === undefined ? undefined : JSON.stringify(output(index)?.schema)),
              output(index)?.shares === true ? 1 : 0,
              JSON.stringify(tool.call),
              tool.capturedAt
            ])
          ),
          {
            sql: "UPDATE connection SET tools_build = ? WHERE owner = ? AND integration = ? AND name = ?",
            params: [build, ...params]
          }
        ])
      })

      const findSpecDocument = Effect.fn("CatalogStore.findSpecDocument")(function* (source: string) {
        const rows = yield* database.query({
          sql: "SELECT content FROM spec_document WHERE source = ?",
          params: [source]
        })
        const row = rows[0]
        return row === undefined ? Option.none() : Option.some(text(row, "content"))
      })

      const putSpecDocument = Effect.fn("CatalogStore.putSpecDocument")((source: string, content: string) =>
        writeQuietly({
          sql: `INSERT INTO spec_document (source, content, fetched_at)
                  VALUES (?, ?, ?)
                  ON CONFLICT(source) DO UPDATE SET
                    content = excluded.content,
                    fetched_at = excluded.fetched_at`,
          params: [source, content, Date.now()]
        })
      )

      const removeSpecDocument = Effect.fn("CatalogStore.removeSpecDocument")((source: string) =>
        writeQuietly({ sql: "DELETE FROM spec_document WHERE source = ?", params: [source] })
      )

      return {
        revision: () => revision,
        listIntegrations,
        findIntegration,
        putIntegration,
        renameIntegration,
        removeIntegration,
        listConnections,
        putConnection,
        removeConnection,
        requireReconnect,
        scheduleToolRefresh,
        connectionsDueForRefresh,
        connectionsFromOtherBuilds,
        listOAuthClients,
        findOAuthClient,
        putOAuthClient,
        removeOAuthClient,
        requireReconnectThrough,
        putOAuthFlow,
        takeOAuthFlow,
        listTools,
        listToolListings,
        findTool,
        findTools,
        replaceTools,
        listEventTypes,
        replaceEventTypes,
        findSpecDocument,
        putSpecDocument,
        removeSpecDocument
      }
    })
  )
}
