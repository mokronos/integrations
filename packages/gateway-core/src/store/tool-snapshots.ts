import { Context, Effect, Layer, Schema } from "effect"
import { ConnectionName, IntegrationSlug, ToolName } from "../domain.ts"
import type { TenantId, ToolSnapshot } from "../domain.ts"
import { millis, Millis } from "./columns.ts"
import { operation, StoreSql } from "./sql.ts"
import type { GatewayStoreError } from "./sql.ts"

/** What stood for each tool's schemas when the gateway last looked, so drift shows what changed since. */
export interface ToolSnapshotStore {
  putToolSnapshots(tenantId: TenantId, snapshots: ReadonlyArray<ToolSnapshot>): Effect.Effect<void, GatewayStoreError>
  listToolSnapshots(
    tenantId: TenantId,
    integration: IntegrationSlug
  ): Effect.Effect<ReadonlyArray<ToolSnapshot>, GatewayStoreError>
  forgetToolSnapshots(
    tenantId: TenantId,
    keys: ReadonlyArray<{
      readonly integration: IntegrationSlug
      readonly connection: ConnectionName
      readonly tool: ToolName
    }>
  ): Effect.Effect<void, GatewayStoreError>
}

const SnapshotRow = Schema.Struct({
  integration: IntegrationSlug,
  connection: ConnectionName,
  tool: ToolName,
  fingerprint: Schema.NullOr(Schema.String),
  syncedAt: Millis
}).pipe(
  Schema.encodeKeys({
    connection: "connection_name",
    syncedAt: "synced_at"
  })
)

export class ToolSnapshotStoreService extends Context.Service<ToolSnapshotStoreService, ToolSnapshotStore>()(
  "@integragents/gateway-core/ToolSnapshotStore"
) {
  static readonly layer = Layer.effect(
    ToolSnapshotStoreService,
    Effect.map(StoreSql, (db): ToolSnapshotStore => ({
      putToolSnapshots: (tenantId, snapshots) =>
        operation(
          "putToolSnapshots",
          db.batch(
            snapshots.map((snapshot) => ({
              sql: `INSERT INTO gateway_tool_snapshot
               (tenant_id, integration, connection_name, tool, fingerprint, synced_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT (tenant_id, integration, connection_name, tool) DO UPDATE SET
               fingerprint = excluded.fingerprint,
               input_schema = NULL,
               output_schema = NULL,
               synced_at = excluded.synced_at`,
              args: [
                tenantId,
                snapshot.integration,
                snapshot.connection,
                snapshot.tool,
                snapshot.fingerprint,
                millis(snapshot.syncedAt)
              ]
            }))
          )
        ),

      listToolSnapshots: (tenantId, integration) =>
        operation(
          "listToolSnapshots",
          db.all(
            SnapshotRow,
            `SELECT integration, connection_name, tool, fingerprint, synced_at FROM gateway_tool_snapshot
             WHERE tenant_id = ? AND integration = ? ORDER BY connection_name, tool`,
            [tenantId, integration]
          )
        ),

      forgetToolSnapshots: (tenantId, keys) =>
        operation(
          "forgetToolSnapshots",
          Effect.forEach(
            keys,
            (key) =>
              db.run(
                "DELETE FROM gateway_tool_snapshot WHERE tenant_id = ? AND integration = ? AND connection_name = ? AND tool = ?",
                [tenantId, key.integration, key.connection, key.tool]
              ),
            { discard: true }
          )
        )
    }))
  )
}
