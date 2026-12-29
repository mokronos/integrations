import { randomBytes } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Context, Effect, Layer } from "effect"
import { HttpClient } from "effect/http"
import { Reactivity } from "effect/reactivity"
import { SqlClient } from "effect/sql"
import { LibsqlClient } from "@effect/sql-libsql"
import { CatalogBuild, CatalogStore } from "./catalog/store.ts"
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
import { ToolsListener } from "./integrations/tool-lists.ts"
import type { ToolsChange } from "./integrations/tool-lists.ts"
import { McpClient } from "./mcp/client.ts"
import { OAuthFlows } from "./oauth/flows.ts"
import { OpenApiInvoker } from "./openapi/invoke.ts"
import { SpecCache } from "./openapi/cache.ts"

export const unavailableHttpClientLayer: Layer.Layer<HttpClient.HttpClient> = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("Unexpected HTTP request"))
)

const unavailableEgressLayer: Layer.Layer<Egress> = Layer.succeed(Egress, {
  policy: defaultUrlPolicy,
  fetch: () => Promise.reject(new Error("Unexpected HTTP request"))
})

const clientsLayer: Layer.Layer<McpClient | OpenApiInvoker, never, HttpClient.HttpClient | Egress | BlobStore> =
  Layer.mergeAll(McpClient.layer, OpenApiInvoker.layer)

const capabilitiesLayer: Layer.Layer<
  Integrations | OAuthFlows | SpecCache | CatalogStore,
  never,
  Database | CredentialStore | HttpClient.HttpClient | Egress | McpClient | OpenApiInvoker | BlobStore
> = Integrations.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(SpecCache.layer, OAuthFlows.layer)),
  Layer.provideMerge(CatalogStore.layer)
)

export type IntegrationServices =
  | Integrations
  | McpClient
  | OAuthFlows
  | OpenApiInvoker
  | SpecCache
  | CatalogStore
  | BlobStore

export const integrationMigrationSet = { ledger: "integration_migration", migrations: integrationMigrations } as const

export const applyIntegrationMigrations = (sql: SqlClient.SqlClient) => applyMigrations(sql, integrationMigrationSet)

export interface IntegrationLayerOptions {
  readonly encryption: Encryption
  readonly blobs: Layer.Layer<BlobStore, never, SqlClient.SqlClient>
  /** Runs the tools of host integrations; without it they fail when called. */
  readonly hostTools?: HostTools["Service"]
  /** Names this build of the host. Tools it compiled are kept until another build starts; without it, only until the next start. */
  readonly build?: string
  /** Told of every change to a connection's tools, before whoever caused it goes on. */
  readonly onToolsChanged?: (change: ToolsChange) => Effect.Effect<void>
}

/**
 * Every integration service on the host's `SqlClient`. The tables are expected
 * to exist; whoever owns the database applies `integrationMigrationSet`.
 */
export const integrationLayer = (
  options: IntegrationLayerOptions
): Layer.Layer<IntegrationServices, never, SqlClient.SqlClient | HttpClient.HttpClient | Egress> =>
  capabilitiesLayer.pipe(
    Layer.provideMerge(clientsLayer),
    Layer.provideMerge(options.blobs),
    Layer.provide(
      Layer.mergeAll(
        Database.layer,
        CredentialStore.sqlLayer(options.encryption),
        Layer.succeed(CatalogBuild, options.build),
        options.hostTools === undefined ? Layer.empty : HostTools.layer(options.hostTools),
        options.onToolsChanged === undefined ? Layer.empty : Layer.succeed(ToolsListener, options.onToolsChanged)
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
  clients: Layer.Layer<McpClient | OpenApiInvoker>
): Layer.Layer<
  Integrations | OAuthFlows | SpecCache | CatalogStore | McpClient | OpenApiInvoker | Database | CredentialStore
> =>
  capabilitiesLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(clients, unavailableHttpClientLayer, unavailableEgressLayer, BlobStore.temporaryLayer)
    ),
    Layer.provideMerge(
      Layer.mergeAll(Database.layer, CredentialStore.sqlLayer(createEncryption(randomBytes(32)))).pipe(
        Layer.provide(temporarySqlLayer)
      )
    )
  )
