import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Context, Effect, Layer } from "effect"
import { HttpClient } from "effect/http"
import { Reactivity } from "effect/reactivity"
import { SqlClient } from "effect/sql"
import { LibsqlClient } from "@effect/sql-libsql"
import { CatalogStore } from "./catalog/store.ts"
import { Egress } from "./egress/egress.ts"
import { defaultUrlPolicy } from "./egress/url-policy.ts"
import { CredentialStore } from "./storage/credentials.ts"
import { BlobStore } from "./storage/blobs.ts"
import { Database } from "./storage/database.ts"
import { createEncryption } from "./storage/encryption.ts"
import type { Encryption } from "./storage/encryption.ts"
import { applyMigrations } from "./storage/migrate.ts"
import { integrationMigrations } from "./storage/migrations.gen.ts"
import { HostTools } from "./host-tools.ts"
import { Integrations } from "./integrations.ts"
import { EventDeliveriesUrl } from "./integrations/event-inbox.ts"
import { ToolsListener } from "./integrations/tool-lists.ts"
import type { ToolsChange } from "./integrations/tool-lists.ts"
import { McpClient } from "./mcp/client.ts"
import { OAuthFlows } from "./oauth/flows.ts"

export const unavailableHttpClientLayer: Layer.Layer<HttpClient.HttpClient> = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("Unexpected HTTP request"))
)

const unavailableEgressLayer: Layer.Layer<Egress> = Layer.succeed(Egress, {
  policy: defaultUrlPolicy,
  fetch: () => Promise.reject(new Error("Unexpected HTTP request"))
})

const capabilitiesLayer: Layer.Layer<
  Integrations | OAuthFlows | CatalogStore,
  never,
  Database | CredentialStore | HttpClient.HttpClient | Egress | McpClient | BlobStore
> = Integrations.layer.pipe(Layer.provideMerge(OAuthFlows.layer), Layer.provideMerge(CatalogStore.layer))

export type IntegrationServices = Integrations | McpClient | OAuthFlows | CatalogStore | BlobStore

export const integrationMigrationSet = { ledger: "integration_migration", migrations: integrationMigrations } as const

export const applyIntegrationMigrations = (sql: SqlClient.SqlClient) => applyMigrations(sql, integrationMigrationSet)

export interface IntegrationLayerOptions {
  readonly encryption: Encryption
  readonly blobs: Layer.Layer<BlobStore, never, SqlClient.SqlClient>
  /** Runs the tools of host integrations; without it they fail when called. */
  readonly hostTools?: HostTools["Service"]
  /** Told of every change to a connection's tools, before whoever caused it goes on. */
  readonly onToolsChanged?: (change: ToolsChange) => Effect.Effect<void>
  /**
   * The public `https` URL under which the host hands deliveries to `receiveEvents`, read when needed. Without one,
   * events that a server only delivers to a webhook stay out of reach.
   */
  readonly eventDeliveriesUrl?: () => string | undefined
}

/**
 * Every integration service on the host's `SqlClient`. The tables are expected
 * to exist; whoever owns the database applies `integrationMigrationSet`.
 */
export const integrationLayer = (
  options: IntegrationLayerOptions
): Layer.Layer<IntegrationServices, never, SqlClient.SqlClient | HttpClient.HttpClient | Egress> =>
  capabilitiesLayer.pipe(
    Layer.provideMerge(McpClient.layer),
    Layer.provideMerge(options.blobs),
    Layer.provide(
      Layer.mergeAll(
        Database.layer,
        CredentialStore.sqlLayer(options.encryption),
        options.hostTools === undefined ? Layer.empty : HostTools.layer(options.hostTools),
        options.onToolsChanged === undefined ? Layer.empty : Layer.succeed(ToolsListener, options.onToolsChanged),
        options.eventDeliveriesUrl === undefined
          ? Layer.empty
          : Layer.succeed(EventDeliveriesUrl, options.eventDeliveriesUrl)
      )
    )
  )

/**
 * A throwaway SQLite file with the catalog's tables, removed with the scope.
 * A file rather than `:memory:`: libsql hands its connection to each
 * transaction and opens a fresh one afterwards, which for a memory database
 * is an empty one.
 */
export const temporarySqlLayer: Layer.Layer<SqlClient.SqlClient> = Layer.unwrap(
  Effect.map(
    Effect.acquireRelease(
      Effect.sync(() => mkdtempSync(path.join(tmpdir(), "integrations-sql-"))),
      (directory) => Effect.sync(() => rmSync(directory, { recursive: true, force: true }))
    ),
    (directory) => LibsqlClient.layer({ url: `file:${path.join(directory, "integrations.sqlite")}` })
  )
).pipe(
  Layer.tap((context) => Effect.orDie(applyIntegrationMigrations(Context.get(context, SqlClient.SqlClient)))),
  Layer.provide(Reactivity.layer)
)

export const stubbedLayer = (
  mcp: Layer.Layer<McpClient>
): Layer.Layer<Integrations | OAuthFlows | CatalogStore | McpClient | Database | CredentialStore> =>
  capabilitiesLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(mcp, unavailableHttpClientLayer, unavailableEgressLayer, BlobStore.temporaryLayer)
    ),
    Layer.provideMerge(
      Layer.mergeAll(Database.layer, CredentialStore.sqlLayer(createEncryption(randomBytes(32)))).pipe(
        Layer.provide(temporarySqlLayer)
      )
    )
  )
