import { blob, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"

export const integration = sqliteTable("integration", {
  slug: text("slug").primaryKey(),
  name: text("name").notNull(),
  description: text("description").notNull().default(""),
  kind: text("kind").notNull(),
  endpoint: text("endpoint"),
  mcpEra: text("mcp_era"),
  specSource: text("spec_source"),
  specFormat: text("spec_format"),
  baseUrl: text("base_url"),
  displayUrl: text("display_url"),
  authMethods: text("auth_methods").notNull().default("[]"),
  createdAt: integer("created_at").notNull()
})

export const specDocument = sqliteTable("spec_document", {
  source: text("source").primaryKey(),
  content: text("content").notNull(),
  fetchedAt: integer("fetched_at").notNull()
})

export const connection = sqliteTable(
  "connection",
  {
    owner: text("owner").notNull(),
    integration: text("integration")
      .notNull()
      .references(() => integration.slug, { onDelete: "cascade" }),
    name: text("name").notNull(),
    template: text("template").notNull(),
    provider: text("provider").notNull(),
    identityLabel: text("identity_label"),
    description: text("description"),
    oauthClient: text("oauth_client"),
    oauthClientOwner: text("oauth_client_owner"),
    oauthScope: text("oauth_scope"),
    reconnectReason: text("reconnect_reason"),
    /** When the server's tool list is due to be asked again; null until it has been asked once. */
    toolsRefreshAt: integer("tools_refresh_at"),
    /** The build of the gateway that wrote the connection's tools; null when that build had no id. */
    toolsBuild: text("tools_build"),
    createdAt: integer("created_at").notNull()
  },
  (table) => [
    primaryKey({ columns: [table.owner, table.integration, table.name] }),
    index("connection_by_integration").on(table.integration, table.owner)
  ]
)

export const tool = sqliteTable(
  "tool",
  {
    address: text("address").primaryKey(),
    owner: text("owner").notNull(),
    integration: text("integration").notNull(),
    connection: text("connection").notNull(),
    name: text("name").notNull(),
    title: text("title"),
    description: text("description").notNull().default(""),
    readOnly: integer("read_only").notNull().default(0),
    /** Null on rows captured before the hint was kept; read as "not read-only". */
    destructive: integer("destructive"),
    /** Null on rows captured before the hint was kept; read as "read-only". */
    idempotent: integer("idempotent"),
    /** Null on rows captured before the hint was kept; read as "open world", MCP's own default. */
    openWorld: integer("open_world"),
    icons: text("icons"),
    meta: text("meta"),
    inputSchema: text("input_schema"),
    outputSchema: text("output_schema"),
    /** Set when the output schema's definitions are kept in `output_definition`. */
    outputShares: integer("output_shares").notNull().default(0),
    call: text("call").notNull(),
    capturedAt: integer("captured_at").notNull()
  },
  (table) => [index("tool_by_connection").on(table.integration, table.owner, table.connection)]
)

/** What the output schemas of a connection's tools refer to, kept once however many of them do. */
export const outputDefinition = sqliteTable(
  "output_definition",
  {
    integration: text("integration").notNull(),
    owner: text("owner").notNull(),
    connection: text("connection").notNull(),
    name: text("name").notNull(),
    schema: text("schema").notNull()
  },
  (table) => [primaryKey({ columns: [table.integration, table.owner, table.connection, table.name] })]
)

/** The event types (MCP Events) a connection's server lists, captured with its tools. */
export const eventType = sqliteTable(
  "event_type",
  {
    integration: text("integration").notNull(),
    owner: text("owner").notNull(),
    connection: text("connection").notNull(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    /** JSON array of the delivery modes the server offers for it. */
    delivery: text("delivery").notNull(),
    inputSchema: text("input_schema"),
    payloadSchema: text("payload_schema"),
    meta: text("meta"),
    capturedAt: integer("captured_at").notNull()
  },
  (table) => [primaryKey({ columns: [table.integration, table.owner, table.connection, table.name] })]
)

/**
 * A webhook subscription the gateway holds upstream for an event type its server does not let it poll for.
 * Everyone who asks for the same events of a connection shares it.
 */
export const eventSubscription = sqliteTable(
  "event_subscription",
  {
    id: text("id").primaryKey(),
    integration: text("integration").notNull(),
    owner: text("owner").notNull(),
    connection: text("connection").notNull(),
    name: text("name").notNull(),
    /** Canonical JSON. */
    arguments: text("arguments").notNull(),
    /** The server's own position, to resume from after a lapse. */
    cursor: text("cursor"),
    /** Every delivery after this `event_delivery.seq` is still held. */
    since: integer("since").notNull().default(0),
    refreshAt: integer("refresh_at").notNull().default(0),
    /** Null until the server has granted the subscription. */
    expiresAt: integer("expires_at"),
    usedAt: integer("used_at").notNull()
  },
  (table) => [
    uniqueIndex("event_subscription_key").on(
      table.integration,
      table.owner,
      table.connection,
      table.name,
      table.arguments
    )
  ]
)

/** What a server POSTed to a subscription, until its readers have had time to fetch it. */
export const eventDelivery = sqliteTable(
  "event_delivery",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    subscription: text("subscription").notNull(),
    /** Tells a repeated delivery from a new one. */
    message: text("message").notNull(),
    /** Null where the server says it skipped events. */
    event: text("event"),
    receivedAt: integer("received_at").notNull()
  },
  (table) => [
    uniqueIndex("event_delivery_message").on(table.subscription, table.message),
    index("event_delivery_by_subscription").on(table.subscription, table.seq),
    index("event_delivery_received_at").on(table.receivedAt)
  ]
)

export const oauthClient = sqliteTable(
  "oauth_client",
  {
    owner: text("owner").notNull(),
    slug: text("slug").notNull(),
    integration: text("integration").notNull(),
    clientId: text("client_id").notNull(),
    authorizationUrl: text("authorization_url").notNull(),
    tokenUrl: text("token_url").notNull(),
    registrationEndpoint: text("registration_endpoint"),
    issuer: text("issuer"),
    resource: text("resource"),
    scopes: text("scopes").notNull().default("[]"),
    tokenAuthMethod: text("token_auth_method"),
    issParameterSupported: integer("iss_parameter_supported").notNull().default(0),
    secretExpiresAt: integer("secret_expires_at"),
    createdAt: integer("created_at").notNull()
  },
  (table) => [primaryKey({ columns: [table.owner, table.slug] })]
)

export const oauthFlow = sqliteTable("oauth_flow", {
  state: text("state").primaryKey(),
  owner: text("owner").notNull(),
  integration: text("integration").notNull(),
  connection: text("connection").notNull(),
  template: text("template").notNull(),
  clientOwner: text("client_owner").notNull(),
  clientSlug: text("client_slug").notNull(),
  codeVerifier: text("code_verifier").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  resource: text("resource"),
  scopes: text("scopes").notNull().default("[]"),
  nonce: text("nonce"),
  createdAt: integer("created_at").notNull()
})

export const credential = sqliteTable("credential", {
  key: text("key").primaryKey(),
  sealed: text("sealed").notNull(),
  claim: text("claim"),
  claimedAt: integer("claimed_at")
})

/** Blobs kept in the database, for hosts that store them there instead of on disk. */
export const storedBlob = sqliteTable(
  "blob",
  {
    id: text("id").primaryKey(),
    contentType: text("content_type").notNull(),
    filename: text("filename"),
    bytes: integer("bytes").notNull(),
    createdAt: integer("created_at").notNull()
  },
  (table) => [index("blob_created_at").on(table.createdAt)]
)

export const storedBlobChunk = sqliteTable(
  "blob_chunk",
  {
    blob: text("blob").notNull(),
    seq: integer("seq").notNull(),
    data: blob("data", { mode: "buffer" }).notNull()
  },
  (table) => [primaryKey({ columns: [table.blob, table.seq] })]
)
